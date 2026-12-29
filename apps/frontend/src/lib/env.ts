export const DEFAULT_SUPABASE_URL = "https://fixdclaajatpzrptuhmr.supabase.co";
export const DEFAULT_SUPABASE_PUBLISHABLE_KEY =
  "sb_publishable_4UJQYp7I7HZSRg157hJxDg_zn-cdtuv";

/** Trims whitespace and strips matching accidental surrounding quotes from env strings. */
export function sanitizeEnvValue(value?: string | null): string {
  if (typeof value !== "string") {
    return "";
  }
  let cleaned = value.trim();
  while (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'")))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned;
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export interface SupabaseClientConfig {
  url: string;
  publishableKey: string;
}

/** Resolves and sanitizes Supabase client env vars with safe defaults. */
export function resolveSupabaseConfig(
  rawUrl?: string | null,
  rawPublishableKey?: string | null,
): SupabaseClientConfig {
  const cleanedUrl = sanitizeEnvValue(rawUrl).replace(/\/+$/, "");
  const cleanedKey = sanitizeEnvValue(rawPublishableKey);

  return {
    url:
      cleanedUrl && isValidHttpUrl(cleanedUrl)
        ? cleanedUrl
        : DEFAULT_SUPABASE_URL,
    publishableKey: cleanedKey || DEFAULT_SUPABASE_PUBLISHABLE_KEY,
  };
}
