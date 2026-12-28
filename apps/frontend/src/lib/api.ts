import axios from "axios";
import type {
  BuyOrderPayload,
  BuyOrderResponse,
  CancelOrderPayload,
  CancelOrderResponse,
  ConversionsQueryParams,
  ConversionsResponse,
  ConvertPayload,
  ConvertResponse,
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
  UserProfile,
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

export async function getBalance(token: string): Promise<UserProfile> {
  const { data } = await apiClient.get<UserProfile>("/balance", {
    headers: buildAuthHeaders(token),
  });
  return data;
}

export async function convertTokens(
  token: string,
  payload: ConvertPayload,
): Promise<ConvertResponse> {
  const { data } = await apiClient.post<ConvertResponse>("/convert", payload, {
    headers: buildAuthHeaders(token),
  });
  return data;
}

export async function getConversions(
  token: string,
  params?: ConversionsQueryParams,
): Promise<ConversionsResponse> {
  const { data } = await apiClient.get<ConversionsResponse>("/conversions", {
    headers: buildAuthHeaders(token),
    params,
  });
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
  const { data } = await apiClient.get<HistoryResponse>("/history", {
    headers: buildAuthHeaders(token),
    params,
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
