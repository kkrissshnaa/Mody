/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  collectSolanaWalletsFromEnvironment,
  confirmWithdrawalWithWallet,
  findMatchingWallet,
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
