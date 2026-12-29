import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnvList, sanitizeEnvValue } from "./env";

const CURRENT_DIR =
  typeof import.meta.dirname === "string"
    ? import.meta.dirname
    : path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_ADMIN_STATE_PATH = path.resolve(CURRENT_DIR, ".admin-state.json");

interface PersistedAdminState {
  claimedAdmins: string[];
  updatedAt?: string;
}

export interface AdminStateSnapshot {
  isAdmin: boolean;
  canClaimAdmin: boolean;
  secretConfigured: boolean;
  adminAddressesCount: number;
}

export type ClaimAdminResult =
  | {
      ok: true;
      isAdmin: true;
      adminAddressesCount: number;
    }
  | {
      ok: false;
      reason: "invalid_key" | "claim_not_allowed";
    };

let stateFilePath = DEFAULT_ADMIN_STATE_PATH;
let loadedPath: string | null = null;
let persistedAdmins = new Set<string>();

function normalizeAddresses(values: unknown[]): Set<string> {
  const result = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) {
      result.add(trimmed);
    }
  }
  return result;
}

function ensureLoaded(): void {
  if (loadedPath === stateFilePath) {
    return;
  }

  persistedAdmins = new Set<string>();

  try {
    const raw = fs.readFileSync(stateFilePath, "utf8");
    const trimmed = raw.trim();
    if (trimmed) {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        persistedAdmins = normalizeAddresses(parsed);
      } else if (
        parsed &&
        typeof parsed === "object" &&
        "claimedAdmins" in parsed &&
        Array.isArray((parsed as { claimedAdmins?: unknown }).claimedAdmins)
      ) {
        persistedAdmins = normalizeAddresses(
          (parsed as { claimedAdmins: unknown[] }).claimedAdmins,
        );
      }
    }
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code !== "ENOENT") {
      console.warn(
        `Failed to parse admin state file at ${stateFilePath}; treating as empty:`,
        error,
      );
    }
  }

  loadedPath = stateFilePath;
}

function persistAdminState(): void {
  fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
  const payload: PersistedAdminState = {
    claimedAdmins: Array.from(persistedAdmins).sort(),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(
    stateFilePath,
    `${JSON.stringify(payload, null, 2)}\n`,
    "utf8",
  );
}

/** Parses comma-separated wallet addresses from ADMIN_ADDRESSES. */
export function getEnvAdminAddresses(): Set<string> {
  return new Set(
    parseEnvList(process.env.ADMIN_ADDRESSES, "ADMIN_ADDRESSES"),
  );
}

/** Returns all configured and persisted runtime admin wallet addresses. */
export function getAdminAddresses(): Set<string> {
  ensureLoaded();
  const combined = getEnvAdminAddresses();
  for (const addr of persistedAdmins) {
    combined.add(addr);
  }
  return combined;
}

function getAdminSecret(): string {
  return sanitizeEnvValue(process.env.ADMIN_SECRET, "ADMIN_SECRET");
}

/** Returns whether ADMIN_SECRET is configured. */
export function isAdminSecretConfigured(): boolean {
  return getAdminSecret().length > 0;
}

/** Extracts a non-empty x-admin-key header value if present. */
export function extractAdminKey(
  headerValue: string | string[] | undefined,
): string | undefined {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Constant-time check of an x-admin-key value against ADMIN_SECRET. */
export function isValidAdminKey(providedKey: string | undefined): boolean {
  const secret = getAdminSecret();
  if (!secret || !providedKey) return false;
  const trimmed = providedKey.trim();
  if (!trimmed) return false;

  const providedDigest = crypto.createHash("sha256").update(trimmed).digest();
  const secretDigest = crypto.createHash("sha256").update(secret).digest();
  return crypto.timingSafeEqual(providedDigest, secretDigest);
}

/** Determines whether initial unkeyed admin bootstrap claiming is allowed. */
export function isBootstrapEnabled(): boolean {
  const override = sanitizeEnvValue(
    process.env.ALLOW_ADMIN_BOOTSTRAP,
    "ALLOW_ADMIN_BOOTSTRAP",
  ).toLowerCase();
  if (override === "true" || override === "1") {
    return true;
  }
  if (override === "false" || override === "0") {
    return false;
  }
  return process.env.NODE_ENV !== "production";
}

/** Checks whether the caller holds admin privileges via wallet address or x-admin-key. */
export function isRequestAdmin(address: string, adminKey?: string): boolean {
  if (getAdminAddresses().has(address)) {
    return true;
  }
  return isValidAdminKey(adminKey);
}

/** Returns the current admin status snapshot for an authenticated caller. */
export function getAdminStateSnapshot(
  address: string,
  adminKey?: string,
): AdminStateSnapshot {
  const admins = getAdminAddresses();
  return {
    isAdmin: admins.has(address) || isValidAdminKey(adminKey),
    canClaimAdmin: isBootstrapEnabled() && admins.size === 0,
    secretConfigured: isAdminSecretConfigured(),
    adminAddressesCount: admins.size,
  };
}

/** Attempts to claim and persist admin access for a wallet address. */
export function claimAdmin(
  address: string,
  adminKey?: string,
): ClaimAdminResult {
  const trimmedAddress = address.trim();
  const admins = getAdminAddresses();

  if (adminKey !== undefined) {
    if (!isValidAdminKey(adminKey)) {
      return { ok: false, reason: "invalid_key" };
    }
  } else {
    const alreadyAdmin = admins.has(trimmedAddress);
    const bootstrapAllowed = isBootstrapEnabled() && admins.size === 0;
    if (!alreadyAdmin && !bootstrapAllowed) {
      return { ok: false, reason: "claim_not_allowed" };
    }
  }

  if (!admins.has(trimmedAddress)) {
    persistedAdmins.add(trimmedAddress);
    persistAdminState();
    admins.add(trimmedAddress);
  }

  return {
    ok: true,
    isAdmin: true,
    adminAddressesCount: admins.size,
  };
}

/** Overrides the persistence file path (used by tests to isolate disk writes). */
export function setAdminStateFilePath(filePath: string): void {
  stateFilePath = filePath;
  loadedPath = null;
}

/** Forces a reload of persisted admin state from disk on the next read. */
export function reloadAdminState(): void {
  loadedPath = null;
}

/** Clears cached admin state and optionally deletes the backing state file. */
export function resetAdminState(options?: { deleteFile?: boolean }): void {
  persistedAdmins = new Set<string>();
  loadedPath = null;
  if (options?.deleteFile) {
    try {
      fs.unlinkSync(stateFilePath);
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? (error as { code?: unknown }).code
          : undefined;
      if (code !== "ENOENT") {
        throw error;
      }
    }
  }
}
