import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { NextFunction, Request, Response } from "express";
import { prisma } from "db";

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
    }
  }
}

const DEFAULT_SUPABASE_URL = "https://fixdclaajatpzrptuhmr.supabase.co";

let supabaseAdminClient: SupabaseClient | null = null;

function getSupabaseAdmin(): SupabaseClient {
  if (supabaseAdminClient) {
    return supabaseAdminClient;
  }

  const supabaseUrl = process.env.SUPABASE_URL?.trim() || DEFAULT_SUPABASE_URL;
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY?.trim();

  if (!supabaseSecretKey) {
    throw new Error("Missing SUPABASE_SECRET_KEY environment variable.");
  }

  supabaseAdminClient = createClient(supabaseUrl, supabaseSecretKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });

  return supabaseAdminClient;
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

async function syncDatabaseUser(supabaseUserId: string, address: string) {
  let dbUser = await prisma.user.findFirst({
    where: {
      OR: [{ id: supabaseUserId }, { address }],
    },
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
      });
    } catch (err) {
      if (!isUniqueConstraintError(err)) {
        throw err;
      }
      dbUser = await prisma.user.findFirst({
        where: {
          OR: [{ id: supabaseUserId }, { address }],
        },
      });
      if (!dbUser) {
        throw err;
      }
    }
  } else if (dbUser.address !== address) {
    dbUser = await prisma.user.update({
      where: { id: dbUser.id },
      data: { address },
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
    });
  }

  return dbUser;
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

  let supabaseUserId: string;
  let address: string;

  try {
    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase.auth.getUser(token);

    if (error || !data?.user) {
      res.status(401).json({ error: "Invalid or expired credentials" });
      return;
    }

    const extractedAddress = extractWalletAddress(data.user);

    if (!extractedAddress) {
      res.status(403).json({ error: "Wallet address claim missing on user" });
      return;
    }

    supabaseUserId = data.user.id;
    address = extractedAddress;
  } catch (err) {
    console.error("Auth verification failed:", err);
    res.status(500).json({ error: "Authentication service error" });
    return;
  }

  try {
    const dbUser = await syncDatabaseUser(supabaseUserId, address);

    req.user = {
      id: dbUser.id,
      supabaseId: supabaseUserId,
      address: dbUser.address,
    };
    req.userId = dbUser.id;
    next();
  } catch (err) {
    console.error("Database user sync failed:", err);
    res.status(500).json({ error: "Failed to load user record" });
  }
}
