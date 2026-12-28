import { useMemo, useState } from "react";
import {
  calcImpliedProb,
  formatDateTime,
  formatPercent,
  formatPriceCents,
  formatShares,
} from "../lib/format";
import type { Market, MarketStatusFilter } from "../types/market";

interface MarketListProps {
  markets: Market[];
  selectedMarketId: string;
  loading: boolean;
  refreshing: boolean;
  onSelectMarket: (marketId: string) => void;
  onRefresh: () => void;
}

type StatusTab = "all" | MarketStatusFilter;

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
  const [searchQuery, setSearchQuery] = useState("");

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
      filteredMarkets: filtered,
    };
  }, [markets, searchQuery, statusFilter]);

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
        <div className="pm-cards-grid">
          {filteredMarkets.map((market) => {
            const isSelected = market.id === selectedMarketId;
            const yesProb = getMarketYesProbability(market);
            const yesBarPct = yesProb ?? 50;
            const noBarPct = 100 - yesBarPct;

            return (
              <button
                key={market.id}
                type="button"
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
                  <span>Minted: {formatShares(market.totalQty)} pairs</span>
                  <span>{formatDateTime(market.createdAt)}</span>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
