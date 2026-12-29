/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  collectSolanaWalletsFromEnvironment,
  confirmWithdrawalWithWallet,
  findMatchingWallet,
  formatWalletConnectError,
  MISSING_SOLANA_WALLET_ERROR,
  resolveWeb3SignInUrl,
  WalletConfirmationError,
} from "./wallets";

describe("Solana multi-extension wallet detection", () => {
  it("lists multiple distinct installed wallet extensions without duplicates", () => {
    const phantomProvider = {
      isPhantom: true,
      signIn: async () => ({ signedMessage: "", signature: new Uint8Array([1]) }),
    };
    const solflareProvider = {
      isSolflare: true,
      signMessage: async () => ({ signature: new Uint8Array([2]) }),
    };
    const backpackProvider = {
      isBackpack: true,
      signMessage: async () => ({ signature: new Uint8Array([3]) }),
    };

    const fakeWindow = {
      solana: phantomProvider,
      phantom: { solana: phantomProvider },
      solflare: solflareProvider,
      backpack: { solana: backpackProvider },
    };

    const wallets = collectSolanaWalletsFromEnvironment(fakeWindow, [
      {
        name: "Phantom",
        icon: "data:image/svg+xml;base64,PHN2Zz4=",
        chains: ["solana:mainnet"],
        features: { "solana:signIn": { signIn: async () => [] } },
      },
      {
        name: "Glow Wallet",
        icon: "data:image/svg+xml;base64,Z2xvdw==",
        chains: ["solana:mainnet"],
        features: {
          "standard:connect": {
            connect: async () => ({
              accounts: [{ address: "GlowAddr111" }],
            }),
          },
          "solana:signMessage": {
            signMessage: async () => [{ signature: new Uint8Array([4]) }],
          },
        },
      },
    ]);

    assert.deepEqual(
      wallets.map((w) => w.name),
      ["Phantom", "Solflare", "Backpack", "Glow Wallet"],
    );
    assert.equal(wallets[0]?.isDefaultWindowSolana, true);
    assert.equal(wallets[0]?.icon, "data:image/svg+xml;base64,PHN2Zz4=");
  });

  it("matches preferred wallet id or active public key and avoids guessing among multiples", () => {
    const wallets = collectSolanaWalletsFromEnvironment({
      phantom: {
        solana: {
          isPhantom: true,
          publicKey: { toBase58: () => "PhantomPubkey111" },
          signMessage: async () => ({ signature: new Uint8Array([1]) }),
        },
      },
      solflare: {
        isSolflare: true,
        publicKey: { toBase58: () => "SolflarePubkey222" },
        signMessage: async () => ({ signature: new Uint8Array([2]) }),
      },
    });

    assert.equal(wallets.length, 2);
    assert.equal(
      findMatchingWallet(wallets, "solflare", null)?.id,
      "solflare",
    );
    assert.equal(
      findMatchingWallet(wallets, null, "PhantomPubkey111")?.id,
      "phantom",
    );
    assert.equal(findMatchingWallet(wallets, null, "OtherKey999"), null);
  });
});

describe("confirmWithdrawalWithWallet", () => {
  it("resolves a base64 signature when the user confirms in the wallet", async () => {
    const [wallet] = collectSolanaWalletsFromEnvironment({
      phantom: {
        solana: {
          isPhantom: true,
          publicKey: { toBase58: () => "AlicePubkey111" },
          signMessage: async () => ({ signature: new Uint8Array([10, 20, 30]) }),
        },
      },
    });

    const sig = await confirmWithdrawalWithWallet(wallet ?? null, {
      transferId: "txfr-1",
      amountCents: 2500,
      toAddress: "AlicePubkey111",
      expectedFromAddress: "AlicePubkey111",
      timeoutMs: 1000,
    });

    assert.ok(sig.length > 0);
  });

  it("throws WalletConfirmationError when user rejects or wallet times out", async () => {
    const [rejectingWallet] = collectSolanaWalletsFromEnvironment({
      phantom: {
        solana: {
          isPhantom: true,
          publicKey: { toBase58: () => "AlicePubkey111" },
          signMessage: async () => {
            throw new Error("User rejected the request.");
          },
        },
      },
    });

    await assert.rejects(
      confirmWithdrawalWithWallet(rejectingWallet ?? null, {
        transferId: "txfr-2",
        amountCents: 1500,
        toAddress: "AlicePubkey111",
        timeoutMs: 1000,
      }),
      WalletConfirmationError,
    );

    const [stallingWallet] = collectSolanaWalletsFromEnvironment({
      solflare: {
        isSolflare: true,
        publicKey: { toBase58: () => "AlicePubkey111" },
        signMessage: () => new Promise(() => {}),
      },
    });

    await assert.rejects(
      confirmWithdrawalWithWallet(stallingWallet ?? null, {
        transferId: "txfr-3",
        amountCents: 1500,
        toAddress: "AlicePubkey111",
        timeoutMs: 25,
      }),
      /timed out/i,
    );
  });
});

describe("resolveWeb3SignInUrl", () => {
  it("normalizes path, query, hash, and credentials down to a clean HTTP(S) origin", () => {
    assert.equal(
      resolveWeb3SignInUrl(
        "https://mody-kkrissshnaa.vercel.app/markets?tab=hot&market=123#orderbook",
      ),
      "https://mody-kkrissshnaa.vercel.app",
    );
    assert.equal(
      resolveWeb3SignInUrl("http://localhost:5173/portfolio?code=abc#top"),
      "http://localhost:5173",
    );
    assert.equal(
      resolveWeb3SignInUrl("  https://user:pass@mody-kkrissshnaa.vercel.app:443/  "),
      "https://mody-kkrissshnaa.vercel.app",
    );
  });

  it("reads window.location.href when currentHref is omitted", () => {
    const originalWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        location: {
          href: "https://mody-kkrissshnaa.vercel.app/?view=user#wallet",
        },
      },
    });

    try {
      assert.equal(
        resolveWeb3SignInUrl(),
        "https://mody-kkrissshnaa.vercel.app",
      );
    } finally {
      if (originalWindow === undefined) {
        Reflect.deleteProperty(globalThis, "window");
      } else {
        Object.defineProperty(globalThis, "window", {
          configurable: true,
          writable: true,
          value: originalWindow,
        });
      }
    }
  });

  it("returns undefined for empty, relative, non-HTTP(S), or invalid URLs", () => {
    assert.equal(resolveWeb3SignInUrl(undefined), undefined);
    assert.equal(resolveWeb3SignInUrl(""), undefined);
    assert.equal(resolveWeb3SignInUrl("   "), undefined);
    assert.equal(resolveWeb3SignInUrl("/markets"), undefined);
    assert.equal(resolveWeb3SignInUrl("not-a-valid-url"), undefined);
    assert.equal(resolveWeb3SignInUrl("javascript:alert(1)"), undefined);
    assert.equal(resolveWeb3SignInUrl("data:text/plain,hello"), undefined);
    assert.equal(resolveWeb3SignInUrl("file:///index.html"), undefined);
    assert.equal(resolveWeb3SignInUrl("ftp://mody.example.com"), undefined);
  });
});

describe("formatWalletConnectError", () => {
  it("formats Supabase disallowed Web3 URI errors with the current origin and Supabase URL Configuration guidance", () => {
    const supabaseError = new Error(
      "Signed Solana message is using URI which is not allowed on this server, message was signed for another app",
    );

    const formatted = formatWalletConnectError(
      supabaseError,
      "https://mody-kkrissshnaa.vercel.app/markets?tab=hot",
    );

    assert.ok(formatted.includes("https://mody-kkrissshnaa.vercel.app"));
    assert.ok(formatted.includes("https://mody-kkrissshnaa.vercel.app/**"));
    assert.ok(formatted.includes("Supabase Authentication -> URL Configuration"));
    assert.ok(formatted.includes("Redirect URLs / Site URL"));
    assert.ok(!formatted.includes("/markets?tab=hot"));
  });

  it("falls back cleanly when Supabase returns a disallowed Web3 URI error without a valid origin", () => {
    const formatted = formatWalletConnectError(
      {
        message:
          "Signed Solana message is using URI which is not allowed on this server, message was signed for another app",
      },
      "javascript:alert(1)",
    );

    assert.ok(formatted.includes("Supabase Authentication -> URL Configuration"));
    assert.ok(!formatted.includes("javascript:"));
    assert.ok(!formatted.includes("undefined"));

    const omittedOrigin = formatWalletConnectError(
      "Signed Solana message is using URI which is not allowed on this server",
    );
    assert.ok(
      omittedOrigin.includes("Supabase Authentication -> URL Configuration"),
    );
  });

  it("preserves missing-wallet UX for window.solana / no compatible wallet errors", () => {
    assert.equal(
      formatWalletConnectError(
        new Error(
          "@supabase/auth-js: No compatible Solana wallet interface on the window object (window.solana) detected.",
        ),
        "https://mody-kkrissshnaa.vercel.app",
      ),
      MISSING_SOLANA_WALLET_ERROR,
    );
    assert.equal(
      formatWalletConnectError(new Error("window.solana is unavailable")),
      MISSING_SOLANA_WALLET_ERROR,
    );
  });

  it("preserves normal error messages while safely truncating and sanitizing leaks", () => {
    assert.equal(
      formatWalletConnectError(new Error("User rejected the request.")),
      "User rejected the request.",
    );
    assert.equal(
      formatWalletConnectError({ error_description: "Session expired" }),
      "Session expired",
    );
    assert.equal(
      formatWalletConnectError(
        new Error("<!doctype html><html><body>502 Bad Gateway</body></html>"),
      ),
      "Server returned an unexpected HTML error response",
    );
    assert.equal(
      formatWalletConnectError(
        new Error("Auth failed with Bearer eyJhbGciOiJIUzI1NiJ9.secret"),
      ),
      "Auth failed with Bearer [redacted]",
    );

    const longMessage = "Wallet failure: " + "x".repeat(300);
    const truncated = formatWalletConnectError(new Error(longMessage));
    assert.equal(truncated.length, 240);
    assert.ok(truncated.endsWith("..."));

    assert.equal(formatWalletConnectError(null), "Unexpected error occurred");
  });
});
