import axios from "axios";
import { sanitizeEnvValue } from "./env";
import type {
  BuyOrderPayload,
  BuyOrderResponse,
  CancelOrderPayload,
  CancelOrderResponse,
  HealthResponse,
  HistoryQueryParams,
  HistoryResponse,
  Market,
  MarketOrderbookResponse,
  MarketStatusFilter,
  Position,
  PositionsQueryParams,
  RedeemSharesPayload,
  RedeemSharesResponse,
  SellOrderPayload,
  SellOrderResponse,
  SplitMergePayload,
  SplitMergeResponse,
  UpdateUsernamePayload,
  UserProfile,
  WalletAddPayload,
  WalletAddResponse,
  WalletSendConfirmPayload,
  WalletSendConfirmResponse,
  WalletSendPayload,
  WalletSendRefundPayload,
  WalletSendRefundResponse,
  WalletSendResponse,
  WalletTransfersQueryParams,
  WalletTransfersResponse,
} from "../types/market";

const DEFAULT_API_BASE_URL = "/api";
const MAX_TEXT_ERROR_LENGTH = 240;

function normalizeHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

function isLocalhostHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  if (!normalized) {
    return false;
  }
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized) ||
    normalized === "::1" ||
    normalized === "0:0:0:0:0:0:0:1" ||
    normalized.endsWith(".localhost")
  );
}

function parseApiUrl(url: string): URL | null {
  try {
    if (url.startsWith("//")) {
      return new URL(`http:${url}`);
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
      return new URL(url);
    }
    return new URL(`http://${url}`);
  } catch {
    return null;
  }
}

function isLocalApiUrl(url: string): boolean {
  if (!url || /^\/(?!\/)/.test(url)) {
    return false;
  }
  const parsed = parseApiUrl(url);
  if (!parsed) {
    return false;
  }
  const host = normalizeHostname(parsed.hostname);
  return host === "0.0.0.0" || isLocalhostHostname(host);
}

/**
 * Resolves the API base URL, stripping surrounding quotes and trailing slashes
 * and falling back to `/api` when a localhost URL is configured on a deployed origin.
 */
export function resolveApiBaseUrl(
  rawApiUrl?: string | null,
  browserHostname?: string | null,
): string {
  const cleaned = sanitizeEnvValue(rawApiUrl).replace(/\/+$/, "");
  if (!cleaned) {
    return DEFAULT_API_BASE_URL;
  }

  const effectiveHostname =
    browserHostname !== undefined
      ? (browserHostname ?? "")
      : typeof window !== "undefined"
        ? (window.location?.hostname ?? "")
        : "";

  const normalizedOrigin = normalizeHostname(effectiveHostname);
  if (
    normalizedOrigin &&
    !isLocalhostHostname(normalizedOrigin) &&
    isLocalApiUrl(cleaned)
  ) {
    return DEFAULT_API_BASE_URL;
  }

  return cleaned;
}

export const API_BASE_URL = resolveApiBaseUrl(import.meta.env.VITE_API_URL);

export const apiClient = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    Accept: "application/json",
    "Content-Type": "application/json",
  },
});

function buildAuthHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
  };
}

function extractStructuredError(data: unknown): string | null {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const record = data as { error?: unknown; message?: unknown };
    if (typeof record.error === "string" && record.error.trim()) {
      return record.error.trim();
    }
    if (typeof record.message === "string" && record.message.trim()) {
      return record.message.trim();
    }
  }
  return null;
}

function formatTextErrorBody(rawText: string, status?: number): string | null {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const structured = extractStructuredError(parsed);
      if (structured) {
        return structured;
      }
    } catch {
      // Fall through to plain-text handling
    }
  }

  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) {
    return status
      ? `Server returned an error page (HTTP ${status})`
      : "Server returned an unexpected HTML error response";
  }

  if (trimmed.includes("FUNCTION_INVOCATION_FAILED")) {
    return status
      ? `Backend service failed (HTTP ${status}: FUNCTION_INVOCATION_FAILED)`
      : "Backend service failed (FUNCTION_INVOCATION_FAILED)";
  }

  const collapsed = trimmed.replace(/\s+/g, " ");
  if (collapsed.length > MAX_TEXT_ERROR_LENGTH) {
    return `${collapsed.slice(0, MAX_TEXT_ERROR_LENGTH - 3)}...`;
  }
  return collapsed;
}

function ensureObjectResponse(
  data: unknown,
  endpoint: string,
): Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`Unexpected response from ${endpoint}`);
  }
  return data as Record<string, unknown>;
}

/** Extracts a user-friendly error message from an API or network error. */
export function getApiErrorMessage(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    const data = err.response?.data as unknown;
    const structured = extractStructuredError(data);
    if (structured) {
      return structured;
    }
    if (typeof data === "string") {
      const formatted = formatTextErrorBody(data, status);
      if (formatted) {
        return formatted;
      }
    }
    if (err.message) {
      return err.message;
    }
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return "Unexpected error occurred";
}

export async function getHealth(): Promise<HealthResponse> {
  const { data } = await apiClient.get<HealthResponse>("/health");
  const record = ensureObjectResponse(data, "/health");
  if (typeof record.status !== "string") {
    throw new Error("Unexpected response from /health");
  }
  return data;
}

export async function getMe(token: string): Promise<UserProfile> {
  const { data } = await apiClient.get<UserProfile>("/me", {
    headers: buildAuthHeaders(token),
  });
  ensureObjectResponse(data, "/me");
  return data;
}

export async function updateUsername(
  token: string,
  username: string | null,
): Promise<UserProfile> {
  const payload: UpdateUsernamePayload = { username };
  const { data } = await apiClient.patch<UserProfile>("/me", payload, {
    headers: buildAuthHeaders(token),
  });
  ensureObjectResponse(data, "/me");
  return data;
}

export async function getBalance(token: string): Promise<UserProfile> {
  const { data } = await apiClient.get<UserProfile>("/balance", {
    headers: buildAuthHeaders(token),
  });
  ensureObjectResponse(data, "/balance");
  return data;
}

export async function addWalletUsdt(
  token: string,
  payload: WalletAddPayload,
): Promise<WalletAddResponse> {
  const { data } = await apiClient.post<WalletAddResponse>(
    "/wallet/add",
    payload,
    {
      headers: buildAuthHeaders(token),
    },
  );
  ensureObjectResponse(data, "/wallet/add");
  return data;
}

export async function sendWalletUsdt(
  token: string,
  payload: WalletSendPayload,
): Promise<WalletSendResponse> {
  const { data } = await apiClient.post<WalletSendResponse>(
    "/wallet/send",
    payload,
    {
      headers: buildAuthHeaders(token),
    },
  );
  ensureObjectResponse(data, "/wallet/send");
  return data;
}

export async function confirmWalletSend(
  token: string,
  payload: WalletSendConfirmPayload,
): Promise<WalletSendConfirmResponse> {
  const { data } = await apiClient.post<WalletSendConfirmResponse>(
    "/wallet/send/confirm",
    payload,
    {
      headers: buildAuthHeaders(token),
    },
  );
  ensureObjectResponse(data, "/wallet/send/confirm");
  return data;
}

export async function refundWalletSend(
  token: string,
  payload: WalletSendRefundPayload,
): Promise<WalletSendRefundResponse> {
  const { data } = await apiClient.post<WalletSendRefundResponse>(
    "/wallet/send/refund",
    payload,
    {
      headers: buildAuthHeaders(token),
    },
  );
  ensureObjectResponse(data, "/wallet/send/refund");
  return data;
}

export async function getWalletTransfers(
  token: string,
  params?: WalletTransfersQueryParams,
): Promise<WalletTransfersResponse> {
  const query: Record<string, string | number> = {};
  if (params?.direction) {
    query.direction = params.direction;
  }
  if (typeof params?.limit === "number") {
    query.limit = params.limit;
  }
  if (typeof params?.offset === "number") {
    query.offset = params.offset;
  }

  const { data } = await apiClient.get<WalletTransfersResponse>(
    "/wallet/transfers",
    {
      headers: buildAuthHeaders(token),
      params: Object.keys(query).length > 0 ? query : undefined,
    },
  );
  const record = ensureObjectResponse(data, "/wallet/transfers");
  if (!Array.isArray(record.transfers)) {
    throw new Error("Unexpected response from /wallet/transfers");
  }
  return data;
}

export async function getMarkets(
  status?: MarketStatusFilter,
): Promise<Market[]> {
  const { data } = await apiClient.get<{ markets: Market[] }>("/markets", {
    params: status ? { status } : undefined,
  });
  const record = ensureObjectResponse(data, "/markets");
  if (!Array.isArray(record.markets)) {
    throw new Error("Unexpected response from /markets");
  }
  return record.markets as Market[];
}

export async function getMarket(marketId: string): Promise<Market> {
  const { data } = await apiClient.get<{ market: Market }>(
    `/markets/${encodeURIComponent(marketId)}`,
  );
  const record = ensureObjectResponse(data, "/markets/:id");
  if (!record.market || typeof record.market !== "object") {
    throw new Error("Unexpected response from /markets/:id");
  }
  return record.market as Market;
}

export async function getOrderbook(
  marketId: string,
): Promise<MarketOrderbookResponse> {
  const { data } = await apiClient.get<MarketOrderbookResponse>(
    `/markets/${encodeURIComponent(marketId)}/orderbook`,
  );
  const record = ensureObjectResponse(data, "/markets/:id/orderbook");
  if (!record.yes || !record.no) {
    throw new Error("Unexpected response from /markets/:id/orderbook");
  }
  return data;
}

export async function getPositions(
  token: string,
  params?: PositionsQueryParams,
): Promise<Position[]> {
  const query: Record<string, string | boolean> = {};
  if (params?.marketId?.trim()) {
    query.marketId = params.marketId.trim();
  }
  if (params?.includeZero) {
    query.includeZero = true;
  }

  const { data } = await apiClient.get<{ positions: Position[] }>("/position", {
    headers: buildAuthHeaders(token),
    params: Object.keys(query).length > 0 ? query : undefined,
  });
  const record = ensureObjectResponse(data, "/position");
  if (!Array.isArray(record.positions)) {
    throw new Error("Unexpected response from /position");
  }
  return record.positions as Position[];
}

export async function getHistory(
  token: string,
  params?: HistoryQueryParams,
): Promise<HistoryResponse> {
  const query: Record<string, string | number> = {};
  if (params?.marketId?.trim()) {
    query.marketId = params.marketId.trim();
  }
  if (params?.orderType) {
    query.orderType = params.orderType;
  }
  if (params?.status?.trim()) {
    query.status = params.status.trim();
  }
  if (typeof params?.limit === "number") {
    query.limit = params.limit;
  }
  if (typeof params?.offset === "number") {
    query.offset = params.offset;
  }

  const { data } = await apiClient.get<HistoryResponse>("/history", {
    headers: buildAuthHeaders(token),
    params: Object.keys(query).length > 0 ? query : undefined,
  });
  const record = ensureObjectResponse(data, "/history");
  if (!Array.isArray(record.orders)) {
    throw new Error("Unexpected response from /history");
  }
  return data;
}

export async function buyOrder(
  token: string,
  payload: BuyOrderPayload,
): Promise<BuyOrderResponse> {
  const { data } = await apiClient.post<BuyOrderResponse>("/buy", payload, {
    headers: buildAuthHeaders(token),
  });
  ensureObjectResponse(data, "/buy");
  return data;
}

export async function sellOrder(
  token: string,
  payload: SellOrderPayload,
): Promise<SellOrderResponse> {
  const { data } = await apiClient.post<SellOrderResponse>("/sell", payload, {
    headers: buildAuthHeaders(token),
  });
  ensureObjectResponse(data, "/sell");
  return data;
}

export async function splitShares(
  token: string,
  payload: SplitMergePayload,
): Promise<SplitMergeResponse> {
  const { data } = await apiClient.post<SplitMergeResponse>("/split", payload, {
    headers: buildAuthHeaders(token),
  });
  ensureObjectResponse(data, "/split");
  return data;
}

export async function mergeShares(
  token: string,
  payload: SplitMergePayload,
): Promise<SplitMergeResponse> {
  const { data } = await apiClient.post<SplitMergeResponse>("/merge", payload, {
    headers: buildAuthHeaders(token),
  });
  ensureObjectResponse(data, "/merge");
  return data;
}

export async function cancelOrder(
  token: string,
  payload: CancelOrderPayload,
): Promise<CancelOrderResponse> {
  const { data } = await apiClient.post<CancelOrderResponse>(
    "/cancel",
    payload,
    {
      headers: buildAuthHeaders(token),
    },
  );
  ensureObjectResponse(data, "/cancel");
  return data;
}

export async function redeemShares(
  token: string,
  payload: RedeemSharesPayload,
): Promise<RedeemSharesResponse> {
  const { data } = await apiClient.post<RedeemSharesResponse>(
    "/redeem",
    payload,
    {
      headers: buildAuthHeaders(token),
    },
  );
  ensureObjectResponse(data, "/redeem");
  return data;
}
