export type PositionType = "Yes" | "No";

export type OrderType = "Buy" | "Sell" | "Split" | "Merge";

export type OrderStatus = "Open" | "Partial" | "Filled" | "Cancelled";

export type MarketStatusFilter = "open" | "resolved";

export type BookSide = "bid" | "ask";

export type ConversionDirection = "UsdtToTradeToken" | "TradeTokenToUsdt";

export type ConvertDirectionInput = "usdt_to_token" | "token_to_usdt";

export interface OrderbookLevel {
  price: number;
  qty: number;
  orderCount: number;
}

export interface OrderbookSummary {
  bids: OrderbookLevel[];
  asks: OrderbookLevel[];
  bestBid: number | null;
  bestAsk: number | null;
}

export interface Market {
  id: string;
  title: string;
  description: string;
  resolutionDescription: string;
  yesOrderbook: OrderbookSummary;
  noOrderbook: OrderbookSummary;
  totalQty: number;
  resolution: PositionType | null;
  creatorId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MarketOrderbookResponse {
  marketId: string;
  resolution: PositionType | null;
  totalQty: number;
  yes: OrderbookSummary;
  no: OrderbookSummary;
}

export interface UserProfile {
  id: string;
  address: string;
  usdtBalance: number;
  tradeTokenBalance: number;
}

export interface UserRecord {
  id: string;
  address: string;
  usdtBalance: number;
  tradeTokenBalance: number;
}

export interface TokenConversion {
  id: string;
  userId: string;
  direction: ConversionDirection;
  amount: number;
  createdAt: string;
}

export interface ConvertPayload {
  direction: ConvertDirectionInput | ConversionDirection;
  amount: number;
}

export interface ConvertResponse {
  direction: ConversionDirection;
  amount: number;
  conversion: TokenConversion;
  updatedUser: UserRecord;
}

export interface ConversionsQueryParams {
  direction?: ConvertDirectionInput | ConversionDirection;
  limit?: number;
  offset?: number;
}

export interface HistoryPagination {
  limit: number;
  offset: number;
}

export interface ConversionsResponse {
  conversions: TokenConversion[];
  pagination: HistoryPagination;
}

export interface Position {
  id: string;
  userId: string;
  marketId: string;
  type: PositionType;
  qty: number;
  market?: Market;
}

export interface PositionsQueryParams {
  marketId?: string;
  includeZero?: boolean;
}

export interface OrderHistoryItem {
  id: string;
  orderType: OrderType;
  positionType: PositionType | null;
  status: OrderStatus;
  qty: number;
  filledQty: number;
  price: number;
  userId: string;
  marketId: string;
  createdAt: string;
  updatedAt: string;
  market?: Market;
}

export interface HistoryQueryParams {
  marketId?: string;
  orderType?: OrderType;
  status?: OrderStatus;
  limit?: number;
  offset?: number;
}

export interface HistoryResponse {
  orders: OrderHistoryItem[];
  pagination: HistoryPagination;
}

export interface Fill {
  makerOrderId: string;
  qty: number;
  price: number;
}

export type Fills = Fill[];

export interface BuyOrderPayload {
  marketId: string;
  amount: number;
  price: number;
  type?: PositionType;
}

export interface SellOrderPayload {
  marketId: string;
  amount: number;
  price: number;
  type: PositionType;
}

export interface BuyOrderResponse {
  status: OrderStatus;
  orderHistory: OrderHistoryItem;
  fills: Fills;
  filledQty: number;
  remainingQty: number;
  actualCost: number;
  refund: number;
  position: Position | null;
  updatedUser: UserRecord;
}

export type BuyResponse = BuyOrderResponse;

export interface SellOrderResponse {
  status: OrderStatus;
  orderHistory: OrderHistoryItem;
  fills: Fills;
  filledQty: number;
  remainingQty: number;
  proceeds: number;
  updatedPosition: Position;
  updatedUser: UserRecord;
}

export type SellResponse = SellOrderResponse;

export interface SplitMergePayload {
  marketId: string;
  amount: number;
}

export interface SplitMergeResponse {
  updatedUser: UserRecord;
  yesPosition: Position;
  noPosition: Position;
  market: Market;
  orderHistory: OrderHistoryItem;
}

export type SplitResponse = SplitMergeResponse;
export type MergeResponse = SplitMergeResponse;

export interface CancelOrderPayload {
  marketId: string;
  orderId: string;
}

export interface CancelOrderResponse {
  cancelledOrderId: string;
  positionType: PositionType;
  side: BookSide;
  refundedTokens: number;
  restoredShares: number;
  updatedUser: UserRecord;
}

export type CancelResponse = CancelOrderResponse;

export interface RedeemSharesPayload {
  marketId: string;
}

export interface RedeemSharesResponse {
  marketId: string;
  resolution: PositionType;
  redeemedQty: number;
  payout: number;
  updatedUser: UserRecord;
}

export type RedeemResponse = RedeemSharesResponse;

export interface HealthResponse {
  status: string;
}
