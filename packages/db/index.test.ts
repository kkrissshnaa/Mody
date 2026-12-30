import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  createPgPoolConfig,
  DEFAULT_TRANSACTION_OPTIONS,
  getPrismaClient,
  prisma,
  resolveDatabaseUrl,
  sanitizeDatabaseEnvValue,
} from "./index.ts";
import {
  deployPendingMigrations,
  readLocalMigrations,
  type MigrationDbClient,
} from "./migrate-deploy.ts";

const ENV_KEYS = [
  "DATABASE_URL",
  "POSTGRES_PRISMA_URL",
  "POSTGRES_URL",
  "NEON_DATABASE_URL",
  "VERCEL",
  "VERCEL_ENV",
  "NODE_ENV",
] as const;

const globalForPrisma = globalThis as typeof globalThis & {
  __prisma?: unknown;
};

let savedEnv: Record<string, string | undefined> = {};

function clearDbEnvVars(): void {
  for (const key of ENV_KEYS) {
    if (key !== "NODE_ENV") {
      delete process.env[key];
    }
  }
}

describe("packages/db env sanitization and lazy initialization", () => {
  beforeEach(async () => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    await prisma.$disconnect();
    globalForPrisma.__prisma = undefined;
    clearDbEnvVars();
    process.env.NODE_ENV = "test";
  });

  afterEach(async () => {
    await prisma.$disconnect();
    globalForPrisma.__prisma = undefined;
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it("imports db module without crashing even when DATABASE_URL is missing or invalid", async () => {
    const dbRoot = import.meta.dirname;
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        [
          "import { prisma } from './index.ts';",
          "if ((globalThis).__prisma !== undefined) throw new Error('Expected lazy prisma not initialized at import');",
          "await prisma.$disconnect();",
          "console.log('IMPORT_OK');",
        ].join(" "),
      ],
      {
        cwd: dbRoot,
        env: {
          ...process.env,
          DATABASE_URL: "prisma+postgres://accelerate.example/?api_key=secret",
          VERCEL: "1",
          NODE_ENV: "production",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString().trim()).toBe("IMPORT_OK");
  });

  it("does not initialize PrismaClient on harmless proxy inspection or $disconnect", async () => {
    expect(globalForPrisma.__prisma).toBeUndefined();
    expect("then" in prisma).toBe(false);
    expect(Object.prototype.toString.call(prisma)).toBe("[object PrismaClient]");
    expect(await Promise.resolve(prisma)).toBe(prisma);
    await expect(prisma.$disconnect()).resolves.toBeUndefined();
    expect(globalForPrisma.__prisma).toBeUndefined();
  });

  it("throws a clear non-secret error only upon DB usage when DATABASE_URL is missing or invalid", () => {
    expect(() => prisma.user).toThrow(
      "Missing DATABASE_URL (and no fallback POSTGRES_PRISMA_URL, POSTGRES_URL, or NEON_DATABASE_URL found).",
    );
    expect(globalForPrisma.__prisma).toBeUndefined();

    const secretToken = "super_secret_accelerate_key_999";
    process.env.DATABASE_URL = `prisma+postgres://accelerate.prisma-data.net/?api_key=${secretToken}`;
    let accelerateErr: Error | undefined;
    try {
      void prisma.market;
    } catch (error) {
      accelerateErr = error as Error;
    }
    expect(accelerateErr).toBeDefined();
    expect(accelerateErr?.message).toContain("prisma+postgres://");
    expect(accelerateErr?.message).not.toContain(secretToken);
    expect(globalForPrisma.__prisma).toBeUndefined();

    const secretPassword = "very_secret_db_password_123";
    process.env.DATABASE_URL = `mysql://user:${secretPassword}@db.example.com:3306/app`;
    let invalidErr: Error | undefined;
    try {
      void prisma.$connect;
    } catch (error) {
      invalidErr = error as Error;
    }
    expect(invalidErr).toBeDefined();
    expect(invalidErr?.message).toBe(
      "Invalid DATABASE_URL. Expected a postgres:// or postgresql:// connection string.",
    );
    expect(invalidErr?.message).not.toContain(secretPassword);
    expect(globalForPrisma.__prisma).toBeUndefined();
  });

  it("sanitizes matching quotes, whitespace, and accidental KEY= prefixes", () => {
    expect(
      sanitizeDatabaseEnvValue(
        '  "  postgresql://user:pass@localhost:5432/mydb  "  ',
        "DATABASE_URL",
      ),
    ).toBe("postgresql://user:pass@localhost:5432/mydb");

    expect(
      sanitizeDatabaseEnvValue(
        "'postgres://user:pass@localhost:5432/mydb'",
        "DATABASE_URL",
      ),
    ).toBe("postgres://user:pass@localhost:5432/mydb");

    expect(
      sanitizeDatabaseEnvValue(
        'DATABASE_URL="postgresql://user:abc=def@localhost:5432/mydb"',
        "DATABASE_URL",
      ),
    ).toBe("postgresql://user:abc=def@localhost:5432/mydb");

    expect(
      sanitizeDatabaseEnvValue(
        '"DATABASE_URL=postgres://user:pass@localhost:5432/mydb"',
        "DATABASE_URL",
      ),
    ).toBe("postgres://user:pass@localhost:5432/mydb");

    expect(sanitizeDatabaseEnvValue('""', "DATABASE_URL")).toBe("");
    expect(sanitizeDatabaseEnvValue("DATABASE_URL=", "DATABASE_URL")).toBe("");
    // Unmatched quotes should not be blindly stripped.
    expect(
      sanitizeDatabaseEnvValue(
        '"postgresql://user:pass@localhost:5432/mydb',
        "DATABASE_URL",
      ),
    ).toBe('"postgresql://user:pass@localhost:5432/mydb');
  });

  it("falls back to POSTGRES_PRISMA_URL, POSTGRES_URL, and NEON_DATABASE_URL only when DATABASE_URL is missing or empty", () => {
    expect(
      resolveDatabaseUrl({
        env: {
          DATABASE_URL: '  ""  ',
          POSTGRES_PRISMA_URL: '"postgresql://u:p@pooler:5432/db"',
          POSTGRES_URL: "postgresql://u:p@direct:5432/db",
        },
        loadDotenv: false,
      }),
    ).toBe("postgresql://u:p@pooler:5432/db");

    expect(
      resolveDatabaseUrl({
        env: {
          DATABASE_URL: "DATABASE_URL=",
          POSTGRES_URL: "'postgres://u:p@host:5432/db'",
          NEON_DATABASE_URL: "postgresql://u:p@neon:5432/db",
        },
        loadDotenv: false,
      }),
    ).toBe("postgres://u:p@host:5432/db");

    expect(
      resolveDatabaseUrl({
        env: {
          NEON_DATABASE_URL: "NEON_DATABASE_URL=postgresql://u:p@neon:5432/db",
        },
        loadDotenv: false,
      }),
    ).toBe("postgresql://u:p@neon:5432/db");

    expect(() =>
      resolveDatabaseUrl({
        env: {
          DATABASE_URL: "https://not-postgres.example.com",
          POSTGRES_PRISMA_URL: "postgresql://u:p@pooler:5432/db",
        },
        loadDotenv: false,
      }),
    ).toThrow(
      "Invalid DATABASE_URL. Expected a postgres:// or postgresql:// connection string.",
    );

    const secretKey = "accel_fallback_secret";
    let fallbackErr: Error | undefined;
    try {
      resolveDatabaseUrl({
        env: {
          DATABASE_URL: "",
          POSTGRES_PRISMA_URL: `prisma+postgres://accelerate.example/?api_key=${secretKey}`,
        },
        loadDotenv: false,
      });
    } catch (error) {
      fallbackErr = error as Error;
    }
    expect(fallbackErr?.message).toContain("Invalid POSTGRES_PRISMA_URL");
    expect(fallbackErr?.message).toContain("prisma+postgres://");
    expect(fallbackErr?.message).not.toContain(secretKey);
  });

  it("skips local .env lookup when running on VERCEL", () => {
    process.env.VERCEL = "1";
    process.env.NODE_ENV = "production";
    expect(() => resolveDatabaseUrl()).toThrow("Missing DATABASE_URL");
  });

  it("loads local .env cleanly when envFilePath is provided and unquotes quoted values", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "db-env-test-"));
    const tmpEnvPath = path.join(tmpDir, ".env");
    try {
      fs.writeFileSync(
        tmpEnvPath,
        'DATABASE_URL="postgresql://local_user:local_pass@localhost:5432/localdb"\n',
        "utf8",
      );

      const resolved = resolveDatabaseUrl({
        env: {},
        envFilePath: tmpEnvPath,
      });
      expect(resolved).toBe(
        "postgresql://local_user:local_pass@localhost:5432/localdb",
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("lazily creates, caches, and exposes PrismaClient methods and model accessors with quoted DATABASE_URL", async () => {
    process.env.DATABASE_URL = '"postgresql://user:pass@localhost:5432/testdb"';
    expect(globalForPrisma.__prisma).toBeUndefined();

    const firstClient = getPrismaClient();
    expect(globalForPrisma.__prisma).toBe(firstClient);
    expect(getPrismaClient()).toBe(firstClient);

    expect(typeof prisma.user.findMany).toBe("function");
    expect(typeof prisma.market.findMany).toBe("function");
    expect(typeof prisma.$transaction).toBe("function");
    expect(typeof prisma.$connect).toBe("function");
    expect(typeof prisma.$disconnect).toBe("function");

    await prisma.$disconnect();
    expect(globalForPrisma.__prisma).toBeUndefined();

    const secondClient = getPrismaClient();
    expect(secondClient).not.toBe(firstClient);
    expect(globalForPrisma.__prisma).toBe(secondClient);
  });

  it("configures serverless vs local pool settings and Prisma transaction options safely", () => {
    expect(DEFAULT_TRANSACTION_OPTIONS).toEqual({
      maxWait: 10_000,
      timeout: 15_000,
    });

    const url = "postgresql://user:pass@pooler.example.com:6543/app";

    const localConfig = createPgPoolConfig(url, false);
    expect(localConfig).toEqual({
      connectionString: url,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      allowExitOnIdle: true,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      maxLifetimeSeconds: 1_800,
    });
    expect(localConfig.statement_timeout).toBeUndefined();
    expect(localConfig.lock_timeout).toBeUndefined();

    const serverlessConfig = createPgPoolConfig(url, true);
    expect(serverlessConfig).toEqual({
      connectionString: url,
      max: 3,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 10_000,
      allowExitOnIdle: true,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      maxLifetimeSeconds: 300,
    });

    process.env.VERCEL = "1";
    expect(createPgPoolConfig(url).max).toBe(3);

    delete process.env.VERCEL;
    process.env.VERCEL_ENV = "production";
    expect(createPgPoolConfig(url).max).toBe(3);

    delete process.env.VERCEL_ENV;
    expect(createPgPoolConfig(url).max).toBe(10);
  });
});

describe("packages/db hot query index migration", () => {
  it("discovers the new index-only migration cleanly and executes dry-run deployPendingMigrations", async () => {
    const migrations = readLocalMigrations();
    const indexMigrationName = "20261230163236_add_hot_query_indexes";
    const priorNames = migrations
      .filter((m) => m.name !== indexMigrationName)
      .map((m) => m.name);

    expect(migrations.at(-1)?.name).toBe(indexMigrationName);
    const indexMigration = migrations.at(-1)!;
    expect(indexMigration.sql).toContain(
      'CREATE INDEX IF NOT EXISTS "Market_createdAt_idx" ON "Market"("createdAt")',
    );
    expect(indexMigration.sql).toContain(
      'CREATE INDEX IF NOT EXISTS "Market_resolution_createdAt_idx" ON "Market"("resolution", "createdAt")',
    );
    expect(indexMigration.sql).toContain(
      'CREATE INDEX IF NOT EXISTS "Position_userId_qty_idx" ON "Position"("userId", "qty")',
    );
    expect(indexMigration.sql).toContain(
      'CREATE INDEX IF NOT EXISTS "OrderHistory_userId_status_createdAt_idx" ON "OrderHistory"("userId", "status", "createdAt")',
    );
    expect(indexMigration.sql).toContain(
      'CREATE INDEX IF NOT EXISTS "OrderHistory_userId_marketId_status_idx" ON "OrderHistory"("userId", "marketId", "status")',
    );
    expect(indexMigration.sql).not.toMatch(/\b(ALTER|DROP|CONCURRENTLY)\b/i);

    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const logs: string[] = [];
    const mockClient: MigrationDbClient = {
      query: async (sql, values) => {
        queries.push({ sql, values });
        if (sql.includes('FROM "_prisma_migrations"')) {
          return {
            rows: priorNames.map((name) => ({ migration_name: name })),
          };
        }
        return { rows: [] };
      },
    };

    const result = await deployPendingMigrations({
      client: mockClient,
      logger: {
        log: (msg: string) => logs.push(msg),
        error: (msg: string) => logs.push(msg),
      },
    });

    expect(result).toEqual({
      totalLocal: migrations.length,
      alreadyApplied: priorNames,
      applied: [indexMigrationName],
    });
    expect(queries.some((q) => q.sql === "BEGIN")).toBe(true);
    expect(queries.some((q) => q.sql === indexMigration.sql)).toBe(true);
    expect(
      queries.some(
        (q) =>
          q.sql.includes('INSERT INTO "_prisma_migrations"') &&
          q.values?.[2] === indexMigrationName,
      ),
    ).toBe(true);
    expect(queries.some((q) => q.sql === "COMMIT")).toBe(true);
    expect(logs.some((line) => line.includes(indexMigrationName))).toBe(true);
  });
});
