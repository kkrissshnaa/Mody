const DB_UNAVAILABLE_CODES = new Set([
  // Prisma initialization / connection / pool timeout codes
  "P1000",
  "P1001",
  "P1002",
  "P1003",
  "P1008",
  "P1011",
  "P1017",
  "P2024",
  // Node / pg network & PostgreSQL connection failure SQLSTATE codes
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "57P01",
  "57P02",
  "57P03",
  "53300",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08007",
  "08P01",
]);

const DB_UNAVAILABLE_MESSAGE_PATTERNS = [
  "missing database_url",
  "invalid database_url",
  "missing or invalid database_url",
  "invalid postgres_prisma_url",
  "invalid postgres_url",
  "invalid neon_database_url",
  "expected a postgres:// or postgresql:// connection string",
  "prisma+postgres://",
  "prisma+postgresql://",
  "can't reach database server",
  "connection terminated unexpectedly",
  "timeout exceeded when trying to connect",
  "the database system is starting up",
  "too many clients already",
  "econnrefused",
  "etimedout",
  "enotfound",
  "econnreset",
];

function unwrapMatchingQuotes(value: string): string {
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

/** Sanitizes a scalar environment variable by stripping whitespace, surrounding quotes, and accidental KEY= prefixes. */
export function sanitizeEnvValue(
  raw: string | undefined,
  envVarName?: string,
): string {
  if (!raw) {
    return "";
  }

  let cleaned = unwrapMatchingQuotes(raw);
  if (envVarName) {
    const prefix = `${envVarName}=`;
    if (cleaned.startsWith(prefix)) {
      cleaned = unwrapMatchingQuotes(cleaned.slice(prefix.length));
    }
  }
  return cleaned;
}

/** Parses a comma-separated environment variable list while unwrapping outer or per-item quotes. */
export function parseEnvList(
  raw: string | undefined,
  envVarName?: string,
): string[] {
  if (!raw) {
    return [];
  }

  let cleaned = raw.trim();
  if (envVarName) {
    const prefix = `${envVarName}=`;
    if (cleaned.startsWith(prefix)) {
      cleaned = cleaned.slice(prefix.length).trim();
    }
  }

  if (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('"') &&
      cleaned.endsWith('"') &&
      !cleaned.slice(1, -1).includes('"')) ||
      (cleaned.startsWith("'") &&
        cleaned.endsWith("'") &&
        !cleaned.slice(1, -1).includes("'")))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  if (!cleaned) {
    return [];
  }

  return cleaned
    .split(",")
    .map((item) => sanitizeEnvValue(item))
    .filter(Boolean);
}

/** Checks whether DATABASE_URL looks like a configured postgres:// or postgresql:// connection string without exposing it. */
export function isDatabaseConfigured(): boolean {
  const url = sanitizeEnvValue(process.env.DATABASE_URL, "DATABASE_URL");
  return /^postgres(?:ql)?:\/\//i.test(url);
}

/** Checks whether SUPABASE_SECRET_KEY is non-empty after sanitization without exposing it. */
export function isSupabaseConfigured(): boolean {
  return (
    sanitizeEnvValue(process.env.SUPABASE_SECRET_KEY, "SUPABASE_SECRET_KEY")
      .length > 0
  );
}

/** Redacts connection credentials and bearer tokens before writing error messages to logs. */
export function sanitizeLogMessage(message: string): string {
  return message
    .replace(/(postgres(?:ql)?:\/\/)[^@\s"'`]+@/gi, "$1***@")
    .replace(/(bearer\s+)[a-z0-9._-]+/gi, "$1***");
}

function readErrorStringProp(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = obj[key];
  return typeof value === "string" ? value : undefined;
}

/** Determines whether an error represents database misconfiguration or temporary Postgres unavailability. */
export function isDatabaseUnavailableError(error: unknown): boolean {
  const queue: unknown[] = [error];
  const visited = new Set<unknown>();

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== "object" || visited.has(current)) {
      continue;
    }
    visited.add(current);

    const record = current as Record<string, unknown>;
    const name = readErrorStringProp(record, "name");
    if (
      name === "PrismaClientInitializationError" ||
      name === "PrismaClientRustPanicError"
    ) {
      return true;
    }

    const code =
      readErrorStringProp(record, "code") ??
      readErrorStringProp(record, "originalCode");
    if (code && DB_UNAVAILABLE_CODES.has(code.toUpperCase())) {
      return true;
    }

    const message = readErrorStringProp(record, "message");
    if (message) {
      const normalized = message.toLowerCase();
      if (
        DB_UNAVAILABLE_MESSAGE_PATTERNS.some((pattern) =>
          normalized.includes(pattern),
        )
      ) {
        return true;
      }
    }

    if ("cause" in record) {
      queue.push(record.cause);
    }
    if ("driverAdapterError" in record) {
      queue.push(record.driverAdapterError);
    }
  }

  return false;
}
