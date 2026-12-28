import { useState } from "react";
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
  ConvertDirectionInput,
  Market,
  MarketOrderbookResponse,
  OrderHistoryItem,
  Position,
  PositionType,
  SellOrderPayload,
  SplitMergePayload,
} from "../types/market";

export type TradeTab = "buy" | "sell" | "split" | "merge";

interface TradePanelProps {
  market: Market | null;
  orderbook: MarketOrderbookResponse | null;
  positions: Position[];
  openOrders: OrderHistoryItem[];
  tradeTokenBalance: number | null;
  usdtBalance: number | null;
  isConnected: boolean;
  tab: TradeTab;
  side: PositionType;
  priceInput: string;
  onTabChange: (tab: TradeTab) => void;
  onSideChange: (side: PositionType) => void;
  onPriceInputChange: (value: string) => void;
  onSubmitBuy: (payload: BuyOrderPayload) => Promise<boolean>;
  onSubmitSell: (payload: SellOrderPayload) => Promise<boolean>;
  onSubmitSplit: (payload: SplitMergePayload) => Promise<boolean>;
  onSubmitMerge: (payload: SplitMergePayload) => Promise<boolean>;
  onCancelOrder: (payload: CancelOrderPayload) => Promise<void>;
  onOpenConverter: (options?: {
    direction?: ConvertDirectionInput;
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

export function TradePanel({
  market,
  orderbook,
  positions,
  openOrders,
  tradeTokenBalance,
  usdtBalance,
  isConnected,
  tab,
  side,
  priceInput,
  onTabChange,
  onSideChange,
  onPriceInputChange,
  onSubmitBuy,
  onSubmitSell,
  onSubmitSplit,
  onSubmitMerge,
  onCancelOrder,
  onOpenConverter,
  onConnect,
}: TradePanelProps) {
  const [amountInput, setAmountInput] = useState("10");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cancellingOrderId, setCancellingOrderId] = useState<string | null>(
    null,
  );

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

  const yesShares =
    positions.find((p) => p.marketId === market.id && p.type === "Yes")?.qty ??
    0;
  const noShares =
    positions.find((p) => p.marketId === market.id && p.type === "No")?.qty ??
    0;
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
  const hasUsdtToConvert = usdtBalance !== null && usdtBalance > 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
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

    setSubmitting(true);
    try {
      let ok = false;
      if (tab === "buy") {
        ok = await onSubmitBuy({
          marketId: market.id,
          amount: parsedQty,
          price: parsedPrice,
          type: side,
        });
      } else if (tab === "sell") {
        ok = await onSubmitSell({
          marketId: market.id,
          amount: parsedQty,
          price: parsedPrice,
          type: side,
        });
      } else if (tab === "split") {
        ok = await onSubmitSplit({
          marketId: market.id,
          amount: parsedQty,
        });
      } else {
        ok = await onSubmitMerge({
          marketId: market.id,
          amount: parsedQty,
        });
      }
      if (ok) {
        setValidationError(null);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async (order: OrderHistoryItem) => {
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

  const marketOpenOrders = openOrders.filter(
    (order) =>
      order.marketId === market.id &&
      (order.status === "Open" || order.status === "Partial"),
  );

  return (
    <div className="pm-stack">
      <div className="pm-ticket">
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

          {isConnected && (
            <div className="pm-stack-sm" style={{ gap: 6 }}>
              <div className="pm-ticket-balances">
                <div className="pm-row-between text-xs tabular-nums">
                  <span className="text-secondary">Trade Tokens (Trading)</span>
                  <strong className="text-ink">
                    {formatCents(tradeTokenBalance)}
                  </strong>
                </div>
                <div className="pm-row-between text-xs tabular-nums">
                  <span className="text-muted">USDT Wallet</span>
                  <span className="pm-row" style={{ gap: 6 }}>
                    <span className="text-secondary font-medium">
                      {formatCents(usdtBalance)}
                    </span>
                    <button
                      type="button"
                      className="pm-btn pm-btn--ghost pm-btn--xs"
                      style={{ height: 22, padding: "0 6px" }}
                      onClick={() =>
                        onOpenConverter({
                          direction: hasUsdtToConvert
                            ? "usdt_to_token"
                            : "token_to_usdt",
                        })
                      }
                    >
                      Convert
                    </button>
                  </span>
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
                  setAmountInput(e.target.value);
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
                    setAmountInput(String(chip));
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
                    setAmountInput(String(selectedSideShares));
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
                    setAmountInput(String(mergeablePairs));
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
                    Max Cost (Trade Tokens)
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
                    {formatCents(maxPayoutCents)} Trade Tokens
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
                    Min Proceeds (Trade Tokens)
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
                    Trade Tokens Required ($1.00/pair)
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
                    Trade Tokens Returned ($1.00/pair)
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
                    Required {formatCents(requiredTradeTokens)} exceeds Trade
                    Token balance ({formatCents(tradeTokenBalance)}).
                    {hasUsdtToConvert
                      ? ` You have ${formatCents(usdtBalance)} USDT available to convert 1:1.`
                      : ""}
                  </span>
                  {hasUsdtToConvert && (
                    <div>
                      <button
                        type="button"
                        className="pm-btn pm-btn--secondary pm-btn--xs"
                        onClick={() =>
                          onOpenConverter({
                            direction: "usdt_to_token",
                            suggestedAmountCents: Math.min(
                              usdtBalance,
                              tokenShortfallCents,
                            ),
                          })
                        }
                      >
                        Convert USDT to Trade Tokens
                      </button>
                    </div>
                  )}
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
              disabled={isResolved || submitting}
              className={`pm-btn pm-btn--lg pm-btn--block ${
                tab === "buy" || tab === "sell"
                  ? side === "Yes"
                    ? "pm-btn--yes"
                    : "pm-btn--no"
                  : "pm-btn--primary"
              }`}
            >
              {submitting
                ? "Submitting…"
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
                    disabled={isCancelling}
                    onClick={() => handleCancel(order)}
                  >
                    {isCancelling ? "Cancelling…" : "Cancel"}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
