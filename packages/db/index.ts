import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import type { PoolConfig } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.ts";

const DATABASE_ENV_KEYS = [
  "DATABASE_URL",
  "POSTGRES_PRISMA_URL",
  "POSTGRES_URL",
  "NEON_DATABASE_URL",
] as const;

export type DatabaseEnvKey = (typeof DATABASE_ENV_KEYS)[number];

export interface ResolveDatabaseUrlOptions {
  env?: Record<string, string | undefined>;
  envFilePath?: string;
  loadDotenv?: boolean;
}

const PRISMA_ACCELERATE_PATTERN = /^prisma\+postgres(?:ql)?:\/\//i;
const POSTGRES_URL_PATTERN = /^postgres(?:ql)?:\/\/\S+$/i;
const LAZY_INSPECT_SYMBOL = Symbol.for("nodejs.util.inspect.custom");

function resolvePackageDir(): string {
  if (
    typeof import.meta.dirname === "string" &&
    import.meta.dirname.length > 0
  ) {
    return import.meta.dirname;
  }
  if (
    typeof import.meta.url === "string" &&
    import.meta.url.startsWith("file:")
  ) {
    return path.dirname(fileURLToPath(import.meta.url));
  }
  return process.cwd();
}

function stripMatchingQuotes(value: string): string {
  let current = value.trim();
  while (
    current.length >= 2 &&
    ((current.startsWith('"') && current.endsWith('"')) ||
      (current.startsWith("'") && current.endsWith("'")))
  ) {
    current = current.slice(1, -1).trim();
  }
  return current;
}

/** Sanitizes a database environment value by trimming whitespace, matching quotes, and accidental KEY= prefixes. */
export function sanitizeDatabaseEnvValue(
  rawValue: string | undefined,
  envKey?: string,
): string {
  if (!rawValue) {
    return "";
  }

  let current = stripMatchingQuotes(rawValue);
  const prefixes = envKey
    ? [envKey, ...DATABASE_ENV_KEYS.filter((candidate) => candidate !== envKey)]
    : [...DATABASE_ENV_KEYS];

  for (const prefixKey of prefixes) {
    const prefix = `${prefixKey}=`;
    if (current.startsWith(prefix)) {
      current = stripMatchingQuotes(current.slice(prefix.length));
      break;
    }
  }

  return current;
}

function validateDatabaseUrl(value: string, sourceKey: string): string {
  if (PRISMA_ACCELERATE_PATTERN.test(value)) {
    throw new Error(
      `Invalid ${sourceKey}: prisma+postgres:// (Prisma Accelerate) connection strings are not supported by @prisma/adapter-pg. Provide a direct postgres:// or postgresql:// connection string.`,
    );
  }

  if (!POSTGRES_URL_PATTERN.test(value)) {
    throw new Error(
      `Invalid ${sourceKey}. Expected a postgres:// or postgresql:// connection string.`,
    );
  }

  return value;
}

function readCandidateFromEnv(
  env: Record<string, string | undefined>,
): { key: DatabaseEnvKey; value: string } | null {
  const primary = sanitizeDatabaseEnvValue(env.DATABASE_URL, "DATABASE_URL");
  if (primary.length > 0) {
    return { key: "DATABASE_URL", value: primary };
  }

  for (const fallbackKey of DATABASE_ENV_KEYS.slice(1)) {
    const candidate = sanitizeDatabaseEnvValue(env[fallbackKey], fallbackKey);
    if (candidate.length > 0) {
      return { key: fallbackKey, value: candidate };
    }
  }

  return null;
}

function sanitizePgErrorMessage(error: Error): string {
  return error.message.replace(
    /postgres(?:ql)?:\/\/\S+/gi,
    "[REDACTED_DATABASE_URL]",
  );
}

function tryResolveValidCandidate(candidate: {
  key: DatabaseEnvKey;
  value: string;
}): string | null {
  if (PRISMA_ACCELERATE_PATTERN.test(candidate.value)) {
    return validateDatabaseUrl(candidate.value, candidate.key);
  }
  if (POSTGRES_URL_PATTERN.test(candidate.value)) {
    return candidate.value;
  }
  return null;
}

/** Resolves and validates a PostgreSQL connection string from environment variables or local packages/db/.env. */
export function resolveDatabaseUrl(
  options: ResolveDatabaseUrlOptions = {},
): string {
  const env = options.env ?? process.env;
  const candidate = readCandidateFromEnv(env);
  const resolvedFromEnv = candidate
    ? tryResolveValidCandidate(candidate)
    : null;
  if (resolvedFromEnv) {
    return resolvedFromEnv;
  }

  const isDefaultProcessEnv = options.env === undefined;
  const allowDotenv =
    options.loadDotenv ??
    (options.envFilePath !== undefined ||
      (isDefaultProcessEnv &&
        !env.VERCEL &&
        !env.VERCEL_ENV &&
        env.NODE_ENV !== "test"));

  let parsedCandidate: { key: DatabaseEnvKey; value: string } | null = null;
  if (allowDotenv) {
    const dbEnvPath =
      options.envFilePath ?? path.resolve(resolvePackageDir(), ".env");
    if (fs.existsSync(dbEnvPath)) {
      const parsed = dotenv.parse(fs.readFileSync(dbEnvPath, "utf8"));
      parsedCandidate = readCandidateFromEnv(parsed);
      const resolvedFromDotenv = parsedCandidate
        ? tryResolveValidCandidate(parsedCandidate)
        : null;
      if (resolvedFromDotenv) {
        if (isDefaultProcessEnv) {
          dotenv.populate(env, parsed, { override: true });
        }
        return resolvedFromDotenv;
      }
    }
  }

  if (candidate) {
    return validateDatabaseUrl(candidate.value, candidate.key);
  }

  if (parsedCandidate) {
    return validateDatabaseUrl(parsedCandidate.value, parsedCandidate.key);
  }

  throw new Error(
    "Missing DATABASE_URL (and no fallback POSTGRES_PRISMA_URL, POSTGRES_URL, or NEON_DATABASE_URL found). Expected a postgres:// or postgresql:// connection string.",
  );
}

export const DEFAULT_TRANSACTION_OPTIONS = {
  maxWait: 10_000,
  timeout: 15_000,
} as const;

/** Builds tuned pg.Pool configuration for serverless or local development workloads. */
export function createPgPoolConfig(
  connectionString: string,
  isServerless = Boolean(process.env.VERCEL || process.env.VERCEL_ENV),
): PoolConfig {
  return {
    connectionString,
    max: isServerless ? 3 : 10,
    idleTimeoutMillis: isServerless ? 10_000 : 30_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    maxLifetimeSeconds: isServerless ? 300 : 1_800,
  };
}

const globalForPrisma = globalThis as typeof globalThis & {
  __prisma?: PrismaClient;
};

function createPrismaClient(): PrismaClient {
  const isServerless = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
  const adapter = new PrismaPg(
    createPgPoolConfig(resolveDatabaseUrl(), isServerless),
    {
      onPoolError: (error) => {
        console.error(
          "[db] Postgres pool error:",
          sanitizePgErrorMessage(error),
        );
      },
      onConnectionError: (error) => {
        console.error(
          "[db] Postgres connection error:",
          sanitizePgErrorMessage(error),
        );
      },
    },
  );

  return new PrismaClient({
    adapter,
    transactionOptions: DEFAULT_TRANSACTION_OPTIONS,
  });
}

/** Returns the cached PrismaClient instance, initializing it lazily on first database access. */
export function getPrismaClient(): PrismaClient {
  if (!globalForPrisma.__prisma) {
    globalForPrisma.__prisma = createPrismaClient();
  }
  return globalForPrisma.__prisma;
}

function createLazyPrismaProxy(): PrismaClient {
  const disconnectLazy = async (): Promise<void> => {
    const existing = globalForPrisma.__prisma;
    if (!existing) {
      return;
    }
    globalForPrisma.__prisma = undefined;
    await existing.$disconnect();
  };

  return new Proxy({} as PrismaClient, {
    get(_target, prop) {
      if (prop === "then") {
        return undefined;
      }
      if (prop === "$disconnect") {
        return disconnectLazy;
      }
      if (prop === Symbol.toStringTag) {
        return globalForPrisma.__prisma
          ? Reflect.get(globalForPrisma.__prisma, prop)
          : "PrismaClient";
      }
      if (prop === LAZY_INSPECT_SYMBOL && !globalForPrisma.__prisma) {
        return () => "[PrismaClient (lazy)]";
      }

      const client = getPrismaClient();
      const value = Reflect.get(client, prop, client);
      return typeof value === "function" ? value.bind(client) : value;
    },
    set(_target, prop, value) {
      return Reflect.set(getPrismaClient(), prop, value);
    },
    has(_target, prop) {
      if (prop === "then") {
        return false;
      }
      if (prop === "$disconnect") {
        return true;
      }
      if (globalForPrisma.__prisma) {
        return Reflect.has(globalForPrisma.__prisma, prop);
      }
      return prop in PrismaClient.prototype;
    },
    getPrototypeOf() {
      return globalForPrisma.__prisma
        ? Object.getPrototypeOf(globalForPrisma.__prisma)
        : PrismaClient.prototype;
    },
  });
}

export const prisma: PrismaClient = createLazyPrismaProxy();

export * from "./generated/prisma/client.ts";
