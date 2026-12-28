import { useEffect, useMemo, useState } from "react";
import { getApiErrorMessage, getConversions, getHistory } from "../lib/api";
import {
  COLLATERAL_PER_SHARE_PAIR,
  formatCents,
  formatDateTime,
  formatPriceCents,
  formatShares,
} from "../lib/format";
import type {
  CancelOrderPayload,
  ConversionDirection,
  ConvertDirectionInput,
  ConvertPayload,
  OrderHistoryItem,
  OrderStatus,
  OrderType,
  Position,
  TokenConversion,
  UserProfile,
} from "../types/market";
import { type ConvertActionResult, TokenConverter } from "./TokenConverter";

interface PortfolioPanelProps {
  isConnected: boolean;
  profile: UserProfile | null;
  positions: Position[];
  historyRefreshKey: number;
  getAccessToken: () => Promise<string | null>;
  onConvertTokens: (payload: ConvertPayload) => Promise<ConvertActionResult>;
  onCancelOrder: (payload: CancelOrderPayload) => Promise<void>;
  onRedeemShares: (marketId: string) => Promise<void>;
  onOpenMarket: (marketId: string) => void;
  onConnect: () => void;
  onRefreshAccount: () => Promise<void>;
}

interface HistoryFetchState {
  key: string;
  orders: OrderHistoryItem[];
  error: string | null;
}

interface ConversionFetchState {
  key: string;
  conversions: TokenConversion[];
  error: string | null;
}

const HISTORY_PAGE_SIZE = 25;
const CONVERSIONS_PAGE_SIZE = 20;

const ORDER_TYPES: ReadonlyArray<OrderType> = ["Buy", "Sell", "Split", "Merge"];
const ORDER_STATUSES: ReadonlyArray<OrderStatus> = [
  "Open",
  "Partial",
  "Filled",
  "Cancelled",
];

function getStatusBadgeClass(status: OrderStatus): string {
  if (status === "Open") return "pm-badge pm-badge--open";
  if (status === "Partial") return "pm-badge pm-badge--partial";
  if (status === "Filled") return "pm-badge pm-badge--yes";
  return "pm-badge pm-badge--cancelled";
}

function getConversionBadgeClass(direction: ConversionDirection): string {
  return direction === "UsdtToTradeToken"
    ? "pm-badge pm-badge--yes"
    : "pm-badge pm-badge--partial";
}

function formatConversionDirection(direction: ConversionDirection): string {
  return direction === "UsdtToTradeToken"
    ? "USDT → Trade Tokens"
    : "Trade Tokens → USDT";
}

export function PortfolioPanel({
  isConnected,
  profile,
  positions,
  historyRefreshKey,
  getAccessToken,
  onConvertTokens,
  onCancelOrder,
  onRedeemShares,
  onOpenMarket,
  onConnect,
  onRefreshAccount,
}: PortfolioPanelProps) {
  const [orderTypeFilter, setOrderTypeFilter] = useState<"" | OrderType>("");
  const [statusFilter, setStatusFilter] = useState<"" | OrderStatus>("");
  const [offset, setOffset] = useState(0);

  const [conversionDirectionFilter, setConversionDirectionFilter] = useState<
    "" | ConvertDirectionInput
  >("");
  const [conversionOffset, setConversionOffset] = useState(0);

  const [localRefreshTick, setLocalRefreshTick] = useState(0);
  const [cancellingOrderId, setCancellingOrderId] = useState<string | null>(
    null,
  );
  const [redeemingMarketId, setRedeemingMarketId] = useState<string | null>(
    null,
  );
  const [refreshingAll, setRefreshingAll] = useState(false);

  const [historyState, setHistoryState] = useState<HistoryFetchState>({
    key: "",
    orders: [],
    error: null,
  });

  const [conversionState, setConversionState] = useState<ConversionFetchState>({
    key: "",
    conversions: [],
    error: null,
  });

  const requestKey = isConnected
    ? `${profile?.id ?? "auth"}:${orderTypeFilter}:${statusFilter}:${offset}:${historyRefreshKey}:${localRefreshTick}`
    : "";

  const conversionRequestKey = isConnected
    ? `${profile?.id ?? "auth"}:${conversionDirectionFilter}:${conversionOffset}:${historyRefreshKey}:${localRefreshTick}`
    : "";

  useEffect(() => {
    if (!isConnected || !requestKey) {
      return;
    }

    let active = true;

    const loadHistory = async () => {
      try {
        const token = await getAccessToken();
        if (!active || !token) {
          return;
        }
        const response = await getHistory(token, {
          orderType: orderTypeFilter || undefined,
          status: statusFilter || undefined,
          limit: HISTORY_PAGE_SIZE,
          offset,
        });
        if (!active) {
          return;
        }
        setHistoryState({
          key: requestKey,
          orders: response.orders,
          error: null,
        });
      } catch (err) {
        if (!active) {
          return;
        }
        setHistoryState((prev) => ({
          key: requestKey,
          orders: prev.orders,
          error: getApiErrorMessage(err),
        }));
      }
    };

    void loadHistory();

    return () => {
      active = false;
    };
  }, [
    getAccessToken,
    isConnected,
    offset,
    orderTypeFilter,
    requestKey,
    statusFilter,
  ]);

  useEffect(() => {
    if (!isConnected || !conversionRequestKey) {
      return;
    }

    let active = true;

    const loadConversions = async () => {
      try {
        const token = await getAccessToken();
        if (!active || !token) {
          return;
        }
        const response = await getConversions(token, {
          direction: conversionDirectionFilter || undefined,
          limit: CONVERSIONS_PAGE_SIZE,
          offset: conversionOffset,
        });
        if (!active) {
          return;
        }
        setConversionState({
          key: conversionRequestKey,
          conversions: response.conversions,
          error: null,
        });
      } catch (err) {
        if (!active) {
          return;
        }
        setConversionState((prev) => ({
          key: conversionRequestKey,
          conversions: prev.conversions,
          error: getApiErrorMessage(err),
        }));
      }
    };

    void loadConversions();

    return () => {
      active = false;
    };
  }, [
    conversionDirectionFilter,
    conversionOffset,
    conversionRequestKey,
    getAccessToken,
    isConnected,
  ]);

  const { totalShares, redeemableCents } = useMemo(() => {
    let shares = 0;
    let claimable = 0;
    for (const pos of positions) {
      shares += pos.qty;
      if (pos.market?.resolution && pos.market.resolution === pos.type) {
        claimable += pos.qty * COLLATERAL_PER_SHARE_PAIR;
      }
    }
    return { totalShares: shares, redeemableCents: claimable };
  }, [positions]);

  if (!isConnected) {
    return (
      <section className="pm-card" aria-label="Portfolio">
        <div className="pm-empty-state pm-stack-sm" style={{ padding: 48 }}>
          <h2 style={{ fontSize: 18 }}>Wallet Not Connected</h2>
          <p className="text-secondary">
            Connect your Solana wallet to view your USDT and Trade Token
            balances, convert tokens 1:1, manage active market positions, and
            inspect order and conversion history.
          </p>
          <div>
            <button
              type="button"
              className="pm-btn pm-btn--primary"
              onClick={onConnect}
            >
              Connect Wallet
            </button>
          </div>
        </div>
      </section>
    );
  }

  const historyLoading = historyState.key !== requestKey;
  const orders = historyState.orders;
  const historyError = historyState.error;

  const conversionsLoading = conversionState.key !== conversionRequestKey;
  const conversions = conversionState.conversions;
  const conversionsError = conversionState.error;

  const handleRefreshAll = async () => {
    setRefreshingAll(true);
    try {
      await onRefreshAccount();
      setLocalRefreshTick((prev) => prev + 1);
    } finally {
      setRefreshingAll(false);
    }
  };

  const handleCancel = async (order: OrderHistoryItem) => {
    setCancellingOrderId(order.id);
    try {
      await onCancelOrder({
        marketId: order.marketId,
        orderId: order.id,
      });
      setLocalRefreshTick((prev) => prev + 1);
    } finally {
      setCancellingOrderId(null);
    }
  };

  const handleRedeem = async (marketId: string) => {
    setRedeemingMarketId(marketId);
    try {
      await onRedeemShares(marketId);
    } finally {
      setRedeemingMarketId(null);
    }
  };

  return (
    <section className="pm-stack" aria-label="Portfolio">
      <div className="pm-section-header">
        <div>
          <h1 style={{ fontSize: 20 }}>Portfolio</h1>
          <p className="text-sm text-secondary">
            USDT and Trade Token balances, 1:1 converter, active Yes/No
            positions, and execution history.
          </p>
        </div>

        <button
          type="button"
          className="pm-btn pm-btn--secondary pm-btn--sm"
          onClick={handleRefreshAll}
          disabled={refreshingAll}
        >
          {refreshingAll ? "Refreshing…" : "Refresh Portfolio"}
        </button>
      </div>

      <div className="pm-stat-grid">
        <div className="pm-stat-card">
          <span className="pm-stat-label">USDT Balance</span>
          <span className="pm-stat-value">
            {formatCents(profile?.usdtBalance)}
          </span>
          <span className="text-xs text-muted">1:1 convertible anytime</span>
        </div>
        <div className="pm-stat-card">
          <span className="pm-stat-label">Trade Token Balance</span>
          <span className="pm-stat-value text-yes">
            {formatCents(profile?.tradeTokenBalance)}
          </span>
          <span className="text-xs text-muted">
            Trading &amp; split collateral
          </span>
        </div>
        <div className="pm-stat-card">
          <span className="pm-stat-label">Active Positions</span>
          <span className="pm-stat-value">{positions.length}</span>
          <span className="text-xs text-muted tabular-nums">
            {formatShares(totalShares)} total shares
          </span>
        </div>
        <div className="pm-stat-card">
          <span className="pm-stat-label">Claimable Payout</span>
          <span
            className={`pm-stat-value${redeemableCents > 0 ? " text-yes" : ""}`}
          >
            {formatCents(redeemableCents)}
          </span>
          <span className="text-xs text-muted">Settled in Trade Tokens</span>
        </div>
      </div>

      <TokenConverter
        isConnected={isConnected}
        usdtBalance={profile?.usdtBalance ?? null}
        tradeTokenBalance={profile?.tradeTokenBalance ?? null}
        variant="card"
        onConvert={onConvertTokens}
        onConnect={onConnect}
      />

      <div className="pm-card">
        <div className="pm-card-header">
          <h2 className="pm-card-title">Active Positions</h2>
          <span className="pm-badge pm-badge--neutral">
            {positions.length}
          </span>
        </div>

        {positions.length === 0 ? (
          <div className="pm-empty-state">
            No active positions yet. Buy shares or split Trade Tokens into pairs
            on any open market.
          </div>
        ) : (
          <div className="pm-table-wrap">
            <table className="pm-table">
              <thead>
                <tr>
                  <th className="pm-th">Market</th>
                  <th className="pm-th">Outcome</th>
                  <th className="pm-th pm-th--num">Shares</th>
                  <th className="pm-th">Market Status</th>
                  <th className="pm-th pm-th--num">
                    Claimable / Max (Trade Tokens)
                  </th>
                  <th className="pm-th pm-th--num">Actions</th>
                </tr>
              </thead>
              <tbody>
                {positions.map((pos) => {
                  const resolution = pos.market?.resolution ?? null;
                  const isResolved = resolution !== null;
                  const isWinning = isResolved && resolution === pos.type;
                  const maxValueCents = pos.qty * COLLATERAL_PER_SHARE_PAIR;
                  const isRedeeming = redeemingMarketId === pos.marketId;

                  return (
                    <tr key={pos.id}>
                      <td className="pm-td">
                        <button
                          type="button"
                          className="pm-btn pm-btn--ghost pm-btn--xs"
                          style={{
                            padding: 0,
                            height: "auto",
                            color: "var(--ink)",
                            fontWeight: 600,
                            textAlign: "left",
                            whiteSpace: "normal",
                          }}
                          onClick={() => onOpenMarket(pos.marketId)}
                        >
                          {pos.market?.title ?? pos.marketId}
                        </button>
                      </td>
                      <td className="pm-td">
                        <span
                          className={`pm-badge ${
                            pos.type === "Yes"
                              ? "pm-badge--yes"
                              : "pm-badge--no"
                          }`}
                        >
                          {pos.type}
                        </span>
                      </td>
                      <td className="pm-td pm-td--num">
                        {formatShares(pos.qty)}
                      </td>
                      <td className="pm-td">
                        {!isResolved ? (
                          <span className="pm-badge pm-badge--open">Open</span>
                        ) : (
                          <span
                            className={`pm-badge ${
                              resolution === "Yes"
                                ? "pm-badge--yes"
                                : "pm-badge--no"
                            }`}
                          >
                            Resolved · {resolution}
                          </span>
                        )}
                      </td>
                      <td className="pm-td pm-td--num">
                        {isResolved ? (
                          isWinning ? (
                            <span className="text-yes font-semibold">
                              {formatCents(maxValueCents)}
                            </span>
                          ) : (
                            <span className="text-muted">$0.00</span>
                          )
                        ) : (
                          <span>{formatCents(maxValueCents)} max</span>
                        )}
                      </td>
                      <td className="pm-td pm-td--actions">
                        {isWinning ? (
                          <button
                            type="button"
                            className="pm-btn pm-btn--yes pm-btn--xs"
                            disabled={isRedeeming}
                            onClick={() => handleRedeem(pos.marketId)}
                          >
                            {isRedeeming
                              ? "Redeeming…"
                              : `Redeem ${formatCents(maxValueCents)}`}
                          </button>
                        ) : !isResolved ? (
                          <button
                            type="button"
                            className="pm-btn pm-btn--secondary pm-btn--xs"
                            onClick={() => onOpenMarket(pos.marketId)}
                          >
                            Trade
                          </button>
                        ) : (
                          <span className="text-xs text-muted">Settled</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="pm-card">
        <div className="pm-card-header" style={{ flexWrap: "wrap" }}>
          <div className="pm-row">
            <h2 className="pm-card-title">Order History</h2>
            {historyLoading && (
              <span className="text-xs text-muted">Loading…</span>
            )}
          </div>

          <div className="pm-row" style={{ flexWrap: "wrap" }}>
            <select
              className="pm-select"
              style={{ width: 140, height: 32 }}
              aria-label="Filter by order type"
              value={orderTypeFilter}
              onChange={(e) => {
                setOffset(0);
                setOrderTypeFilter(e.target.value as "" | OrderType);
              }}
            >
              <option value="">All Types</option>
              {ORDER_TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>

            <select
              className="pm-select"
              style={{ width: 145, height: 32 }}
              aria-label="Filter by order status"
              value={statusFilter}
              onChange={(e) => {
                setOffset(0);
                setStatusFilter(e.target.value as "" | OrderStatus);
              }}
            >
              <option value="">All Statuses</option>
              {ORDER_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {status}
                </option>
              ))}
            </select>

            {(orderTypeFilter !== "" || statusFilter !== "") && (
              <button
                type="button"
                className="pm-btn pm-btn--ghost pm-btn--sm"
                onClick={() => {
                  setOffset(0);
                  setOrderTypeFilter("");
                  setStatusFilter("");
                }}
              >
                Reset
              </button>
            )}
          </div>
        </div>

        {historyError && (
          <div style={{ padding: "12px 16px" }}>
            <div className="pm-alert pm-alert--error">{historyError}</div>
          </div>
        )}

        {orders.length === 0 ? (
          <div className="pm-empty-state">
            {historyLoading
              ? "Loading order history…"
              : "No orders found matching these filters."}
          </div>
        ) : (
          <div className="pm-table-wrap">
            <table className="pm-table">
              <thead>
                <tr>
                  <th className="pm-th">Time</th>
                  <th className="pm-th">Market</th>
                  <th className="pm-th">Type</th>
                  <th className="pm-th">Side</th>
                  <th className="pm-th pm-th--num">Price (Tokens)</th>
                  <th className="pm-th pm-th--num">Filled / Qty</th>
                  <th className="pm-th">Status</th>
                  <th className="pm-th pm-th--num">Action</th>
                </tr>
              </thead>
              <tbody>
                {orders.map((order) => {
                  const canCancel =
                    order.status === "Open" || order.status === "Partial";
                  const isCancelling = cancellingOrderId === order.id;

                  return (
                    <tr key={order.id}>
                      <td className="pm-td text-xs text-secondary">
                        {formatDateTime(order.createdAt)}
                      </td>
                      <td className="pm-td">
                        <button
                          type="button"
                          className="pm-btn pm-btn--ghost pm-btn--xs"
                          style={{
                            padding: 0,
                            height: "auto",
                            color: "var(--ink)",
                            fontWeight: 500,
                            textAlign: "left",
                            whiteSpace: "normal",
                          }}
                          onClick={() => onOpenMarket(order.marketId)}
                        >
                          {order.market?.title ?? order.marketId}
                        </button>
                      </td>
                      <td className="pm-td font-medium">{order.orderType}</td>
                      <td className="pm-td">
                        {order.positionType ? (
                          <span
                            className={`pm-badge ${
                              order.positionType === "Yes"
                                ? "pm-badge--yes"
                                : "pm-badge--no"
                            }`}
                          >
                            {order.positionType}
                          </span>
                        ) : (
                          <span className="pm-badge pm-badge--neutral">
                            Yes + No
                          </span>
                        )}
                      </td>
                      <td className="pm-td pm-td--num">
                        {order.orderType === "Split" ||
                        order.orderType === "Merge"
                          ? formatCents(order.price)
                          : formatPriceCents(order.price)}
                      </td>
                      <td className="pm-td pm-td--num">
                        {formatShares(order.filledQty)} /{" "}
                        {formatShares(order.qty)}
                      </td>
                      <td className="pm-td">
                        <span className={getStatusBadgeClass(order.status)}>
                          {order.status}
                        </span>
                      </td>
                      <td className="pm-td pm-td--actions">
                        {canCancel ? (
                          <button
                            type="button"
                            className="pm-btn pm-btn--danger pm-btn--xs"
                            disabled={isCancelling}
                            onClick={() => handleCancel(order)}
                          >
                            {isCancelling ? "Cancelling…" : "Cancel"}
                          </button>
                        ) : (
                          <span className="text-xs text-muted">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {(offset > 0 || orders.length === HISTORY_PAGE_SIZE) && (
          <div className="pm-card-footer pm-row-between">
            <span className="text-xs text-muted tabular-nums">
              {orders.length === 0
                ? `No orders on page ${Math.floor(offset / HISTORY_PAGE_SIZE) + 1}`
                : `Showing ${offset + 1}–${offset + orders.length}`}
            </span>
            <div className="pm-row" style={{ gap: 8 }}>
              <button
                type="button"
                className="pm-btn pm-btn--secondary pm-btn--xs"
                disabled={offset === 0 || historyLoading}
                onClick={() =>
                  setOffset((prev) => Math.max(0, prev - HISTORY_PAGE_SIZE))
                }
              >
                Previous
              </button>
              <button
                type="button"
                className="pm-btn pm-btn--secondary pm-btn--xs"
                disabled={orders.length < HISTORY_PAGE_SIZE || historyLoading}
                onClick={() => setOffset((prev) => prev + HISTORY_PAGE_SIZE)}
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="pm-card">
        <div className="pm-card-header" style={{ flexWrap: "wrap" }}>
          <div className="pm-row">
            <h2 className="pm-card-title">Token Conversion History</h2>
            {conversionsLoading && (
              <span className="text-xs text-muted">Loading…</span>
            )}
          </div>

          <div className="pm-row" style={{ flexWrap: "wrap" }}>
            <select
              className="pm-select"
              style={{ width: 200, height: 32 }}
              aria-label="Filter by conversion direction"
              value={conversionDirectionFilter}
              onChange={(e) => {
                setConversionOffset(0);
                setConversionDirectionFilter(
                  e.target.value as "" | ConvertDirectionInput,
                );
              }}
            >
              <option value="">All Directions</option>
              <option value="usdt_to_token">USDT → Trade Tokens</option>
              <option value="token_to_usdt">Trade Tokens → USDT</option>
            </select>

            {conversionDirectionFilter !== "" && (
              <button
                type="button"
                className="pm-btn pm-btn--ghost pm-btn--sm"
                onClick={() => {
                  setConversionOffset(0);
                  setConversionDirectionFilter("");
                }}
              >
                Reset
              </button>
            )}
          </div>
        </div>

        {conversionsError && (
          <div style={{ padding: "12px 16px" }}>
            <div className="pm-alert pm-alert--error">{conversionsError}</div>
          </div>
        )}

        {conversions.length === 0 ? (
          <div className="pm-empty-state">
            {conversionsLoading
              ? "Loading token conversions…"
              : "No token conversions yet."}
          </div>
        ) : (
          <div className="pm-table-wrap">
            <table className="pm-table">
              <thead>
                <tr>
                  <th className="pm-th">Time</th>
                  <th className="pm-th">Direction</th>
                  <th className="pm-th pm-th--num">Amount (1:1)</th>
                  <th className="pm-th pm-th--num">Received</th>
                </tr>
              </thead>
              <tbody>
                {conversions.map((conv) => (
                  <tr key={conv.id}>
                    <td className="pm-td text-xs text-secondary">
                      {formatDateTime(conv.createdAt)}
                    </td>
                    <td className="pm-td">
                      <span className={getConversionBadgeClass(conv.direction)}>
                        {formatConversionDirection(conv.direction)}
                      </span>
                    </td>
                    <td className="pm-td pm-td--num font-medium">
                      {formatCents(conv.amount)}
                    </td>
                    <td className="pm-td pm-td--num">
                      <span className="text-yes font-semibold">
                        +{formatCents(conv.amount)}{" "}
                        {conv.direction === "UsdtToTradeToken"
                          ? "Trade Tokens"
                          : "USDT"}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {(conversionOffset > 0 ||
          conversions.length === CONVERSIONS_PAGE_SIZE) && (
          <div className="pm-card-footer pm-row-between">
            <span className="text-xs text-muted tabular-nums">
              {conversions.length === 0
                ? `No conversions on page ${Math.floor(conversionOffset / CONVERSIONS_PAGE_SIZE) + 1}`
                : `Showing ${conversionOffset + 1}–${conversionOffset + conversions.length}`}
            </span>
            <div className="pm-row" style={{ gap: 8 }}>
              <button
                type="button"
                className="pm-btn pm-btn--secondary pm-btn--xs"
                disabled={conversionOffset === 0 || conversionsLoading}
                onClick={() =>
                  setConversionOffset((prev) =>
                    Math.max(0, prev - CONVERSIONS_PAGE_SIZE),
                  )
                }
              >
                Previous
              </button>
              <button
                type="button"
                className="pm-btn pm-btn--secondary pm-btn--xs"
                disabled={
                  conversions.length < CONVERSIONS_PAGE_SIZE ||
                  conversionsLoading
                }
                onClick={() =>
                  setConversionOffset((prev) => prev + CONVERSIONS_PAGE_SIZE)
                }
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
