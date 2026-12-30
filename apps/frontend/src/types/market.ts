export type PositionType = "Yes" | "No";

export type OrderType = "Buy" | "Sell" | "Split" | "Merge";

export type OrderStatus = "Open" | "Partial" | "Filled" | "Cancelled";

export type MarketStatusFilter = "open" | "resolved";

export type MarketSortOption = "hot" | "newest";

export type BookSide = "bid" | "ask";

export type TransferDirection = "DepositFromWallet" | "WithdrawToWallet";

export type TransferStatus = "Pending" | "Confirmed" | "Refunded";

export type WalletAsset = "USDT";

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
  orderCount?: number;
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
  username?: string | null;
  tradeTokenBalance: number;
  bonusBalance: number;
  withdrawableBalance: number;
  bonusGranted: boolean;
}

export interface UpdateUsernamePayload {
  username: string | null;
}

export type UserRecord = UserProfile;

export interface WalletTransfer {
  id: string;
  userId: string;
  direction: TransferDirection;
  status?: TransferStatus;
  asset: WalletAsset;
  amount: number;
  walletAddress: string;
  reason?: string | null;
  createdAt: string;
}

export interface WalletAddPayload {
  amount: number;
  asset: WalletAsset;
}

export interface WalletAddResponse {
  direction: "DepositFromWallet";
  asset: WalletAsset;
  amount: number;
  transfer: WalletTransfer;
  updatedUser: UserProfile;
}

export interface WalletSendPayload {
  amount: number;
  toAddress?: string;
  asset: WalletAsset;
}

export interface WalletSendResponse {
  direction: "WithdrawToWallet";
  asset: WalletAsset;
  amount: number;
  transfer: WalletTransfer;
  updatedUser: UserProfile;
}

export interface WalletSendConfirmPayload {
  transferId: string;
  signature?: string;
}

export interface WalletSendConfirmResponse {
  transfer: WalletTransfer;
  updatedUser: UserProfile;
}

export interface WalletSendRefundPayload {
  transferId: string;
  reason?: string;
}

export interface WalletSendRefundResponse {
  refunded: boolean;
  alreadyRefunded: boolean;
  amount: number;
  transfer: WalletTransfer;
  updatedUser: UserProfile;
}

export interface WalletTransfersQueryParams {
  direction?: TransferDirection;
  limit?: number;
  offset?: number;
}

export interface HistoryPagination {
  limit: number;
  offset: number;
}

export interface WalletTransfersResponse {
  transfers: WalletTransfer[];
  pagination: HistoryPagination;
}

export interface Position {
  id: string;
  userId: string;
  marketId: string;
  type: PositionType;
  qty: number;
  bonusCost?: number;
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
  status?: OrderStatus | string;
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
  updatedUser: UserProfile;
  orderbook?: MarketOrderbookResponse;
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
  updatedUser: UserProfile;
  orderbook?: MarketOrderbookResponse;
}

export type SellResponse = SellOrderResponse;

export interface SplitMergePayload {
  marketId: string;
  amount: number;
}

export interface SplitMergeResponse {
  updatedUser: UserProfile;
  yesPosition: Position;
  noPosition: Position;
  market: Market;
  orderHistory: OrderHistoryItem;
  orderbook?: MarketOrderbookResponse;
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
  updatedUser: UserProfile;
  orderbook?: MarketOrderbookResponse;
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
  updatedUser: UserProfile;
}

export type RedeemResponse = RedeemSharesResponse;

export interface HealthResponse {
  status: string;
}
