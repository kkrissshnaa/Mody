import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { resolveSupabaseConfig } from "../lib/env";

const { url: SUPABASE_URL, publishableKey: SUPABASE_PUBLISHABLE_KEY } =
  resolveSupabaseConfig(
    import.meta.env.VITE_SUPABASE_URL,
    import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
  );

const supabaseClient: SupabaseClient = createClient(
  SUPABASE_URL,
  SUPABASE_PUBLISHABLE_KEY,
);

export function useSupabase(): SupabaseClient {
  return supabaseClient;
}

