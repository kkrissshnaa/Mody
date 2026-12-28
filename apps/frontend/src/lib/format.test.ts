/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  calcImpliedProb,
  calcMaxPayout,
  calcOrderCost,
  formatAddress,
  formatCents,
  formatCentsInput,
  formatDateTime,
  formatPercent,
  formatPriceCents,
  formatShares,
  formatTokens,
  getMarketActivityScore,
  parseUsdToCents,
  sortMarkets,
} from "./format";
import type { Market } from "../types/market";

describe("formatCents", () => {
  it("formats positive, zero, and negative cent values into USD", () => {
    assert.equal(formatCents(1250), "$12.50");
    assert.equal(formatCents(0), "$0.00");
    assert.equal(formatCents(-0), "$0.00");
    assert.equal(formatCents(5), "$0.05");
    assert.equal(formatCents(100000), "$1,000.00");
    assert.equal(formatCents(-250), "-$2.50");
  });

  it("handles missing or non-finite values safely", () => {
    assert.equal(formatCents(null), "—");
    assert.equal(formatCents(undefined), "—");
    assert.equal(formatCents(Number.NaN), "—");
    assert.equal(formatCents(Number.POSITIVE_INFINITY), "—");
  });
});

describe("formatTokens", () => {
  it("formats cent balances as 2-decimal Trading Token amounts", () => {
    assert.equal(formatTokens(10000), "100.00");
    assert.equal(formatTokens(1250), "12.50");
    assert.equal(formatTokens(0), "0.00");
    assert.equal(formatTokens(-0), "0.00");
    assert.equal(formatTokens(100000), "1,000.00");
    assert.equal(formatTokens(null), "—");
    assert.equal(formatTokens(Number.NaN), "—");
  });
});

describe("formatPriceCents", () => {
  it("formats share prices in cents", () => {
    assert.equal(formatPriceCents(65), "65¢");
    assert.equal(formatPriceCents(1), "1¢");
    assert.equal(formatPriceCents(99), "99¢");
    assert.equal(formatPriceCents(64.6), "65¢");
    assert.equal(formatPriceCents(null), "—");
    assert.equal(formatPriceCents(Number.NaN), "—");
  });
});

describe("formatAddress", () => {
  it("truncates long addresses and preserves short ones", () => {
    assert.equal(
      formatAddress("So1aBcDeFgHiJkLmNoPqRsTuVwXyZ1111"),
      "So1a...1111",
    );
    assert.equal(
      formatAddress("  So1aBcDeFgHiJkLmNoPqRsTuVwXyZ1111  ", 6, 4),
      "So1aBc...1111",
    );
    assert.equal(formatAddress("So1a...1111"), "So1a...1111");
    assert.equal(formatAddress("short"), "short");
    assert.equal(formatAddress(""), "—");
    assert.equal(formatAddress("   "), "—");
    assert.equal(formatAddress(null), "—");
  });
});

describe("formatShares and formatPercent", () => {
  it("formats shares with grouping and percentages cleanly", () => {
    assert.equal(formatShares(1250), "1,250");
    assert.equal(formatShares(0), "0");
    assert.equal(formatShares(null), "—");

    assert.equal(formatPercent(65), "65%");
    assert.equal(formatPercent(47.5, 1), "47.5%");
    assert.equal(formatPercent(120), "100%");
    assert.equal(formatPercent(-5), "0%");
    assert.equal(formatPercent(null), "—");
  });

  it("formats valid timestamps and guards invalid ones", () => {
    assert.equal(formatDateTime(null), "—");
    assert.equal(formatDateTime("not-a-date"), "—");
    assert.notEqual(formatDateTime("2026-12-27T16:00:00.000Z"), "—");
  });
});

describe("order and probability calculations", () => {
  it("calculates order cost in cents", () => {
    assert.equal(calcOrderCost(10, 65), 650);
    assert.equal(calcOrderCost(1, 99), 99);
    assert.equal(calcOrderCost(0, 65), 0);
    assert.equal(calcOrderCost(-5, 65), 0);
    assert.equal(calcOrderCost(5, 0), 0);
    assert.equal(calcOrderCost(Number.NaN, 50), 0);
  });

  it("calculates maximum payout in cents ($1 per winning share)", () => {
    assert.equal(calcMaxPayout(10), 1000);
    assert.equal(calcMaxPayout(1), 100);
    assert.equal(calcMaxPayout(0), 0);
    assert.equal(calcMaxPayout(-3), 0);
    assert.equal(calcMaxPayout(Number.POSITIVE_INFINITY), 0);
  });

  it("calculates implied probability from single price or bid/ask spread", () => {
    assert.equal(calcImpliedProb(65), 65);
    assert.equal(calcImpliedProb(40, 60), 50);
    assert.equal(calcImpliedProb(45, 50), 47.5);
    assert.equal(calcImpliedProb(42, null), 42);
    assert.equal(calcImpliedProb(null, 58), 58);
    assert.equal(calcImpliedProb(null, null), null);
    assert.equal(calcImpliedProb(null), null);
    assert.equal(calcImpliedProb(150), null);
    assert.equal(calcImpliedProb(-1, 60), 60);
  });
});

describe("USD cents parsing and input formatting", () => {
  it("parses valid USD strings to exact integer cents without float drift", () => {
    assert.equal(parseUsdToCents("10"), 1000);
    assert.equal(parseUsdToCents("10.5"), 1050);
    assert.equal(parseUsdToCents("19.99"), 1999);
    assert.equal(parseUsdToCents(".25"), 25);
    assert.equal(parseUsdToCents(" 0.01 "), 1);
    assert.equal(parseUsdToCents("0"), 0);
    assert.equal(parseUsdToCents("21474836.47"), 2147483647);
  });

  it("rejects invalid, negative, >2 decimal, and overflowing USD strings", () => {
    assert.equal(parseUsdToCents(""), null);
    assert.equal(parseUsdToCents("   "), null);
    assert.equal(parseUsdToCents("-5"), null);
    assert.equal(parseUsdToCents("1.234"), null);
    assert.equal(parseUsdToCents("10."), null);
    assert.equal(parseUsdToCents("1e5"), null);
    assert.equal(parseUsdToCents("abc"), null);
    assert.equal(parseUsdToCents("21474836.48"), null);
  });

  it("formats cents back into plain decimal input strings", () => {
    assert.equal(formatCentsInput(1250), "12.50");
    assert.equal(formatCentsInput(5), "0.05");
    assert.equal(formatCentsInput(0), "0.00");
    assert.equal(formatCentsInput(-10), "");
    assert.equal(formatCentsInput(null), "");
  });
});

function makeTestMarket(overrides: Partial<Market> = {}): Market {
  return {
    id: "mkt-default",
    title: "Test Market",
    description: "Description",
    resolutionDescription: "Resolution criteria",
    yesOrderbook: {
      bids: [],
      asks: [],
      bestBid: null,
      bestAsk: null,
    },
    noOrderbook: {
      bids: [],
      asks: [],
      bestBid: null,
      bestAsk: null,
    },
    totalQty: 0,
    resolution: null,
    creatorId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("getMarketActivityScore and sortMarkets", () => {
  it("computes market activity score from orders, book depth, minted pairs, and two-sided quotes", () => {
    const empty = makeTestMarket();
    assert.equal(getMarketActivityScore(empty), 0);

    const active = makeTestMarket({
      orderCount: 4, // 4 * 10 = 40
      totalQty: 10, // 10 * 2 = 20
      yesOrderbook: {
        bids: [{ price: 48, qty: 15, orderCount: 2 }],
        asks: [{ price: 54, qty: 5, orderCount: 1 }],
        bestBid: 48,
        bestAsk: 54,
      }, // two-sided yes quote => +3
      noOrderbook: {
        bids: [{ price: 46, qty: 8, orderCount: 1 }],
        asks: [],
        bestBid: 46,
        bestAsk: null,
      },
    });
    // activeOrderbookOrders = 2 + 1 + 1 = 4 => 4 * 5 = 20
    // restingDepthQty = 15 + 5 + 8 = 28
    // total = 40 + 20 + 20 + 28 + 3 = 111
    assert.equal(getMarketActivityScore(active), 111);

    const oneSided = makeTestMarket({
      orderCount: 1, // 10
      totalQty: 5, // 10
      noOrderbook: {
        bids: [],
        asks: [{ price: 60, qty: 12, orderCount: 2 }],
        bestBid: null,
        bestAsk: 60,
      },
    });
    // 1*10 + 2*5 + 5*2 + 12 + 0 = 42
    assert.equal(getMarketActivityScore(oneSided), 42);
  });

  it("sorts open markets ahead of resolved markets by hotness and tie-breaks deterministically", () => {
    const resolvedHighActivity = makeTestMarket({
      id: "resolved-hot",
      resolution: "Yes",
      orderCount: 50,
      totalQty: 500,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    });
    const openLow = makeTestMarket({
      id: "open-low",
      orderCount: 1,
      totalQty: 2,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });
    const openHigh = makeTestMarket({
      id: "open-high",
      orderCount: 6,
      totalQty: 20,
      yesOrderbook: {
        bids: [{ price: 45, qty: 10, orderCount: 1 }],
        asks: [{ price: 55, qty: 10, orderCount: 1 }],
        bestBid: 45,
        bestAsk: 55,
      },
      createdAt: "2026-12-02T00:00:00.000Z",
      updatedAt: "2026-12-05T00:00:00.000Z",
    });
    const openTieOlderUpdate = makeTestMarket({
      id: "open-tie-a",
      orderCount: 2,
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    });
    const openTieNewerUpdate = makeTestMarket({
      id: "open-tie-z",
      orderCount: 2,
      createdAt: "2026-12-11T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
    });
    const openTieSameTimesB = makeTestMarket({
      id: "open-tie-same-b",
      orderCount: 2,
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    });

    const input = [
      resolvedHighActivity,
      openLow,
      openTieSameTimesB,
      openTieOlderUpdate,
      openTieNewerUpdate,
      openHigh,
    ];
    const snapshot = [...input];

    const sorted = sortMarkets(input, "hot");
    assert.deepEqual(input, snapshot);
    assert.deepEqual(
      sorted.map((m) => m.id),
      [
        "open-high",
        "open-tie-z",
        "open-tie-a",
        "open-tie-same-b",
        "open-low",
        "resolved-hot",
      ],
    );
  });

  it("sorts strictly by createdAt descending in newest mode with deterministic tie-breakers", () => {
    const oldest = makeTestMarket({
      id: "m-oldest",
      orderCount: 99,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    });
    const newestResolved = makeTestMarket({
      id: "m-newest-resolved",
      resolution: "No",
      orderCount: 0,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    });
    const midNewerUpdate = makeTestMarket({
      id: "m-mid-z",
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
    });
    const midSameDatesA = makeTestMarket({
      id: "m-mid-a",
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    });
    const midSameDatesB = makeTestMarket({
      id: "m-mid-b",
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    });

    const input = [
      oldest,
      midSameDatesB,
      midSameDatesA,
      newestResolved,
      midNewerUpdate,
    ];
    const sorted = sortMarkets(input, "newest");

    assert.deepEqual(
      sorted.map((m) => m.id),
      ["m-newest-resolved", "m-mid-z", "m-mid-a", "m-mid-b", "m-oldest"],
    );
  });
});
