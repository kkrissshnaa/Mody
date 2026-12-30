import { useEffect, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { useSupabase } from "./useSupabase";

export type UserClaims = NonNullable<
  Awaited<ReturnType<SupabaseClient["auth"]["getClaims"]>>["data"]
>["claims"];

function readClaimAddress(claims: UserClaims): string | null {
  const userMetadata = claims.user_metadata as
    | { custom_claims?: { address?: unknown } }
    | undefined;
  const address = userMetadata?.custom_claims?.address;
  return typeof address === "string" ? address : null;
}

function areClaimsEquivalent(
  prev: UserClaims | null,
  next: UserClaims | null,
): boolean {
  if (prev === next) {
    return true;
  }
  if (!prev || !next) {
    return false;
  }
  return (
    prev.sub === next.sub &&
    prev.exp === next.exp &&
    prev.session_id === next.session_id &&
    readClaimAddress(prev) === readClaimAddress(next)
  );
}

export function useUser() {
  const supabase = useSupabase();
  const [claims, setClaims] = useState<UserClaims | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    let inFlightSync: Promise<void> | null = null;

    const syncClaims = () => {
      if (inFlightSync) {
        return inFlightSync;
      }

      inFlightSync = (async () => {
        try {
          const { data, error } = await supabase.auth.getClaims();
          if (!active) return;
          const nextClaims = error ? null : (data?.claims ?? null);
          setClaims((prev) =>
            areClaimsEquivalent(prev, nextClaims) ? prev : nextClaims,
          );
        } catch {
          if (active) {
            setClaims((prev) => (prev === null ? prev : null));
          }
        } finally {
          inFlightSync = null;
          if (active) setLoading(false);
        }
      })();

      return inFlightSync;
    };

    void syncClaims();

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event) => {
      if (event === "INITIAL_SESSION" && inFlightSync) {
        return;
      }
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
