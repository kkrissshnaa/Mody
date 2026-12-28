import path from "node:path";
import dotenv from "dotenv";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client";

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

const globalForPrisma = globalThis as typeof globalThis & {
  __prisma?: PrismaClient;
};

function createPrismaClient(): PrismaClient {
  const adapter = new PrismaPg({
    connectionString: resolveDatabaseUrl(),
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  return new PrismaClient({ adapter });
}

export const prisma = globalForPrisma.__prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.__prisma = prisma;
}

export * from "./generated/prisma/client";
