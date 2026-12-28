import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const SUPABASE_URL =
  import.meta.env.VITE_SUPABASE_URL ||
  "https://fixdclaajatpzrptuhmr.supabase.co";

const SUPABASE_PUBLISHABLE_KEY =
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
  "sb_publishable_4UJQYp7I7HZSRg157hJxDg_zn-cdtuv";

const supabaseClient: SupabaseClient = createClient(
  SUPABASE_URL,
  SUPABASE_PUBLISHABLE_KEY,
);

export function useSupabase(): SupabaseClient {
  return supabaseClient;
}
