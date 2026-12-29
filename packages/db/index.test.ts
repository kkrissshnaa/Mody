import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  getPrismaClient,
  prisma,
  resolveDatabaseUrl,
  sanitizeDatabaseEnvValue,
} from "./index.ts";

const ENV_KEYS = [
  "DATABASE_URL",
  "POSTGRES_PRISMA_URL",
  "POSTGRES_URL",
  "NEON_DATABASE_URL",
  "VERCEL",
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
});
