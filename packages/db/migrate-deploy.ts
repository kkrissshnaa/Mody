import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { Client } from "pg";

export interface LocalMigration {
  name: string;
  sqlPath: string;
  sql: string;
}

export interface MigrationDbClient {
  connect?: () => Promise<unknown>;
  query: (
    sql: string,
    values?: unknown[],
  ) => Promise<{ rows: Array<Record<string, unknown>> }>;
  end?: () => Promise<unknown>;
}

export interface DeployMigrationsOptions {
  connectionString?: string;
  migrationsDir?: string;
  client?: MigrationDbClient;
  logger?: Pick<Console, "log" | "error">;
}

export interface DeployMigrationsResult {
  totalLocal: number;
  alreadyApplied: string[];
  applied: string[];
}

const DEFAULT_MIGRATIONS_DIR = path.resolve(
  import.meta.dirname,
  "prisma",
  "migrations",
);

const TIMESTAMPED_MIGRATION_DIR_PATTERN = /^\d+_.+/;

const CREATE_PRISMA_MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
  "id"                  VARCHAR(36) PRIMARY KEY NOT NULL,
  "checksum"            VARCHAR(64) NOT NULL,
  "finished_at"         TIMESTAMPTZ,
  "migration_name"      VARCHAR(255) NOT NULL,
  "logs"                TEXT,
  "rolled_back_at"      TIMESTAMPTZ,
  "started_at"          TIMESTAMPTZ NOT NULL DEFAULT now(),
  "applied_steps_count" INTEGER NOT NULL DEFAULT 0
);
`;

function isValidPostgresUrl(value: string | undefined): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  return /^postgres(?:ql)?:\/\//i.test(trimmed);
}

function resolveDatabaseUrl(): string {
  if (!isValidPostgresUrl(process.env.DATABASE_URL)) {
    const dbEnvPath = path.resolve(import.meta.dirname, ".env");
    dotenv.config({ path: dbEnvPath, override: true });
  }

  const connectionString = process.env.DATABASE_URL?.trim();
  if (!isValidPostgresUrl(connectionString)) {
    throw new Error(
      "Missing or invalid DATABASE_URL. Expected a postgres:// or postgresql:// connection string.",
    );
  }

  return connectionString;
}

function sanitizeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : "Unknown error";
  return raw.replace(/postgres(?:ql)?:\/\/\S+/gi, "[REDACTED_DATABASE_URL]");
}

/** Reads and sorts local timestamped Prisma migration directories ascending. */
export function readLocalMigrations(
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): LocalMigration[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }

  const entries = fs.readdirSync(migrationsDir, { withFileTypes: true });
  const migrationNames = entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        TIMESTAMPED_MIGRATION_DIR_PATTERN.test(entry.name),
    )
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const migrations: LocalMigration[] = [];
  for (const name of migrationNames) {
    const sqlPath = path.join(migrationsDir, name, "migration.sql");
    if (!fs.existsSync(sqlPath) || !fs.statSync(sqlPath).isFile()) {
      continue;
    }
    const sql = fs.readFileSync(sqlPath, "utf8");
    migrations.push({ name, sqlPath, sql });
  }

  return migrations;
}

/** Computes the SHA-256 hex digest for a migration SQL payload. */
export function checksumMigration(sql: string | Uint8Array): string {
  const hash = crypto.createHash("sha256");
  if (typeof sql === "string") {
    hash.update(sql, "utf8");
  } else {
    hash.update(sql);
  }
  return hash.digest("hex");
}

/** Deploys all pending local Prisma migrations over a pg.Client connection. */
export async function deployPendingMigrations(
  options: DeployMigrationsOptions = {},
): Promise<DeployMigrationsResult> {
  const logger = options.logger ?? console;
  const migrations = readLocalMigrations(options.migrationsDir);

  const ownsClient = !options.client;
  const client: MigrationDbClient =
    options.client ??
    new Client({
      connectionString: options.connectionString ?? resolveDatabaseUrl(),
      connectionTimeoutMillis: 10_000,
    });

  try {
    if (ownsClient && client.connect) {
      await client.connect();
    }

    await client.query(CREATE_PRISMA_MIGRATIONS_TABLE_SQL);

    const existingResult = await client.query(
      `SELECT "migration_name"
       FROM "_prisma_migrations"
       WHERE "finished_at" IS NOT NULL
         AND "rolled_back_at" IS NULL`,
    );

    const completedNames = new Set<string>();
    for (const row of existingResult.rows) {
      const name = row["migration_name"];
      if (typeof name === "string" && name.length > 0) {
        completedNames.add(name);
      }
    }

    const alreadyApplied = migrations
      .filter((migration) => completedNames.has(migration.name))
      .map((migration) => migration.name);

    const pending = migrations.filter(
      (migration) => !completedNames.has(migration.name),
    );

    logger.log(
      `Found ${migrations.length} local migration(s); ${alreadyApplied.length} already applied, ${pending.length} pending.`,
    );

    const applied: string[] = [];
    for (const migration of pending) {
      logger.log(`Applying migration ${migration.name}...`);
      await client.query("BEGIN");
      try {
        if (migration.sql.trim().length > 0) {
          await client.query(migration.sql);
        }

        const checksum = checksumMigration(migration.sql);
        await client.query(
          `INSERT INTO "_prisma_migrations" (
            "id",
            "checksum",
            "finished_at",
            "migration_name",
            "logs",
            "rolled_back_at",
            "started_at",
            "applied_steps_count"
          ) VALUES ($1, $2, NOW(), $3, $4, $5, NOW(), $6)`,
          [crypto.randomUUID(), checksum, migration.name, null, null, 1],
        );

        await client.query("COMMIT");
        applied.push(migration.name);
        logger.log(`Applied migration ${migration.name}.`);
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Preserve original migration failure.
        }
        throw new Error(
          `Failed applying migration ${migration.name}: ${sanitizeErrorMessage(error)}`,
        );
      }
    }

    if (pending.length === 0) {
      logger.log("No pending migrations to apply.");
    } else {
      logger.log(`Applied ${applied.length} migration(s) successfully.`);
    }

    return {
      totalLocal: migrations.length,
      alreadyApplied,
      applied,
    };
  } finally {
    if (ownsClient && client.end) {
      try {
        await client.end();
      } catch {
        // Ignore teardown errors when closing pg.Client.
      }
    }
  }
}

if (import.meta.main) {
  deployPendingMigrations().catch((error: unknown) => {
    console.error(`Migration deploy failed: ${sanitizeErrorMessage(error)}`);
    process.exit(1);
  });
}
