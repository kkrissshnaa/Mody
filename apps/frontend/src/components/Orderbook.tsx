import { type CSSProperties, memo, useMemo } from "react";
import {
  COLLATERAL_PER_SHARE_PAIR,
  formatCents,
  formatDateTime,
  formatPriceCents,
  formatShares,
} from "../lib/format";
import type {
  BookSide,
  Market,
  MarketOrderbookResponse,
  OrderbookSummary,
  Position,
  PositionType,
} from "../types/market";

interface OrderbookProps {
  market: Market | null;
  orderbook: MarketOrderbookResponse | null;
  loading: boolean;
  positions: Position[];
  isConnected: boolean;
  redeeming: boolean;
  isOrderbookLocked?: boolean;
  orderbookLockReason?: string | null;
  onSelectPrice: (selection: {
    side: PositionType;
    price: number;
    bookSide: BookSide;
  }) => void;
  onRedeem: (marketId: string) => void;
  onRefresh: () => void;
}

interface OutcomeBookCardProps {
  side: PositionType;
  book: OrderbookSummary;
  isResolved: boolean;
  isLocked: boolean;
  onSelectPrice: (selection: {
    side: PositionType;
    price: number;
    bookSide: BookSide;
  }) => void;
}

const OutcomeBookCard = memo(function OutcomeBookCard({
  side,
  book,
  isResolved,
  isLocked,
  onSelectPrice,
}: OutcomeBookCardProps) {
  const { sortedBids, sortedAsks, maxQty, spread } = useMemo(() => {
    const bids = [...book.bids].sort((a, b) => b.price - a.price);
    const asks = [...book.asks].sort((a, b) => a.price - b.price);
    let highestQty = 1;
    for (const level of bids) {
      if (level.qty > highestQty) highestQty = level.qty;
    }
    for (const level of asks) {
      if (level.qty > highestQty) highestQty = level.qty;
    }
    const computedSpread =
      book.bestBid !== null && book.bestAsk !== null
        ? book.bestAsk - book.bestBid
        : null;
    return {
      sortedBids: bids,
      sortedAsks: asks,
      maxQty: highestQty,
      spread: computedSpread,
    };
  }, [book]);

  const rowsDisabled = isResolved || isLocked;

  return (
    <div
      className={`pm-card pm-orderbook${isLocked ? " pm-orderbook--locked" : ""}`}
    >
      <div className="pm-ob-header">
        <div className="pm-row">
          <span
            className={`pm-badge ${
              side === "Yes" ? "pm-badge--yes" : "pm-badge--no"
            }`}
          >
            {side}
          </span>
          <h3 className="pm-card-title">{side} Orderbook</h3>
          {isLocked && (
            <span className="pm-badge pm-badge--locked">Locked</span>
          )}
        </div>

        <div className="pm-row text-xs text-secondary tabular-nums">
          <span>
            Bid{" "}
            <strong className="text-ink">
              {formatPriceCents(book.bestBid)}
            </strong>
          </span>
          <span>·</span>
          <span>
            Ask{" "}
            <strong className="text-ink">
              {formatPriceCents(book.bestAsk)}
            </strong>
          </span>
          <span>·</span>
          <span>
            Spread{" "}
            <strong className="text-ink">
              {spread !== null ? `${spread}¢` : "—"}
            </strong>
          </span>
        </div>
      </div>

      <div className="pm-ob-spread">
        <span>
          {isResolved
            ? "Resting orders cancelled at market resolution"
            : isLocked
              ? "Orderbook locked during active mutation"
              : "Click any price level to populate trade price"}
        </span>
        <span>
          {sortedBids.length} bids · {sortedAsks.length} asks
        </span>
      </div>

      <div className="pm-ob-grid">
        <div className="pm-ob-side">
          <div className="pm-ob-columns">
            <span>Bid Price</span>
            <span>Shares</span>
            <span>Orders</span>
          </div>
          <div className="pm-ob-list">
            {sortedBids.length === 0 ? (
              <div className="pm-ob-empty">No resting bids</div>
            ) : (
              sortedBids.map((level) => {
                const depthPct = Math.max(
                  6,
                  Math.min(100, Math.round((level.qty / maxQty) * 100)),
                );
                return (
                  <button
                    key={`bid-${level.price}`}
                    type="button"
                    className="pm-ob-row pm-ob-row--bid"
                    disabled={rowsDisabled}
                    title={`Select ${side} bid at ${formatPriceCents(level.price)}`}
                    onClick={() =>
                      onSelectPrice({
                        side,
                        price: level.price,
                        bookSide: "bid",
                      })
                    }
                  >
                    <span
                      className="pm-ob-depth"
                      style={{ "--depth-pct": `${depthPct}%` } as CSSProperties}
                    />
                    <span className="pm-ob-price">
                      {formatPriceCents(level.price)}
                    </span>
                    <span className="pm-ob-qty">{formatShares(level.qty)}</span>
                    <span className="pm-ob-count">{level.orderCount}</span>
                  </button>
                );
              })
            )}
          </div>
        </div>

        <div className="pm-ob-side">
          <div className="pm-ob-columns">
            <span>Ask Price</span>
            <span>Shares</span>
            <span>Orders</span>
          </div>
          <div className="pm-ob-list">
            {sortedAsks.length === 0 ? (
              <div className="pm-ob-empty">No resting asks</div>
            ) : (
              sortedAsks.map((level) => {
                const depthPct = Math.max(
                  6,
                  Math.min(100, Math.round((level.qty / maxQty) * 100)),
                );
                return (
                  <button
                    key={`ask-${level.price}`}
                    type="button"
                    className="pm-ob-row pm-ob-row--ask"
                    disabled={rowsDisabled}
                    title={`Select ${side} ask at ${formatPriceCents(level.price)}`}
                    onClick={() =>
                      onSelectPrice({
                        side,
                        price: level.price,
                        bookSide: "ask",
                      })
                    }
                  >
                    <span
                      className="pm-ob-depth"
                      style={{ "--depth-pct": `${depthPct}%` } as CSSProperties}
                    />
                    <span className="pm-ob-price">
                      {formatPriceCents(level.price)}
                    </span>
                    <span className="pm-ob-qty">{formatShares(level.qty)}</span>
                    <span className="pm-ob-count">{level.orderCount}</span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
});

export const Orderbook = memo(function Orderbook({
  market,
  orderbook,
  loading,
  positions,
  isConnected,
  redeeming,
  isOrderbookLocked = false,
  orderbookLockReason = null,
  onSelectPrice,
  onRedeem,
  onRefresh,
}: OrderbookProps) {
  const marketId = market?.id ?? "";
  const hasMatchingOrderbook = Boolean(
    market && orderbook && orderbook.marketId === market.id,
  );
  const yesBook = hasMatchingOrderbook
    ? orderbook!.yes
    : (market?.yesOrderbook ?? null);
  const noBook = hasMatchingOrderbook
    ? orderbook!.no
    : (market?.noOrderbook ?? null);
  const resolution = hasMatchingOrderbook
    ? orderbook!.resolution
    : (market?.resolution ?? null);
  const totalQty = hasMatchingOrderbook
    ? orderbook!.totalQty
    : (market?.totalQty ?? 0);

  const isResolved = resolution !== null;

  const winningPosition = useMemo(() => {
    if (!isResolved || !marketId) {
      return undefined;
    }
    return positions.find(
      (pos) =>
        pos.marketId === marketId &&
        pos.type === resolution &&
        pos.qty > 0,
    );
  }, [isResolved, marketId, positions, resolution]);

  if (!market || !yesBook || !noBook) {
    return (
      <div className="pm-card">
        <div className="pm-empty-state">
          Select a market from the list above to view its live Yes/No orderbook.
        </div>
      </div>
    );
  }

  const winningQty = winningPosition?.qty ?? 0;
  const claimablePayout = winningQty * COLLATERAL_PER_SHARE_PAIR;

  return (
    <div className="pm-stack">
      <div className="pm-card">
        <div className="pm-card-header">
          <div className="pm-stack-sm" style={{ gap: 4 }}>
            <div className="pm-row" style={{ flexWrap: "wrap" }}>
              <h2 className="pm-card-title" style={{ fontSize: 17 }}>
                {market.title}
              </h2>
              {resolution === null ? (
                <span className="pm-badge pm-badge--open">Open</span>
              ) : (
                <span
                  className={`pm-badge ${
                    resolution === "Yes" ? "pm-badge--yes" : "pm-badge--no"
                  }`}
                >
                  Resolved · {resolution} Won
                </span>
              )}
              {isOrderbookLocked && (
                <span
                  className="pm-badge pm-badge--locked"
                  title={orderbookLockReason ?? "Orderbook locked during trade"}
                >
                  Orderbook Locked
                </span>
              )}
            </div>
            <div className="pm-row text-xs text-muted tabular-nums">
              <span>Minted Pairs: {formatShares(totalQty)}</span>
              <span>·</span>
              <span>Created {formatDateTime(market.createdAt)}</span>
            </div>
          </div>

          <button
            type="button"
            className="pm-btn pm-btn--secondary pm-btn--sm"
            onClick={onRefresh}
            disabled={loading || isOrderbookLocked}
          >
            {isOrderbookLocked
              ? "Locked…"
              : loading
                ? "Syncing…"
                : "Refresh Book"}
          </button>
        </div>

        <div className="pm-card-body pm-stack-sm">
          {isOrderbookLocked && (
            <div
              className="pm-alert pm-alert--lock text-xs"
              role="status"
              aria-live="polite"
            >
              <span>
                <strong>Orderbook Locked:</strong>{" "}
                {orderbookLockReason ??
                  "Locking orderbook & executing trade atomically so concurrent requests cannot disturb this market."}
              </span>
            </div>
          )}

          <p className="text-sm text-secondary">{market.description}</p>

          {market.resolutionDescription && (
            <div
              style={{
                padding: "10px 12px",
                borderRadius: "var(--radius-sm)",
                backgroundColor: "var(--bg-hover)",
                border: "1px solid var(--border)",
              }}
            >
              <div className="text-xs font-semibold text-muted">
                Resolution Criteria
              </div>
              <p className="text-sm text-ink" style={{ marginTop: 2 }}>
                {market.resolutionDescription}
              </p>
            </div>
          )}

          {isResolved && (
            <div
              className={`pm-alert ${
                resolution === "Yes" ? "pm-alert--success" : "pm-alert--info"
              }`}
              style={{ alignItems: "center", flexWrap: "wrap" }}
            >
              <div>
                <strong>Market Resolved: {resolution}</strong>
                <div className="text-xs" style={{ marginTop: 2 }}>
                  {!isConnected
                    ? "Connect your wallet to redeem any winning shares at $1.00 in Trading Tokens per share."
                    : winningQty > 0
                      ? `You hold ${formatShares(winningQty)} winning ${resolution} shares redeemable for ${formatCents(claimablePayout)} in Trading Tokens.`
                      : `You do not hold any unredeemed ${resolution} shares in this market.`}
                </div>
              </div>

              <button
                type="button"
                className="pm-btn pm-btn--yes pm-btn--sm"
                disabled={
                  !isConnected ||
                  winningQty <= 0 ||
                  redeeming ||
                  isOrderbookLocked
                }
                onClick={() => onRedeem(market.id)}
              >
                {redeeming
                  ? "Redeeming…"
                  : isOrderbookLocked
                    ? "Locked…"
                    : winningQty > 0
                      ? `Redeem Winning Shares (${formatCents(claimablePayout)})`
                      : "Redeem Winning Shares"}
              </button>
            </div>
          )}
        </div>
      </div>

      <OutcomeBookCard
        side="Yes"
        book={yesBook}
        isResolved={isResolved}
        isLocked={isOrderbookLocked}
        onSelectPrice={onSelectPrice}
      />

      <OutcomeBookCard
        side="No"
        book={noBook}
        isResolved={isResolved}
        isLocked={isOrderbookLocked}
        onSelectPrice={onSelectPrice}
      />
    </div>
  );
});
