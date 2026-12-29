import crypto from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { NextFunction, Request, Response } from "express";
import { prisma } from "db";
import {
  isDatabaseUnavailableError,
  sanitizeEnvValue,
  sanitizeLogMessage,
} from "./env";
import { USER_BALANCE_SELECT, type UserBalanceRecord } from "./market-service";

export interface AuthenticatedUser {
  id: string;
  supabaseId: string;
  address: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      userId?: string;
      freshUserProfile?: UserBalanceRecord;
    }
  }
}

const DEFAULT_SUPABASE_URL = "https://fixdclaajatpzrptuhmr.supabase.co";
export const AUTH_CACHE_TTL_MS = 20_000;
const JWT_EXPIRY_SAFETY_BUFFER_MS = 1_000;
const MAX_AUTH_CACHE_ENTRIES = 1_000;

interface CachedAuthUser extends AuthenticatedUser {
  bonusGranted: true;
}

interface AuthCacheEntry {
  user: CachedAuthUser;
  expiresAt: number;
}

type AuthResolutionResult =
  | {
      ok: true;
      user: AuthenticatedUser;
      freshUserProfile: UserBalanceRecord;
    }
  | {
      ok: false;
      status: 401 | 403 | 500 | 503;
      error: string;
    };

class AuthServiceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthServiceUnavailableError";
  }
}

let supabaseAdminClient: SupabaseClient | null = null;
const authCache = new Map<string, AuthCacheEntry>();
const inFlightAuth = new Map<string, Promise<AuthResolutionResult>>();
let cacheEpoch = 0;

/** Clears cached bearer token verifications, Supabase client state, and in-flight auth deduplication state. */
export function clearMiddlewareCaches(): void {
  cacheEpoch += 1;
  supabaseAdminClient = null;
  authCache.clear();
  inFlightAuth.clear();
}

function hashBearerToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function extractJwtExpMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }

  const payloadSegment = parts[1];
  if (!payloadSegment || !/^[A-Za-z0-9_-]+$/.test(payloadSegment)) {
    return null;
  }

  try {
    const decoded = Buffer.from(payloadSegment, "base64url").toString("utf8");
    const parsed = JSON.parse(decoded) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const exp = (parsed as { exp?: unknown }).exp;
    if (typeof exp !== "number" || !Number.isFinite(exp) || exp <= 0) {
      return null;
    }
    return exp * 1000;
  } catch {
    return null;
  }
}

function computeCacheExpiresAt(token: string, nowMs: number): number | null {
  const expMs = extractJwtExpMs(token);
  if (expMs === null) {
    return null;
  }

  const safeTokenDeadline = expMs - JWT_EXPIRY_SAFETY_BUFFER_MS;
  if (safeTokenDeadline <= nowMs) {
    return null;
  }

  return Math.min(nowMs + AUTH_CACHE_TTL_MS, safeTokenDeadline);
}

function getCachedAuth(tokenHash: string, nowMs: number): CachedAuthUser | null {
  const entry = authCache.get(tokenHash);
  if (!entry) {
    return null;
  }
  if (entry.expiresAt <= nowMs) {
    authCache.delete(tokenHash);
    return null;
  }

  // Refresh LRU recency on hit.
  authCache.delete(tokenHash);
  authCache.set(tokenHash, entry);
  return entry.user;
}

function setCachedAuth(
  tokenHash: string,
  user: CachedAuthUser,
  expiresAt: number,
  nowMs: number,
): void {
  if (expiresAt <= nowMs) {
    return;
  }

  if (authCache.has(tokenHash)) {
    authCache.delete(tokenHash);
  } else if (authCache.size >= MAX_AUTH_CACHE_ENTRIES) {
    for (const [key, entry] of authCache) {
      if (entry.expiresAt <= nowMs) {
        authCache.delete(key);
      }
      if (authCache.size < MAX_AUTH_CACHE_ENTRIES) {
        break;
      }
    }

    while (authCache.size >= MAX_AUTH_CACHE_ENTRIES) {
      const oldestKey = authCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      authCache.delete(oldestKey);
    }
  }

  authCache.set(tokenHash, { user, expiresAt });
}

function resolveSupabaseUrl(): string {
  const configured = sanitizeEnvValue(process.env.SUPABASE_URL, "SUPABASE_URL");
  const candidate = configured || DEFAULT_SUPABASE_URL;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new AuthServiceUnavailableError(
        "Invalid SUPABASE_URL environment variable; expected http:// or https://.",
      );
    }
    return candidate.replace(/\/+$/, "");
  } catch (error) {
    if (error instanceof AuthServiceUnavailableError) {
      throw error;
    }
    throw new AuthServiceUnavailableError(
      "Invalid SUPABASE_URL environment variable; expected a valid URL.",
    );
  }
}

function getSupabaseAdmin(): SupabaseClient {
  if (supabaseAdminClient) {
    return supabaseAdminClient;
  }

  const supabaseUrl = resolveSupabaseUrl();
  const supabaseSecretKey = sanitizeEnvValue(
    process.env.SUPABASE_SECRET_KEY,
    "SUPABASE_SECRET_KEY",
  );

  if (!supabaseSecretKey) {
    throw new AuthServiceUnavailableError(
      "Missing SUPABASE_SECRET_KEY environment variable.",
    );
  }

  supabaseAdminClient = createClient(supabaseUrl, supabaseSecretKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });

  return supabaseAdminClient;
}

function isSupabaseUpstreamOutage(error: unknown): boolean {
  if (error instanceof AuthServiceUnavailableError) {
    return true;
  }
  if (!error || typeof error !== "object") {
    return false;
  }
  const record = error as {
    name?: unknown;
    status?: unknown;
    code?: unknown;
    message?: unknown;
  };
  if (record.name === "AuthRetryableFetchError") {
    return true;
  }
  if (typeof record.status === "number" && record.status >= 500) {
    return true;
  }
  const code = typeof record.code === "string" ? record.code.toUpperCase() : "";
  if (
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN"
  ) {
    return true;
  }
  const msg =
    typeof record.message === "string" ? record.message.toLowerCase() : "";
  return (
    msg.includes("fetch failed") ||
    msg.includes("network") ||
    msg.includes("econnrefused") ||
    msg.includes("etimedout") ||
    msg.includes("enotfound")
  );
}

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) {
    return null;
  }

  const trimmed = headerValue.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.toLowerCase().startsWith("bearer ")) {
    const token = trimmed.slice(7).trim();
    return token || null;
  }

  return trimmed;
}

function readAddressField(record: unknown): string | null {
  if (!record || typeof record !== "object") {
    return null;
  }

  const obj = record as Record<string, unknown>;
  const customClaims = obj.custom_claims;
  if (
    customClaims &&
    typeof customClaims === "object" &&
    "address" in customClaims &&
    typeof (customClaims as { address?: unknown }).address === "string"
  ) {
    const addr = (customClaims as { address: string }).address.trim();
    if (addr) return addr;
  }

  if (typeof obj.address === "string") {
    const addr = obj.address.trim();
    if (addr) return addr;
  }

  return null;
}

function extractWalletAddress(user: {
  user_metadata?: unknown;
  identities?: Array<{ identity_data?: unknown }>;
}): string | null {
  const fromMetadata = readAddressField(user.user_metadata);
  if (fromMetadata) {
    return fromMetadata;
  }

  if (Array.isArray(user.identities)) {
    for (const identity of user.identities) {
      const fromIdentity = readAddressField(identity?.identity_data);
      if (fromIdentity) {
        return fromIdentity;
      }
    }
  }

  return null;
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "P2002"
  );
}

export const FIRST_CONNECT_BONUS_CENTS = 10_000;

async function syncDatabaseUser(
  supabaseUserId: string,
  address: string,
): Promise<UserBalanceRecord> {
  let dbUser = await prisma.user.findFirst({
    where: {
      OR: [{ id: supabaseUserId }, { address }],
    },
    select: USER_BALANCE_SELECT,
  });

  if (!dbUser) {
    try {
      dbUser = await prisma.user.upsert({
        where: { id: supabaseUserId },
        update: { address },
        create: {
          id: supabaseUserId,
          address,
          tradeTokenBalance: FIRST_CONNECT_BONUS_CENTS,
          bonusBalance: FIRST_CONNECT_BONUS_CENTS,
          bonusGranted: true,
        },
        select: USER_BALANCE_SELECT,
      });
    } catch (err) {
      if (!isUniqueConstraintError(err)) {
        throw err;
      }
      dbUser = await prisma.user.findFirst({
        where: {
          OR: [{ id: supabaseUserId }, { address }],
        },
        select: USER_BALANCE_SELECT,
      });
      if (!dbUser) {
        throw err;
      }
    }
  } else if (dbUser.address !== address) {
    dbUser = await prisma.user.update({
      where: { id: dbUser.id },
      data: { address },
      select: USER_BALANCE_SELECT,
    });
  }

  if (!dbUser.bonusGranted) {
    await prisma.user.updateMany({
      where: {
        id: dbUser.id,
        bonusGranted: false,
      },
      data: {
        bonusGranted: true,
        tradeTokenBalance: { increment: FIRST_CONNECT_BONUS_CENTS },
        bonusBalance: { increment: FIRST_CONNECT_BONUS_CENTS },
      },
    });
    dbUser = await prisma.user.findUniqueOrThrow({
      where: { id: dbUser.id },
      select: USER_BALANCE_SELECT,
    });
  }

  return dbUser;
}

async function authenticateAndSync(
  token: string,
  tokenHash: string,
): Promise<AuthResolutionResult> {
  const epochAtStart = cacheEpoch;

  let supabaseUserId: string;
  let address: string;

  try {
    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase.auth.getUser(token);

    if (error) {
      if (isSupabaseUpstreamOutage(error)) {
        return {
          ok: false,
          status: 503,
          error: "Authentication service unavailable",
        };
      }
      return {
        ok: false,
        status: 401,
        error: "Invalid or expired credentials",
      };
    }

    if (!data?.user) {
      return {
        ok: false,
        status: 401,
        error: "Invalid or expired credentials",
      };
    }

    const extractedAddress = extractWalletAddress(data.user);
    if (!extractedAddress) {
      return {
        ok: false,
        status: 403,
        error: "Wallet address claim missing on user",
      };
    }

    supabaseUserId = data.user.id;
    address = extractedAddress;
  } catch (err) {
    const detail = err instanceof Error ? sanitizeLogMessage(err.message) : err;
    console.error("Auth verification failed:", detail);
    if (isSupabaseUpstreamOutage(err)) {
      return {
        ok: false,
        status: 503,
        error: "Authentication service unavailable",
      };
    }
    return {
      ok: false,
      status: 500,
      error: "Authentication service error",
    };
  }

  try {
    const dbUser = await syncDatabaseUser(supabaseUserId, address);
    const verifiedNowMs = Date.now();
    const expiresAt = computeCacheExpiresAt(token, verifiedNowMs);

    if (
      expiresAt !== null &&
      dbUser.bonusGranted &&
      cacheEpoch === epochAtStart
    ) {
      setCachedAuth(
        tokenHash,
        {
          id: dbUser.id,
          supabaseId: supabaseUserId,
          address: dbUser.address,
          bonusGranted: true,
        },
        expiresAt,
        verifiedNowMs,
      );
    }

    return {
      ok: true,
      user: {
        id: dbUser.id,
        supabaseId: supabaseUserId,
        address: dbUser.address,
      },
      freshUserProfile: dbUser,
    };
  } catch (err) {
    const detail = err instanceof Error ? sanitizeLogMessage(err.message) : err;
    console.error("Database user sync failed:", detail);
    if (isDatabaseUnavailableError(err)) {
      return {
        ok: false,
        status: 503,
        error: "Database service unavailable",
      };
    }
    return {
      ok: false,
      status: 500,
      error: "Failed to load user record",
    };
  }
}

export async function middleware(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const token = extractBearerToken(req.headers.authorization);
  if (!token) {
    res.status(401).json({ error: "Missing Authorization header" });
    return;
  }

  const tokenHash = hashBearerToken(token);
  const cachedUser = getCachedAuth(tokenHash, Date.now());
  if (cachedUser) {
    req.user = {
      id: cachedUser.id,
      supabaseId: cachedUser.supabaseId,
      address: cachedUser.address,
    };
    req.userId = cachedUser.id;
    req.freshUserProfile = undefined;
    next();
    return;
  }

  let pending = inFlightAuth.get(tokenHash);
  if (!pending) {
    pending = authenticateAndSync(token, tokenHash).finally(() => {
      if (inFlightAuth.get(tokenHash) === pending) {
        inFlightAuth.delete(tokenHash);
      }
    });
    inFlightAuth.set(tokenHash, pending);
  }

  const result = await pending;
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }

  req.user = { ...result.user };
  req.userId = result.user.id;
  req.freshUserProfile = { ...result.freshUserProfile };
  next();
}
