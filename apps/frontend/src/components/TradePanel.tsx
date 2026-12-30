import { memo, useMemo, useState } from "react";
import {
  COLLATERAL_PER_SHARE_PAIR,
  calcMaxPayout,
  calcOrderCost,
  formatCents,
  formatDateTime,
  formatPriceCents,
  formatShares,
} from "../lib/format";
import type {
  BuyOrderPayload,
  CancelOrderPayload,
  Market,
  MarketOrderbookResponse,
  OrderHistoryItem,
  Position,
  PositionType,
  SellOrderPayload,
  SplitMergePayload,
} from "../types/market";
import type { WalletTransferTab } from "./WalletTransfer";

export type TradeTab = "buy" | "sell" | "split" | "merge";

interface TradePanelProps {
  market: Market | null;
  orderbook: MarketOrderbookResponse | null;
  positions: Position[];
  openOrders: OrderHistoryItem[];
  tradeTokenBalance: number | null;
  withdrawableBalance: number | null;
  bonusBalance: number | null;
  isConnected: boolean;
  isOrderbookLocked?: boolean;
  orderbookLockReason?: string | null;
  tab: TradeTab;
  side: PositionType;
  amountInput: string;
  priceInput: string;
  onTabChange: (tab: TradeTab) => void;
  onSideChange: (side: PositionType) => void;
  onAmountInputChange: (value: string) => void;
  onPriceInputChange: (value: string) => void;
  onSubmitBuy: (payload: BuyOrderPayload) => Promise<boolean>;
  onSubmitSell: (payload: SellOrderPayload) => Promise<boolean>;
  onSubmitSplit: (payload: SplitMergePayload) => Promise<boolean>;
  onSubmitMerge: (payload: SplitMergePayload) => Promise<boolean>;
  onCancelOrder: (payload: CancelOrderPayload) => Promise<void>;
  onOpenUserWallet: (options?: {
    tab?: WalletTransferTab;
    suggestedAmountCents?: number | null;
  }) => void;
  onConnect: () => void;
}

const QTY_CHIPS = [1, 5, 10, 25, 50, 100];
const PRICE_CHIPS = [10, 25, 50, 75, 90];

const TRADE_TABS: ReadonlyArray<{ id: TradeTab; label: string }> = [
  { id: "buy", label: "Buy" },
  { id: "sell", label: "Sell" },
  { id: "split", label: "Split" },
  { id: "merge", label: "Merge" },
];

export const TradePanel = memo(function TradePanel({
  market,
  orderbook,
  positions,
  openOrders,
  tradeTokenBalance,
  withdrawableBalance,
  bonusBalance,
  isConnected,
  isOrderbookLocked = false,
  orderbookLockReason = null,
  tab,
  side,
  amountInput,
  priceInput,
  onTabChange,
  onSideChange,
  onAmountInputChange,
  onPriceInputChange,
  onSubmitBuy,
  onSubmitSell,
  onSubmitSplit,
  onSubmitMerge,
  onCancelOrder,
  onOpenUserWallet,
  onConnect,
}: TradePanelProps) {
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submittingMarketId, setSubmittingMarketId] = useState<string | null>(
    null,
  );
  const [cancellingOrderId, setCancellingOrderId] = useState<string | null>(
    null,
  );

  const marketId = market?.id ?? "";

  const { yesShares, noShares } = useMemo(() => {
    if (!marketId) {
      return { yesShares: 0, noShares: 0 };
    }
    let yes = 0;
    let no = 0;
    for (const pos of positions) {
      if (pos.marketId !== marketId) continue;
      if (pos.type === "Yes") yes = pos.qty;
      else if (pos.type === "No") no = pos.qty;
    }
    return { yesShares: yes, noShares: no };
  }, [marketId, positions]);

  const marketOpenOrders = useMemo(() => {
    if (!marketId) {
      return [];
    }
    return openOrders.filter(
      (order) =>
        order.marketId === marketId &&
        (order.status === "Open" || order.status === "Partial"),
    );
  }, [marketId, openOrders]);

  if (!market) {
    return (
      <div className="pm-card">
        <div className="pm-empty-state">
          Select a market to trade Yes/No shares or split/merge pairs.
        </div>
      </div>
    );
  }

  const activeOrderbook =
    orderbook && orderbook.marketId === market.id ? orderbook : null;
  const yesBook = activeOrderbook ? activeOrderbook.yes : market.yesOrderbook;
  const noBook = activeOrderbook ? activeOrderbook.no : market.noOrderbook;
  const resolution = activeOrderbook
    ? activeOrderbook.resolution
    : market.resolution;
  const isResolved = resolution !== null;

  const isSubmittingCurrentMarket = submittingMarketId === market.id;
  const isLocked = isOrderbookLocked || isSubmittingCurrentMarket;

  const selectedSideShares = side === "Yes" ? yesShares : noShares;
  const mergeablePairs = Math.min(yesShares, noShares);

  const parsedQty = Number(amountInput);
  const isValidQty = Number.isInteger(parsedQty) && parsedQty > 0;
  const safeQty = isValidQty ? parsedQty : 0;

  const parsedPrice = Number(priceInput);
  const isValidPrice =
    Number.isInteger(parsedPrice) && parsedPrice >= 1 && parsedPrice <= 99;
  const safePrice = isValidPrice ? parsedPrice : 0;

  const activeSideBook = side === "Yes" ? yesBook : noBook;
  const orderCostCents = calcOrderCost(safeQty, safePrice);
  const maxPayoutCents = calcMaxPayout(safeQty);
  const splitMergeCents = safeQty * COLLATERAL_PER_SHARE_PAIR;

  const insufficientBalanceForBuy =
    tab === "buy" &&
    tradeTokenBalance !== null &&
    isValidQty &&
    isValidPrice &&
    orderCostCents > tradeTokenBalance;
  const insufficientBalanceForSplit =
    tab === "split" &&
    tradeTokenBalance !== null &&
    isValidQty &&
    splitMergeCents > tradeTokenBalance;
  const insufficientSharesForSell =
    tab === "sell" && isValidQty && safeQty > selectedSideShares;
  const insufficientSharesForMerge =
    tab === "merge" && isValidQty && safeQty > mergeablePairs;

  const requiredTradeTokens =
    tab === "buy" ? orderCostCents : splitMergeCents;
  const tokenShortfallCents =
    tradeTokenBalance !== null
      ? Math.max(1, requiredTradeTokens - tradeTokenBalance)
      : requiredTradeTokens;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLocked) {
      return;
    }
    setValidationError(null);

    if (!isConnected) {
      setValidationError("Please connect your wallet first.");
      return;
    }
    if (isResolved) {
      setValidationError("This market is already resolved.");
      return;
    }
    if (!isValidQty) {
      setValidationError("Quantity must be a positive whole number.");
      return;
    }
    if ((tab === "buy" || tab === "sell") && !isValidPrice) {
      setValidationError("Limit price must be a whole number from 1¢ to 99¢.");
      return;
    }

    const targetMarketId = market.id;
    setSubmittingMarketId(targetMarketId);
    try {
      let ok = false;
      if (tab === "buy") {
        ok = await onSubmitBuy({
          marketId: targetMarketId,
          amount: parsedQty,
          price: parsedPrice,
          type: side,
        });
      } else if (tab === "sell") {
        ok = await onSubmitSell({
          marketId: targetMarketId,
          amount: parsedQty,
          price: parsedPrice,
          type: side,
        });
      } else if (tab === "split") {
        ok = await onSubmitSplit({
          marketId: targetMarketId,
          amount: parsedQty,
        });
      } else {
        ok = await onSubmitMerge({
          marketId: targetMarketId,
          amount: parsedQty,
        });
      }
      if (ok) {
        setValidationError(null);
      }
    } finally {
      setSubmittingMarketId((prev) => (prev === targetMarketId ? null : prev));
    }
  };

  const handleCancel = async (order: OrderHistoryItem) => {
    if (isLocked || cancellingOrderId !== null) {
      return;
    }
    setCancellingOrderId(order.id);
    try {
      await onCancelOrder({
        marketId: order.marketId,
        orderId: order.id,
      });
    } finally {
      setCancellingOrderId(null);
    }
  };

  return (
    <div className="pm-stack">
      <div className={`pm-ticket${isLocked ? " pm-ticket--locked" : ""}`}>
        <div className="pm-tabs" role="tablist" aria-label="Order action">
          {TRADE_TABS.map((item) => {
            const isActive = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={`pm-tab${isActive ? " pm-tab--active" : ""}`}
                onClick={() => {
                  setValidationError(null);
                  onTabChange(item.id);
                }}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        <form className="pm-ticket-body" onSubmit={handleSubmit}>
          {isResolved && (
            <div className="pm-alert pm-alert--warning">
              <span>
                Market resolved ({resolution}). New orders, splits, and merges are
                disabled.
              </span>
            </div>
          )}

          {isLocked && (
            <div
              className="pm-alert pm-alert--lock text-xs"
              role="status"
              aria-live="polite"
            >
              <span>
                <strong>Orderbook Locked:</strong>{" "}
                {orderbookLockReason ??
                  "Locking orderbook & executing trade atomically…"}
              </span>
            </div>
          )}

          {isConnected && (
            <div className="pm-stack-sm" style={{ gap: 6 }}>
              <div className="pm-ticket-balances">
                <div className="pm-row-between text-xs tabular-nums">
                  <span className="text-secondary">
                    Trading Tokens (Available)
                  </span>
                  <strong className="text-ink">
                    {formatCents(tradeTokenBalance)}
                  </strong>
                </div>
                <div className="pm-row-between text-xs text-muted tabular-nums">
                  <span>
                    Transferable {formatCents(withdrawableBalance)} · Bonus{" "}
                    {formatCents(bonusBalance)}
                  </span>
                  {(tab === "buy" || tab === "split") && (
                    <button
                      type="button"
                      className="pm-btn pm-btn--ghost pm-btn--xs"
                      style={{ height: 22, padding: "0 6px" }}
                      onClick={() => onOpenUserWallet({ tab: "add" })}
                    >
                      Add USDT
                    </button>
                  )}
                </div>
              </div>

              <div className="pm-row-between text-xs text-secondary tabular-nums">
                <span>Your Position</span>
                <span>
                  <strong className="text-yes">
                    {formatShares(yesShares)} Yes
                  </strong>{" "}
                  ·{" "}
                  <strong className="text-no">
                    {formatShares(noShares)} No
                  </strong>
                </span>
              </div>
            </div>
          )}

          {(tab === "buy" || tab === "sell") && (
            <div className="pm-field">
              <span className="pm-label">Outcome Side</span>
              <div className="pm-side-toggle">
                <button
                  type="button"
                  className={`pm-side-btn${
                    side === "Yes" ? " pm-side-btn--yes" : ""
                  }`}
                  onClick={() => {
                    setValidationError(null);
                    onSideChange("Yes");
                  }}
                >
                  <span>Yes</span>
                  <span className="text-xs">
                    {tab === "buy"
                      ? formatPriceCents(yesBook.bestAsk)
                      : formatPriceCents(yesBook.bestBid)}
                  </span>
                </button>
                <button
                  type="button"
                  className={`pm-side-btn${
                    side === "No" ? " pm-side-btn--no" : ""
                  }`}
                  onClick={() => {
                    setValidationError(null);
                    onSideChange("No");
                  }}
                >
                  <span>No</span>
                  <span className="text-xs">
                    {tab === "buy"
                      ? formatPriceCents(noBook.bestAsk)
                      : formatPriceCents(noBook.bestBid)}
                  </span>
                </button>
              </div>
            </div>
          )}

          <div className="pm-field">
            <div className="pm-label-row">
              <label className="pm-label" htmlFor="trade-qty-input">
                {tab === "split" || tab === "merge"
                  ? "Pair Quantity (Yes + No)"
                  : "Share Quantity"}
              </label>
              {isConnected && tab === "sell" && (
                <span className="text-xs text-muted tabular-nums">
                  Available: {formatShares(selectedSideShares)} {side}
                </span>
              )}
              {isConnected && tab === "merge" && (
                <span className="text-xs text-muted tabular-nums">
                  Max Pairs: {formatShares(mergeablePairs)}
                </span>
              )}
            </div>

            <div className="pm-input-wrap">
              <input
                id="trade-qty-input"
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                className="pm-input pm-input--num"
                placeholder="10"
                value={amountInput}
                onChange={(e) => {
                  setValidationError(null);
                  onAmountInputChange(e.target.value);
                }}
              />
              <span className="pm-input-suffix">shares</span>
            </div>

            <div className="pm-quick-chips">
              {QTY_CHIPS.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  className="pm-chip"
                  onClick={() => {
                    setValidationError(null);
                    onAmountInputChange(String(chip));
                  }}
                >
                  {chip}
                </button>
              ))}
              {isConnected && tab === "sell" && selectedSideShares > 0 && (
                <button
                  type="button"
                  className="pm-chip"
                  onClick={() => {
                    setValidationError(null);
                    onAmountInputChange(String(selectedSideShares));
                  }}
                >
                  Max ({formatShares(selectedSideShares)})
                </button>
              )}
              {isConnected && tab === "merge" && mergeablePairs > 0 && (
                <button
                  type="button"
                  className="pm-chip"
                  onClick={() => {
                    setValidationError(null);
                    onAmountInputChange(String(mergeablePairs));
                  }}
                >
                  Max ({formatShares(mergeablePairs)})
                </button>
              )}
            </div>
          </div>

          {(tab === "buy" || tab === "sell") && (
            <div className="pm-field">
              <div className="pm-label-row">
                <label className="pm-label" htmlFor="trade-price-input">
                  Limit Price (1¢ – 99¢)
                </label>
                <span className="text-xs text-muted tabular-nums">
                  {side} Bid {formatPriceCents(activeSideBook.bestBid)} / Ask{" "}
                  {formatPriceCents(activeSideBook.bestAsk)}
                </span>
              </div>

              <div className="pm-input-wrap">
                <input
                  id="trade-price-input"
                  type="number"
                  min={1}
                  max={99}
                  step={1}
                  inputMode="numeric"
                  className="pm-input pm-input--num"
                  placeholder="50"
                  value={priceInput}
                  onChange={(e) => {
                    setValidationError(null);
                    onPriceInputChange(e.target.value);
                  }}
                />
                <span className="pm-input-suffix">¢</span>
              </div>

              <div className="pm-quick-chips">
                {PRICE_CHIPS.map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    className="pm-chip"
                    onClick={() => {
                      setValidationError(null);
                      onPriceInputChange(String(chip));
                    }}
                  >
                    {chip}¢
                  </button>
                ))}
                {activeSideBook.bestBid !== null && (
                  <button
                    type="button"
                    className="pm-chip"
                    onClick={() => {
                      setValidationError(null);
                      onPriceInputChange(String(activeSideBook.bestBid));
                    }}
                  >
                    Bid {formatPriceCents(activeSideBook.bestBid)}
                  </button>
                )}
                {activeSideBook.bestAsk !== null && (
                  <button
                    type="button"
                    className="pm-chip"
                    onClick={() => {
                      setValidationError(null);
                      onPriceInputChange(String(activeSideBook.bestAsk));
                    }}
                  >
                    Ask {formatPriceCents(activeSideBook.bestAsk)}
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="pm-summary">
            {tab === "buy" && (
              <>
                <div className="pm-summary-row">
                  <span className="pm-summary-label">
                    Max Cost (Trading Tokens)
                  </span>
                  <span className="pm-summary-value">
                    {formatCents(orderCostCents)}
                  </span>
                </div>
                <div className="pm-summary-row">
                  <span className="pm-summary-label">
                    Max Payout (if {side} wins)
                  </span>
                  <span className="pm-summary-value text-yes">
                    {formatCents(maxPayoutCents)} Trading Tokens
                  </span>
                </div>
                <div className="pm-summary-row">
                  <span className="pm-summary-label">Potential Profit</span>
                  <span className="pm-summary-value">
                    {formatCents(Math.max(0, maxPayoutCents - orderCostCents))}
                  </span>
                </div>
              </>
            )}

            {tab === "sell" && (
              <>
                <div className="pm-summary-row">
                  <span className="pm-summary-label">
                    Min Proceeds (Trading Tokens)
                  </span>
                  <span className="pm-summary-value">
                    {formatCents(orderCostCents)}
                  </span>
                </div>
                <div className="pm-summary-row">
                  <span className="pm-summary-label">
                    Shares Locked / Sold
                  </span>
                  <span className="pm-summary-value">
                    {formatShares(safeQty)} {side}
                  </span>
                </div>
              </>
            )}

            {tab === "split" && (
              <>
                <div className="pm-summary-row">
                  <span className="pm-summary-label">
                    Trading Tokens Required ($1.00/pair)
                  </span>
                  <span className="pm-summary-value">
                    {formatCents(splitMergeCents)}
                  </span>
                </div>
                <div className="pm-summary-row">
                  <span className="pm-summary-label">Shares Minted</span>
                  <span className="pm-summary-value">
                    {formatShares(safeQty)} Yes + {formatShares(safeQty)} No
                  </span>
                </div>
              </>
            )}

            {tab === "merge" && (
              <>
                <div className="pm-summary-row">
                  <span className="pm-summary-label">Pairs Burned</span>
                  <span className="pm-summary-value">
                    {formatShares(safeQty)} Yes + {formatShares(safeQty)} No
                  </span>
                </div>
                <div className="pm-summary-row">
                  <span className="pm-summary-label">
                    Trading Tokens Returned ($1.00/pair)
                  </span>
                  <span className="pm-summary-value text-yes">
                    {formatCents(splitMergeCents)}
                  </span>
                </div>
              </>
            )}
          </div>

          {(insufficientBalanceForBuy ||
            insufficientBalanceForSplit ||
            insufficientSharesForSell ||
            insufficientSharesForMerge) && (
            <div className="pm-alert pm-alert--warning text-xs pm-alert--stack">
              {insufficientBalanceForBuy || insufficientBalanceForSplit ? (
                <>
                  <span>
                    Required {formatCents(requiredTradeTokens)} exceeds your
                    Trading Token balance ({formatCents(tradeTokenBalance)}).
                    Add USDT (1:1) from your Solana wallet to cover this order.
                  </span>
                  <div>
                    <button
                      type="button"
                      className="pm-btn pm-btn--secondary pm-btn--xs"
                      onClick={() =>
                        onOpenUserWallet({
                          tab: "add",
                          suggestedAmountCents: tokenShortfallCents,
                        })
                      }
                    >
                      Add USDT
                    </button>
                  </div>
                </>
              ) : (
                <span>
                  {insufficientSharesForSell
                    ? `You only have ${formatShares(selectedSideShares)} ${side} shares available to sell.`
                    : `You only have ${formatShares(mergeablePairs)} complete Yes+No share pairs to merge.`}
                </span>
              )}
            </div>
          )}

          {validationError && (
            <div className="pm-alert pm-alert--error text-xs">
              <span>{validationError}</span>
            </div>
          )}

          {!isConnected ? (
            <button
              type="button"
              className="pm-btn pm-btn--primary pm-btn--lg pm-btn--block"
              onClick={onConnect}
            >
              Connect Wallet to Trade
            </button>
          ) : (
            <button
              type="submit"
              disabled={isResolved || isLocked}
              className={`pm-btn pm-btn--lg pm-btn--block ${
                tab === "buy" || tab === "sell"
                  ? side === "Yes"
                    ? "pm-btn--yes"
                    : "pm-btn--no"
                  : "pm-btn--primary"
              }`}
            >
              {isLocked
                ? "Orderbook Locked…"
                : tab === "buy"
                  ? `Buy ${side} @ ${isValidPrice ? formatPriceCents(parsedPrice) : "—"}`
                  : tab === "sell"
                    ? `Sell ${side} @ ${isValidPrice ? formatPriceCents(parsedPrice) : "—"}`
                    : tab === "split"
                      ? `Split ${formatCents(splitMergeCents)} into Pairs`
                      : `Merge ${formatShares(safeQty)} Pairs for ${formatCents(splitMergeCents)}`}
            </button>
          )}
        </form>
      </div>

      <div className="pm-card">
        <div className="pm-card-header">
          <h3 className="pm-card-title">Open Orders (This Market)</h3>
          <span className="pm-badge pm-badge--neutral">
            {marketOpenOrders.length}
          </span>
        </div>

        {!isConnected ? (
          <div className="pm-empty-state">
            Connect your wallet to manage open limit orders on this market.
          </div>
        ) : marketOpenOrders.length === 0 ? (
          <div className="pm-empty-state">
            No open or partial orders on this market.
          </div>
        ) : (
          <div className="pm-card-body pm-stack-sm" style={{ padding: 14 }}>
            {marketOpenOrders.map((order) => {
              const remainingQty = Math.max(0, order.qty - order.filledQty);
              const isCancelling = cancellingOrderId === order.id;

              return (
                <div
                  key={order.id}
                  style={{
                    padding: "10px 12px",
                    borderRadius: "var(--radius-md)",
                    border: "1px solid var(--border)",
                    backgroundColor: "var(--bg-hover)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                  }}
                >
                  <div className="pm-stack-sm" style={{ gap: 4 }}>
                    <div className="pm-row" style={{ gap: 6 }}>
                      <span className="font-semibold text-sm">
                        {order.orderType}
                      </span>
                      {order.positionType && (
                        <span
                          className={`pm-badge ${
                            order.positionType === "Yes"
                              ? "pm-badge--yes"
                              : "pm-badge--no"
                          }`}
                        >
                          {order.positionType}
                        </span>
                      )}
                      <span
                        className={`pm-badge ${
                          order.status === "Partial"
                            ? "pm-badge--partial"
                            : "pm-badge--open"
                        }`}
                      >
                        {order.status}
                      </span>
                    </div>
                    <div className="text-xs text-secondary tabular-nums">
                      Price {formatPriceCents(order.price)} · Remaining{" "}
                      {formatShares(remainingQty)} / {formatShares(order.qty)} ·{" "}
                      {formatDateTime(order.createdAt)}
                    </div>
                  </div>

                  <button
                    type="button"
                    className="pm-btn pm-btn--danger pm-btn--xs"
                    disabled={isCancelling || isLocked}
                    onClick={() => handleCancel(order)}
                  >
                    {isCancelling
                      ? "Cancelling…"
                      : isLocked
                        ? "Locked"
                        : "Cancel"}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
});
