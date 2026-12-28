import { useEffect, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { useSupabase } from "./useSupabase";

export type UserClaims = NonNullable<
  Awaited<ReturnType<SupabaseClient["auth"]["getClaims"]>>["data"]
>["claims"];

export function useUser() {
  const supabase = useSupabase();
  const [claims, setClaims] = useState<UserClaims | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;

    const syncClaims = async () => {
      try {
        const { data, error } = await supabase.auth.getClaims();
        if (!active) return;
        setClaims(error ? null : (data?.claims ?? null));
      } catch {
        if (active) setClaims(null);
      } finally {
        if (active) setLoading(false);
      }
    };

    void syncClaims();

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(() => {
      void syncClaims();
    });

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, [supabase]);

  return {
    claims,
    loading,
  };
}
