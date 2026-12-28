import axios from "axios";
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

export const API_BASE_URL =
  import.meta.env.VITE_API_URL?.trim() || "http://localhost:3000";

export const apiClient = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    "Content-Type": "application/json",
  },
});

function buildAuthHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
  };
}

/** Extracts a user-friendly error message from an API or network error. */
export function getApiErrorMessage(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data as { error?: unknown } | undefined;
    if (typeof data?.error === "string" && data.error.trim()) {
      return data.error;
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
  return data;
}

export async function getMe(token: string): Promise<UserProfile> {
  const { data } = await apiClient.get<UserProfile>("/me", {
    headers: buildAuthHeaders(token),
  });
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
  return data;
}

export async function getBalance(token: string): Promise<UserProfile> {
  const { data } = await apiClient.get<UserProfile>("/balance", {
    headers: buildAuthHeaders(token),
  });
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
  return data;
}

export async function getMarkets(
  status?: MarketStatusFilter,
): Promise<Market[]> {
  const { data } = await apiClient.get<{ markets: Market[] }>("/markets", {
    params: status ? { status } : undefined,
  });
  return data.markets;
}

export async function getMarket(marketId: string): Promise<Market> {
  const { data } = await apiClient.get<{ market: Market }>(
    `/markets/${encodeURIComponent(marketId)}`,
  );
  return data.market;
}

export async function getOrderbook(
  marketId: string,
): Promise<MarketOrderbookResponse> {
  const { data } = await apiClient.get<MarketOrderbookResponse>(
    `/markets/${encodeURIComponent(marketId)}/orderbook`,
  );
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
  return data.positions;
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
  return data;
}

export async function buyOrder(
  token: string,
  payload: BuyOrderPayload,
): Promise<BuyOrderResponse> {
  const { data } = await apiClient.post<BuyOrderResponse>("/buy", payload, {
    headers: buildAuthHeaders(token),
  });
  return data;
}

export async function sellOrder(
  token: string,
  payload: SellOrderPayload,
): Promise<SellOrderResponse> {
  const { data } = await apiClient.post<SellOrderResponse>("/sell", payload, {
    headers: buildAuthHeaders(token),
  });
  return data;
}

export async function splitShares(
  token: string,
  payload: SplitMergePayload,
): Promise<SplitMergeResponse> {
  const { data } = await apiClient.post<SplitMergeResponse>("/split", payload, {
    headers: buildAuthHeaders(token),
  });
  return data;
}

export async function mergeShares(
  token: string,
  payload: SplitMergePayload,
): Promise<SplitMergeResponse> {
  const { data } = await apiClient.post<SplitMergeResponse>("/merge", payload, {
    headers: buildAuthHeaders(token),
  });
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
  return data;
}
