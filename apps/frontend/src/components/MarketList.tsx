import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  calcImpliedProb,
  formatDateTime,
  formatPercent,
  formatPriceCents,
  formatShares,
  sortMarkets,
} from "../lib/format";
import type {
  Market,
  MarketSortOption,
  MarketStatusFilter,
} from "../types/market";
import { DropdownSelect, type DropdownSelectOption } from "./DropdownSelect";

interface MarketListProps {
  markets: Market[];
  selectedMarketId: string;
  loading: boolean;
  refreshing: boolean;
  onSelectMarket: (marketId: string) => void;
  onRefresh: () => void;
}

type StatusTab = "all" | MarketStatusFilter;

const MARKET_SORT_OPTIONS: ReadonlyArray<
  DropdownSelectOption<MarketSortOption>
> = [
  { value: "hot", label: "Hot (Most Relevant)" },
  { value: "newest", label: "Newer" },
];

const RAIL_SCROLL_STEP_PX = 340;

function getMarketYesProbability(market: Market): number | null {
  if (market.resolution === "Yes") {
    return 100;
  }
  if (market.resolution === "No") {
    return 0;
  }

  const yesMid = calcImpliedProb(
    market.yesOrderbook.bestBid,
    market.yesOrderbook.bestAsk,
  );
  if (yesMid !== null) {
    return yesMid;
  }

  const noMid = calcImpliedProb(
    market.noOrderbook.bestBid,
    market.noOrderbook.bestAsk,
  );
  if (noMid !== null) {
    return 100 - noMid;
  }

  return null;
}

export function MarketList({
  markets,
  selectedMarketId,
  loading,
  refreshing,
  onSelectMarket,
  onRefresh,
}: MarketListProps) {
  const [statusFilter, setStatusFilter] = useState<StatusTab>("all");
  const [sortBy, setSortBy] = useState<MarketSortOption>("hot");
  const [searchQuery, setSearchQuery] = useState("");
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const railRef = useRef<HTMLDivElement | null>(null);

  const { openCount, resolvedCount, filteredMarkets } = useMemo(() => {
    let open = 0;
    let resolved = 0;
    for (const market of markets) {
      if (market.resolution === null) {
        open += 1;
      } else {
        resolved += 1;
      }
    }

    const query = searchQuery.trim().toLowerCase();
    const filtered = markets.filter((market) => {
      if (statusFilter === "open" && market.resolution !== null) {
        return false;
      }
      if (statusFilter === "resolved" && market.resolution === null) {
        return false;
      }
      if (!query) {
        return true;
      }
      return (
        market.title.toLowerCase().includes(query) ||
        market.description.toLowerCase().includes(query) ||
        market.resolutionDescription.toLowerCase().includes(query)
      );
    });

    return {
      openCount: open,
      resolvedCount: resolved,
      filteredMarkets: sortMarkets(filtered, sortBy),
    };
  }, [markets, searchQuery, sortBy, statusFilter]);

  const updateRailScrollState = useCallback(() => {
    const rail = railRef.current;
    if (!rail) {
      setCanScrollLeft(false);
      setCanScrollRight(false);
      return;
    }

    const maxScrollLeft = rail.scrollWidth - rail.clientWidth;
    const nextLeft = rail.scrollLeft > 2;
    const nextRight = maxScrollLeft > 2 && rail.scrollLeft < maxScrollLeft - 2;

    setCanScrollLeft((prev) => (prev === nextLeft ? prev : nextLeft));
    setCanScrollRight((prev) => (prev === nextRight ? prev : nextRight));
  }, []);

  useEffect(() => {
    const rafId = window.requestAnimationFrame(() => {
      updateRailScrollState();
    });

    const rail = railRef.current;
    let observer: ResizeObserver | null = null;
    if (rail && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        updateRailScrollState();
      });
      observer.observe(rail);
    }

    window.addEventListener("resize", updateRailScrollState);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", updateRailScrollState);
    };
  }, [filteredMarkets, loading, updateRailScrollState]);

  useEffect(() => {
    if (!selectedMarketId) {
      return;
    }
    const rail = railRef.current;
    if (!rail) {
      return;
    }

    const escapedId =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(selectedMarketId)
        : selectedMarketId.replace(/["\\]/g, "\\$&");
    const selectedCard = rail.querySelector<HTMLElement>(
      `[data-market-id="${escapedId}"]`,
    );

    selectedCard?.scrollIntoView?.({
      behavior: "smooth",
      inline: "nearest",
      block: "nearest",
    });
  }, [selectedMarketId]);

  const handleScrollRail = (direction: -1 | 1) => {
    railRef.current?.scrollBy({
      left: direction * RAIL_SCROLL_STEP_PX,
      behavior: "smooth",
    });
  };

  return (
    <section className="pm-stack" aria-label="Prediction Markets">
      <div className="pm-section-header">
        <div>
          <h1 style={{ fontSize: 20 }}>Markets</h1>
          <p className="text-sm text-secondary">
            Select a binary market to inspect its Yes/No orderbook and trade.
          </p>
        </div>

        <div className="pm-row" style={{ flexWrap: "wrap" }}>
          <div className="pm-nav" role="group" aria-label="Filter markets">
            <button
              type="button"
              className={`pm-nav-tab${statusFilter === "all" ? " pm-nav-tab--active" : ""}`}
              onClick={() => setStatusFilter("all")}
            >
              All ({markets.length})
            </button>
            <button
              type="button"
              className={`pm-nav-tab${statusFilter === "open" ? " pm-nav-tab--active" : ""}`}
              onClick={() => setStatusFilter("open")}
            >
              Open ({openCount})
            </button>
            <button
              type="button"
              className={`pm-nav-tab${statusFilter === "resolved" ? " pm-nav-tab--active" : ""}`}
              onClick={() => setStatusFilter("resolved")}
            >
              Resolved ({resolvedCount})
            </button>
          </div>

          <DropdownSelect<MarketSortOption>
            options={MARKET_SORT_OPTIONS}
            value={sortBy}
            onChange={setSortBy}
            size="sm"
            ariaLabel="Sort markets"
            style={{ width: "auto", minWidth: 168, flexShrink: 0 }}
          />

          <div
            className="pm-row"
            style={{ gap: 6, flexWrap: "wrap", maxWidth: "100%" }}
          >
            <input
              type="search"
              className="pm-input"
              style={{ flex: "1 1 180px", minWidth: 0, maxWidth: "100%" }}
              placeholder="Search title or description…"
              aria-label="Search markets"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="pm-btn pm-btn--ghost pm-btn--sm"
                onClick={() => setSearchQuery("")}
              >
                Clear
              </button>
            )}
            <button
              type="button"
              className="pm-btn pm-btn--secondary pm-btn--sm"
              onClick={onRefresh}
              disabled={refreshing}
            >
              {refreshing ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        </div>
      </div>

      {loading && markets.length === 0 ? (
        <div className="pm-card">
          <div className="pm-empty-state">Loading markets…</div>
        </div>
      ) : filteredMarkets.length === 0 ? (
        <div className="pm-card">
          <div className="pm-empty-state">
            {markets.length === 0
              ? "No markets available yet. Check back soon or refresh to see newly listed markets."
              : "No markets match your current filter or search query."}
          </div>
        </div>
      ) : (
        <div className="pm-cards-rail-wrap">
          <div className="pm-rail-scroll-controls">
            <span className="text-xs text-muted tabular-nums">
              {filteredMarkets.length === markets.length
                ? `${filteredMarkets.length} ${filteredMarkets.length === 1 ? "market" : "markets"}`
                : `${filteredMarkets.length} of ${markets.length} markets`}
              {" · "}
              {sortBy === "hot" ? "Hot (Most Relevant)" : "Newer"}
            </span>

            <div className="pm-row" style={{ gap: 6 }}>
              <button
                type="button"
                className="pm-rail-nav-btn"
                aria-label="Scroll markets left"
                title="Scroll markets left"
                disabled={!canScrollLeft}
                onClick={() => handleScrollRail(-1)}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="m15 18-6-6 6-6" />
                </svg>
              </button>
              <button
                type="button"
                className="pm-rail-nav-btn"
                aria-label="Scroll markets right"
                title="Scroll markets right"
                disabled={!canScrollRight}
                onClick={() => handleScrollRail(1)}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="m9 18 6-6-6-6" />
                </svg>
              </button>
            </div>
          </div>

          <div
            ref={railRef}
            className="pm-cards-rail"
            onScroll={updateRailScrollState}
          >
            {filteredMarkets.map((market) => {
              const isSelected = market.id === selectedMarketId;
              const yesProb = getMarketYesProbability(market);
              const yesBarPct = yesProb ?? 50;
              const noBarPct = 100 - yesBarPct;
              const orderCount = market.orderCount ?? 0;

              return (
                <button
                  key={market.id}
                  type="button"
                  data-market-id={market.id}
                  className={`pm-market-card${isSelected ? " pm-market-card--active" : ""}`}
                  aria-pressed={isSelected}
                  onClick={() => onSelectMarket(market.id)}
                >
                  <div
                    className="pm-row-between"
                    style={{ alignItems: "flex-start", width: "100%" }}
                  >
                    <span className="pm-market-title">{market.title}</span>
                    {market.resolution === null ? (
                      <span className="pm-badge pm-badge--open">Open</span>
                    ) : (
                      <span
                        className={`pm-badge ${
                          market.resolution === "Yes"
                            ? "pm-badge--yes"
                            : "pm-badge--no"
                        }`}
                      >
                        Resolved · {market.resolution}
                      </span>
                    )}
                  </div>

                  <p className="pm-market-desc">{market.description}</p>

                  <div className="pm-prob-group" style={{ width: "100%" }}>
                    <div className="pm-prob-labels">
                      <span className="text-yes">
                        Yes {yesProb !== null ? formatPercent(yesProb) : "—"}
                      </span>
                      <span className="text-no">
                        No{" "}
                        {yesProb !== null ? formatPercent(100 - yesProb) : "—"}
                      </span>
                    </div>
                    <div className="pm-prob-bar" aria-hidden="true">
                      <div
                        className="pm-prob-fill-yes"
                        style={{
                          width: `${yesBarPct}%`,
                          opacity: yesProb === null ? 0.35 : 1,
                        }}
                      />
                      <div
                        className="pm-prob-fill-no"
                        style={{
                          width: `${noBarPct}%`,
                          opacity: yesProb === null ? 0.35 : 1,
                        }}
                      />
                    </div>
                  </div>

                  <div className="pm-outcome-pills" style={{ width: "100%" }}>
                    <div
                      className="pm-outcome-pill pm-outcome-pill--yes"
                      title="Best Yes Bid / Ask"
                    >
                      <span>Yes B/A</span>
                      <span>
                        {formatPriceCents(market.yesOrderbook.bestBid)} /{" "}
                        {formatPriceCents(market.yesOrderbook.bestAsk)}
                      </span>
                    </div>
                    <div
                      className="pm-outcome-pill pm-outcome-pill--no"
                      title="Best No Bid / Ask"
                    >
                      <span>No B/A</span>
                      <span>
                        {formatPriceCents(market.noOrderbook.bestBid)} /{" "}
                        {formatPriceCents(market.noOrderbook.bestAsk)}
                      </span>
                    </div>
                  </div>

                  <div className="pm-market-meta" style={{ width: "100%" }}>
                    <span
                      title={`${formatShares(orderCount)} ${orderCount === 1 ? "order" : "orders"} · ${formatShares(market.totalQty)} minted pairs`}
                    >
                      {formatShares(orderCount)}{" "}
                      {orderCount === 1 ? "order" : "orders"} ·{" "}
                      {formatShares(market.totalQty)} pairs
                    </span>
                    <span style={{ flexShrink: 0 }}>
                      {formatDateTime(market.createdAt)}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
