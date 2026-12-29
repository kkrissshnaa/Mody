import { getApiErrorMessage } from "./api";

export interface SolanaPublicKeyLike {
  toBase58: () => string;
}

export interface SolanaWalletLike {
  signIn?: (...inputs: unknown[]) => Promise<unknown>;
  signMessage?: (message: Uint8Array, encoding?: string) => Promise<unknown>;
  connect?: () => Promise<unknown>;
  publicKey?: SolanaPublicKeyLike | null;
  isPhantom?: boolean;
  isSolflare?: boolean;
  isBackpack?: boolean;
  isBraveWallet?: boolean;
  isCoinbaseWallet?: boolean;
  isOkxWallet?: boolean;
  isOKExWallet?: boolean;
  isExodus?: boolean;
  isGlow?: boolean;
  isTrust?: boolean;
  isTrustWallet?: boolean;
  isBitKeep?: boolean;
  isCoin98?: boolean;
}

export interface WalletStandardAccountLike {
  address: string;
  publicKey?: Uint8Array;
  chains?: readonly string[];
  features?: readonly string[];
}

export interface WalletStandardLike {
  name?: string;
  icon?: string;
  chains?: readonly string[];
  accounts?: readonly WalletStandardAccountLike[];
  features?: Record<string, unknown>;
}

export interface DetectedSolanaWallet {
  id: string;
  name: string;
  icon?: string;
  provider: SolanaWalletLike;
  isDefaultWindowSolana: boolean;
}

export const WITHDRAW_CONFIRM_TIMEOUT_MS = 60_000;
export const MISSING_SOLANA_WALLET_ERROR =
  "No Solana wallet extension found. Install Phantom, Solflare, Backpack, or another Solana wallet browser extension and refresh to connect.";
const MAX_WALLET_ERROR_LENGTH = 240;

export class WalletConfirmationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WalletConfirmationError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object");
}

function isSolanaProvider(value: unknown): value is SolanaWalletLike {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.signIn === "function" ||
    typeof value.signMessage === "function"
  );
}

function detectBrandFromFlags(provider: SolanaWalletLike): {
  id: string;
  name: string;
} | null {
  if (provider.isPhantom) return { id: "phantom", name: "Phantom" };
  if (provider.isSolflare) return { id: "solflare", name: "Solflare" };
  if (provider.isBackpack) return { id: "backpack", name: "Backpack" };
  if (provider.isBraveWallet) return { id: "brave", name: "Brave Wallet" };
  if (provider.isCoinbaseWallet) {
    return { id: "coinbase", name: "Coinbase Wallet" };
  }
  if (provider.isOkxWallet || provider.isOKExWallet) {
    return { id: "okx", name: "OKX Wallet" };
  }
  if (provider.isExodus) return { id: "exodus", name: "Exodus" };
  if (provider.isGlow) return { id: "glow", name: "Glow" };
  if (provider.isTrust || provider.isTrustWallet) {
    return { id: "trust", name: "Trust Wallet" };
  }
  if (provider.isBitKeep) return { id: "bitget", name: "Bitget Wallet" };
  if (provider.isCoin98) return { id: "coin98", name: "Coin98" };
  return null;
}

function normalizeWalletId(name: string): string {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/\s*wallet$/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || "solana-wallet";
}

function getNestedProvider(
  root: Record<string, unknown>,
  key: string,
  nestedKey?: string,
): unknown {
  const entry = root[key];
  if (!isRecord(entry)) {
    return undefined;
  }
  return nestedKey ? entry[nestedKey] : entry;
}

function isSolanaStandardWallet(wallet: unknown): wallet is WalletStandardLike {
  if (!isRecord(wallet) || typeof wallet.name !== "string") {
    return false;
  }
  const features = isRecord(wallet.features) ? wallet.features : null;
  if (!features) {
    return false;
  }
  const hasSolanaFeature =
    "solana:signIn" in features || "solana:signMessage" in features;
  if (hasSolanaFeature) {
    return true;
  }
  const chains = Array.isArray(wallet.chains) ? wallet.chains : [];
  return (
    chains.some(
      (c) => typeof c === "string" && c.toLowerCase().startsWith("solana:"),
    ) && "standard:connect" in features
  );
}

function wrapStandardWallet(wallet: WalletStandardLike): SolanaWalletLike | null {
  const features = isRecord(wallet.features) ? wallet.features : null;
  if (!features) {
    return null;
  }

  const signInFeature = isRecord(features["solana:signIn"])
    ? (features["solana:signIn"] as {
        signIn?: (...inputs: unknown[]) => Promise<unknown>;
      })
    : null;
  const signMessageFeature = isRecord(features["solana:signMessage"])
    ? (features["solana:signMessage"] as {
        signMessage?: (...inputs: unknown[]) => Promise<unknown>;
      })
    : null;
  const connectFeature = isRecord(features["standard:connect"])
    ? (features["standard:connect"] as {
        connect?: () => Promise<{ accounts?: readonly WalletStandardAccountLike[] }>;
      })
    : null;

  if (
    typeof signInFeature?.signIn !== "function" &&
    typeof signMessageFeature?.signMessage !== "function"
  ) {
    return null;
  }

  let activeAccount: WalletStandardAccountLike | undefined = Array.isArray(
    wallet.accounts,
  )
    ? wallet.accounts[0]
    : undefined;

  const adapter: SolanaWalletLike = {
    get publicKey() {
      const address =
        activeAccount?.address ??
        (Array.isArray(wallet.accounts)
          ? wallet.accounts[0]?.address
          : undefined);
      if (!address) {
        return null;
      }
      return { toBase58: () => address };
    },
    connect:
      typeof connectFeature?.connect === "function"
        ? async () => {
            const res = await connectFeature.connect!();
            if (Array.isArray(res?.accounts) && res.accounts[0]) {
              activeAccount = res.accounts[0];
            } else if (Array.isArray(wallet.accounts) && wallet.accounts[0]) {
              activeAccount = wallet.accounts[0];
            }
            return res;
          }
        : undefined,
    signIn:
      typeof signInFeature?.signIn === "function"
        ? async (...inputs: unknown[]) => {
            const res = await signInFeature.signIn!(...inputs);
            if (Array.isArray(res) && res[0] && isRecord(res[0])) {
              const firstAccount = res[0].account;
              if (
                isRecord(firstAccount) &&
                typeof firstAccount.address === "string"
              ) {
                activeAccount = firstAccount as unknown as WalletStandardAccountLike;
              }
            }
            return res;
          }
        : undefined,
    signMessage:
      typeof signMessageFeature?.signMessage === "function"
        ? async (message: Uint8Array) => {
            if (!activeAccount && typeof connectFeature?.connect === "function") {
              await adapter.connect?.();
            }
            const account =
              activeAccount ??
              (Array.isArray(wallet.accounts) ? wallet.accounts[0] : undefined);
            if (!account) {
              throw new WalletConfirmationError(
                `${wallet.name ?? "Wallet"} did not provide a connected account.`,
              );
            }
            return signMessageFeature.signMessage!({ account, message });
          }
        : undefined,
  };

  return adapter;
}

/**
 * Discovers all Solana wallet extensions available via injected window objects
 * and Wallet Standard registrations, deduplicated cleanly by provider and brand.
 */
export function collectSolanaWalletsFromEnvironment(
  winInput?: unknown,
  standardWalletsInput: ReadonlyArray<unknown> = [],
): DetectedSolanaWallet[] {
  const winRecord = isRecord(winInput) ? winInput : null;
  const result: DetectedSolanaWallet[] = [];
  const seenProviders = new Set<object>();
  const byId = new Map<string, DetectedSolanaWallet>();
  const defaultWindowSolana = winRecord?.solana;

  const registerCandidate = (
    fallbackId: string,
    fallbackName: string,
    candidate: unknown,
    icon?: string,
  ) => {
    if (!isSolanaProvider(candidate)) {
      return;
    }

    const brand = detectBrandFromFlags(candidate);
    const id = brand?.id ?? fallbackId;
    const name = brand?.name ?? fallbackName;
    const isDefault = candidate === defaultWindowSolana;

    const existing = byId.get(id);
    if (existing) {
      if (icon && !existing.icon) {
        existing.icon = icon;
      }
      if (isDefault) {
        existing.isDefaultWindowSolana = true;
      }
      return;
    }

    if (seenProviders.has(candidate)) {
      return;
    }
    seenProviders.add(candidate);

    const entry: DetectedSolanaWallet = {
      id,
      name,
      ...(icon ? { icon } : {}),
      provider: candidate,
      isDefaultWindowSolana: isDefault,
    };
    byId.set(id, entry);
    result.push(entry);
  };

  if (winRecord) {
    registerCandidate(
      "phantom",
      "Phantom",
      getNestedProvider(winRecord, "phantom", "solana"),
    );
    registerCandidate("solflare", "Solflare", winRecord.solflare);
    registerCandidate(
      "backpack",
      "Backpack",
      getNestedProvider(winRecord, "backpack", "solana") ?? winRecord.backpack,
    );
    registerCandidate("brave", "Brave Wallet", winRecord.braveSolana);
    registerCandidate("coinbase", "Coinbase Wallet", winRecord.coinbaseSolana);
    registerCandidate(
      "okx",
      "OKX Wallet",
      getNestedProvider(winRecord, "okxwallet", "solana"),
    );
    registerCandidate(
      "exodus",
      "Exodus",
      getNestedProvider(winRecord, "exodus", "solana"),
    );
    registerCandidate(
      "glow",
      "Glow",
      winRecord.glowSolana ?? winRecord.glow,
    );
    registerCandidate(
      "trust",
      "Trust Wallet",
      getNestedProvider(winRecord, "trustwallet", "solana"),
    );
    registerCandidate(
      "bitget",
      "Bitget Wallet",
      getNestedProvider(winRecord, "bitkeep", "solana"),
    );
    registerCandidate(
      "coin98",
      "Coin98",
      getNestedProvider(winRecord, "coin98", "sol"),
    );
  }

  for (const stdWallet of standardWalletsInput) {
    if (!isSolanaStandardWallet(stdWallet)) {
      continue;
    }
    const name = stdWallet.name!.trim();
    const id = normalizeWalletId(name);
    const existing = byId.get(id);
    if (existing) {
      if (stdWallet.icon && !existing.icon) {
        existing.icon = stdWallet.icon;
      }
      continue;
    }
    const wrapped = wrapStandardWallet(stdWallet);
    if (!wrapped) {
      continue;
    }
    registerCandidate(id, name, wrapped, stdWallet.icon);
  }

  if (winRecord && isSolanaProvider(winRecord.solana)) {
    const fallbackBrand = detectBrandFromFlags(winRecord.solana);
    registerCandidate(
      fallbackBrand?.id ?? "solana",
      fallbackBrand?.name ?? "Solana Wallet",
      winRecord.solana,
    );
  }

  return result;
}

const standardWalletRegistry = new Set<WalletStandardLike>();

/** Subscribes to Wallet Standard browser extensions and returns a cleanup callback. */
export function subscribeWalletStandardWallets(onChange?: () => void): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  const register = (wallet: unknown) => {
    if (isSolanaStandardWallet(wallet)) {
      standardWalletRegistry.add(wallet);
      onChange?.();
    }
  };

  const handleRegisterEvent = (event: Event) => {
    const customEvent = event as CustomEvent<unknown>;
    if (typeof customEvent.detail === "function") {
      try {
        (customEvent.detail as (api: { register: typeof register }) => void)({
          register,
        });
      } catch {
        // Ignore non-standard event listener payload errors
      }
    } else if (customEvent.detail) {
      register(customEvent.detail);
    }
  };

  window.addEventListener("wallet-standard:register-wallet", handleRegisterEvent);
  try {
    window.dispatchEvent(
      new CustomEvent("wallet-standard:app-ready", {
        detail: { register },
      }),
    );
  } catch {
    // Ignore CustomEvent issues in restricted contexts
  }

  return () => {
    window.removeEventListener(
      "wallet-standard:register-wallet",
      handleRegisterEvent,
    );
  };
}

/** Discovers all Solana wallet extensions currently available in the browser. */
export function discoverSolanaWallets(): DetectedSolanaWallet[] {
  if (typeof window === "undefined") {
    return [];
  }
  return collectSolanaWalletsFromEnvironment(
    window,
    Array.from(standardWalletRegistry),
  );
}

/** Finds a connected/preferred wallet extension matching address or wallet id. */
export function findMatchingWallet(
  wallets: ReadonlyArray<DetectedSolanaWallet>,
  preferredWalletId?: string | null,
  expectedAddress?: string | null,
): DetectedSolanaWallet | null {
  if (wallets.length === 0) {
    return null;
  }

  if (preferredWalletId) {
    const byPreferred = wallets.find((w) => w.id === preferredWalletId);
    if (byPreferred) {
      return byPreferred;
    }
  }

  if (expectedAddress) {
    const trimmed = expectedAddress.trim();
    const byAddress = wallets.find((w) => {
      try {
        return w.provider.publicKey?.toBase58?.() === trimmed;
      } catch {
        return false;
      }
    });
    if (byAddress) {
      return byAddress;
    }
  }

  if (wallets.length === 1) {
    return wallets[0] ?? null;
  }

  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  if (typeof btoa === "function") {
    return btoa(binary);
  }
  return Buffer.from(bytes).toString("base64");
}

function extractSignatureString(result: unknown): string | null {
  const candidate = Array.isArray(result) ? result[0] : result;
  if (candidate instanceof Uint8Array) {
    return candidate.length > 0 ? bytesToBase64(candidate) : null;
  }
  if (typeof candidate === "string" && candidate.trim()) {
    return candidate.trim();
  }
  if (isRecord(candidate)) {
    const sig = candidate.signature;
    if (sig instanceof Uint8Array && sig.length > 0) {
      return bytesToBase64(sig);
    }
    if (Array.isArray(sig) && sig.length > 0) {
      return bytesToBase64(Uint8Array.from(sig as number[]));
    }
    if (typeof sig === "string" && sig.trim()) {
      return sig.trim();
    }
  }
  return null;
}

/**
 * Prompts the selected Solana wallet extension to confirm a withdrawal transfer.
 * Throws WalletConfirmationError if rejected, unconfirmed, or timed out.
 */
export async function confirmWithdrawalWithWallet(
  wallet: DetectedSolanaWallet | null,
  params: {
    transferId: string;
    amountCents: number;
    toAddress: string;
    expectedFromAddress?: string | null;
    timeoutMs?: number;
  },
): Promise<string> {
  if (!wallet) {
    throw new WalletConfirmationError(
      "Connected wallet extension was not found to confirm this withdrawal.",
    );
  }

  const provider = wallet.provider;
  const timeoutMs = params.timeoutMs ?? WITHDRAW_CONFIRM_TIMEOUT_MS;

  let timerId: ReturnType<typeof setTimeout> | null = null;
  const withTimeout = <T,>(promise: Promise<T>): Promise<T> => {
    if (timeoutMs <= 0) {
      return promise;
    }
    return new Promise<T>((resolve, reject) => {
      timerId = setTimeout(() => {
        reject(
          new WalletConfirmationError(
            `${wallet.name} confirmation timed out before the transaction was confirmed.`,
          ),
        );
      }, timeoutMs);

      promise.then(
        (val) => {
          if (timerId !== null) clearTimeout(timerId);
          resolve(val);
        },
        (err) => {
          if (timerId !== null) clearTimeout(timerId);
          reject(err);
        },
      );
    });
  };

  try {
    if (
      !provider.publicKey?.toBase58 &&
      typeof provider.connect === "function"
    ) {
      await withTimeout(provider.connect());
    }

    const connectedKey = provider.publicKey?.toBase58?.();
    if (
      params.expectedFromAddress &&
      connectedKey &&
      connectedKey !== params.expectedFromAddress
    ) {
      throw new WalletConfirmationError(
        `${wallet.name} active account does not match your signed-in wallet.`,
      );
    }

    const amountUsd = (params.amountCents / 100).toFixed(2);
    const challengeText = [
      "mody USDT Withdrawal Confirmation",
      `Amount: $${amountUsd} USDT`,
      `To: ${params.toAddress}`,
      `Transfer ID: ${params.transferId}`,
    ].join("\n");

    const encodedMessage = new TextEncoder().encode(challengeText);

    if (typeof provider.signMessage === "function") {
      const signed = await withTimeout(
        provider.signMessage(encodedMessage, "utf8"),
      );
      const signature = extractSignatureString(signed);
      if (!signature) {
        throw new WalletConfirmationError(
          `${wallet.name} did not return a valid confirmation signature.`,
        );
      }
      return signature;
    }

    if (typeof provider.signIn === "function") {
      const signedIn = await withTimeout(
        provider.signIn({
          domain:
            typeof window !== "undefined" ? window.location.host : "mody.local",
          statement: `Confirm $${amountUsd} USDT withdrawal to ${params.toAddress} (${params.transferId})`,
          issuedAt: new Date().toISOString(),
        }),
      );
      const signature = extractSignatureString(signedIn);
      if (!signature) {
        throw new WalletConfirmationError(
          `${wallet.name} did not confirm the withdrawal request.`,
        );
      }
      return signature;
    }

    throw new WalletConfirmationError(
      `${wallet.name} does not support message confirmation.`,
    );
  } catch (err) {
    if (err instanceof WalletConfirmationError) {
      throw err;
    }
    const rawMsg =
      err instanceof Error
        ? err.message
        : typeof err === "string"
          ? err
          : "User rejected or closed the wallet request";
    throw new WalletConfirmationError(
      rawMsg.trim() || `${wallet.name} transaction was not confirmed.`,
    );
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  }
}

/**
 * Extracts a clean HTTP(S) origin (e.g. `https://mody-kkrissshnaa.vercel.app`)
 * from `currentHref` or `window.location.href`, stripping path, query, and hash
 * so Supabase Web3 `options.url` matches strict Redirect URL allowlist entries.
 */
export function resolveWeb3SignInUrl(currentHref?: string): string | undefined {
  let rawHref: string | undefined;
  if (currentHref !== undefined) {
    if (typeof currentHref !== "string") {
      return undefined;
    }
    rawHref = currentHref;
  } else if (typeof window !== "undefined") {
    rawHref = window.location?.href || window.location?.origin;
  }

  if (!rawHref) {
    return undefined;
  }

  const trimmed = rawHref.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    if (!parsed.origin || parsed.origin === "null") {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function extractRawWalletErrorMessage(error: unknown): string {
  if (typeof error === "string") {
    const trimmed = error.trim();
    if (trimmed) {
      return trimmed;
    }
  }

  const apiMessage = getApiErrorMessage(error);
  if (apiMessage !== "Unexpected error occurred") {
    return apiMessage;
  }

  if (isRecord(error)) {
    for (const key of ["message", "error_description", "error"] as const) {
      const candidate = error[key];
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim();
      }
    }
  }

  return apiMessage;
}

function sanitizeWalletErrorMessage(rawMessage: string): string {
  const collapsed = rawMessage
    .replace(/\s+/g, " ")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\bsb_secret_[A-Za-z0-9_-]+/g, "[redacted]")
    .trim();

  if (!collapsed) {
    return "Unexpected error occurred";
  }

  if (/^<!doctype\s+html|^<html\b/i.test(collapsed)) {
    return "Server returned an unexpected HTML error response";
  }

  if (
    !collapsed.startsWith("Backend service failed (") &&
    collapsed.includes("FUNCTION_INVOCATION_FAILED")
  ) {
    return "Backend service failed (FUNCTION_INVOCATION_FAILED)";
  }

  if (collapsed.length > MAX_WALLET_ERROR_LENGTH) {
    return `${collapsed.slice(0, MAX_WALLET_ERROR_LENGTH - 3)}...`;
  }

  return collapsed;
}

/**
 * Formats wallet sign-in errors for UI display, preserving normal and missing-wallet
 * errors while turning Supabase's disallowed Web3 URI error into an actionable
 * configuration message identifying the current origin.
 */
export function formatWalletConnectError(
  error: unknown,
  origin?: string,
): string {
  const rawMessage = extractRawWalletErrorMessage(error);
  const lowerMessage = rawMessage.toLowerCase();

  if (
    lowerMessage.includes("no compatible solana wallet") ||
    lowerMessage.includes("window.solana")
  ) {
    return MISSING_SOLANA_WALLET_ERROR;
  }

  if (
    lowerMessage.includes("using uri which is not allowed") ||
    lowerMessage.includes("signed for another app")
  ) {
    const safeOrigin =
      origin !== undefined
        ? resolveWeb3SignInUrl(origin)
        : resolveWeb3SignInUrl();
    if (safeOrigin) {
      const displayOrigin =
        safeOrigin.length > 120
          ? `${safeOrigin.slice(0, 117)}...`
          : safeOrigin;
      return `Wallet sign-in rejected: origin ${displayOrigin} is not allowed. Add ${displayOrigin} (or ${displayOrigin}/**) to Supabase Authentication -> URL Configuration (Redirect URLs / Site URL) and try again.`;
    }
    return "Wallet sign-in rejected: this site origin is not allowed. Add your site origin to Supabase Authentication -> URL Configuration (Redirect URLs / Site URL) and try again.";
  }

  return sanitizeWalletErrorMessage(rawMessage);
}
