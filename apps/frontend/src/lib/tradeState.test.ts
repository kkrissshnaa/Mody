/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyOrderbookToMarkets,
  applyRestoredSharesToPositions,
  isMarketHydrationFresh,
  MARKET_ORDERBOOK_FRESH_MS,
  marketToOrderbookResponse,
  removeCancelledOrder,
  removePositionFromList,
  resolveSelectedMarketId,
  upsertMarketInList,
  upsertOpenMarketOrder,
  upsertPositionInList,
} from "./tradeState";
import type {
  Market,
  MarketOrderbookResponse,
  OrderHistoryItem,
  Position,
} from "../types/market";

function makeMarket(overrides: Partial<Market> = {}): Market {
  return {
    id: "mkt-1",
    title: "Will BTC hit $150k?",
    description: "Binary market",
    resolutionDescription: "Resolves Yes on spot index >= $150k",
    yesOrderbook: {
      bids: [{ price: 45, qty: 10, orderCount: 1 }],
      asks: [{ price: 55, qty: 12, orderCount: 1 }],
      bestBid: 45,
      bestAsk: 55,
    },
    noOrderbook: {
      bids: [{ price: 44, qty: 8, orderCount: 1 }],
      asks: [{ price: 56, qty: 9, orderCount: 1 }],
      bestBid: 44,
      bestAsk: 56,
    },
    totalQty: 25,
    orderCount: 4,
    resolution: null,
    creatorId: null,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

function makeOrder(overrides: Partial<OrderHistoryItem> = {}): OrderHistoryItem {
  return {
    id: "ord-1",
    orderType: "Buy",
    positionType: "Yes",
    status: "Open",
    qty: 10,
    filledQty: 0,
    price: 50,
    userId: "user-1",
    marketId: "mkt-1",
    createdAt: "2026-12-30T10:00:00.000Z",
    updatedAt: "2026-12-30T10:00:00.000Z",
    ...overrides,
  };
}

describe("tradeState orderbook & market helpers", () => {
  it("converts Market into MarketOrderbookResponse and checks hydration freshness", () => {
    const mkt = makeMarket();
    const book = marketToOrderbookResponse(mkt);

    assert.equal(book.marketId, "mkt-1");
    assert.equal(book.resolution, null);
    assert.equal(book.totalQty, 25);
    assert.deepEqual(book.yes, mkt.yesOrderbook);
    assert.deepEqual(book.no, mkt.noOrderbook);

    const now = 1_700_000_000_000;
    assert.equal(isMarketHydrationFresh(undefined, now), false);
    assert.equal(isMarketHydrationFresh(now - 500, now), true);
    assert.equal(
      isMarketHydrationFresh(now - MARKET_ORDERBOOK_FRESH_MS, now),
      false,
    );
    assert.equal(isMarketHydrationFresh(now + 100, now), false);
  });

  it("resolves selected market preserving valid selection or preferring first open market", () => {
    const resolved = makeMarket({ id: "mkt-resolved", resolution: "Yes" });
    const open = makeMarket({ id: "mkt-open", resolution: null });

    assert.equal(resolveSelectedMarketId("", [resolved, open]), "mkt-open");
    assert.equal(resolveSelectedMarketId("mkt-resolved", [resolved, open]), "mkt-resolved");
    assert.equal(resolveSelectedMarketId("missing", [resolved]), "mkt-resolved");
    assert.equal(resolveSelectedMarketId("missing", []), "");
  });

  it("applies additive orderbook snapshot into matching market without touching sibling markets", () => {
    const m1 = makeMarket({ id: "mkt-1", orderCount: 4 });
    const m2 = makeMarket({ id: "mkt-2", orderCount: 7 });

    const nextBook: MarketOrderbookResponse = {
      marketId: "mkt-1",
      resolution: null,
      totalQty: 25,
      yes: {
        bids: [{ price: 50, qty: 20, orderCount: 2 }],
        asks: [],
        bestBid: 50,
        bestAsk: null,
      },
      no: m1.noOrderbook,
    };

    const updated = applyOrderbookToMarkets([m1, m2], nextBook, {
      incrementOrderCount: true,
      updatedAt: "2026-12-30T12:00:00.000Z",
    });

    assert.equal(updated[0]?.yesOrderbook.bestBid, 50);
    assert.equal(updated[0]?.orderCount, 5);
    assert.equal(updated[0]?.updatedAt, "2026-12-30T12:00:00.000Z");
    assert.strictEqual(updated[1], m2);
  });

  it("upserts split/merge market payload while preserving existing orderCount when backend returns 0", () => {
    const existing = makeMarket({ id: "mkt-1", totalQty: 25, orderCount: 6 });
    const fromSplit = makeMarket({
      id: "mkt-1",
      totalQty: 35,
      orderCount: 0,
    });

    const updated = upsertMarketInList([existing], fromSplit, {
      incrementOrderCount: true,
    });

    assert.equal(updated[0]?.totalQty, 35);
    assert.equal(updated[0]?.orderCount, 7);
  });
});

describe("tradeState positions & open orders helpers", () => {
  it("upserts positions with market metadata and prunes zero-qty positions", () => {
    const mkt = makeMarket({ id: "mkt-1" });
    const initial: Position[] = [];

    const inserted = upsertPositionInList(
      initial,
      {
        id: "pos-1",
        userId: "user-1",
        marketId: "mkt-1",
        type: "Yes",
        qty: 10,
      },
      [mkt],
    );

    assert.equal(inserted.length, 1);
    assert.equal(inserted[0]?.qty, 10);
    assert.strictEqual(inserted[0]?.market, mkt);

    // Updating to qty = 0 removes the active position
    const zeroed = upsertPositionInList(
      inserted,
      {
        id: "pos-1",
        userId: "user-1",
        marketId: "mkt-1",
        type: "Yes",
        qty: 0,
      },
      [mkt],
    );
    assert.equal(zeroed.length, 0);
  });

  it("restores shares on ask cancellation and removes winning position on redeem", () => {
    const mkt = makeMarket({ id: "mkt-1", resolution: "Yes" });

    const restored = applyRestoredSharesToPositions([], {
      userId: "user-1",
      marketId: "mkt-1",
      positionType: "Yes",
      restoredShares: 5,
      market: mkt,
    });
    assert.equal(restored.length, 1);
    assert.equal(restored[0]?.qty, 5);
    assert.strictEqual(restored[0]?.market, mkt);

    const incremented = applyRestoredSharesToPositions(restored, {
      userId: "user-1",
      marketId: "mkt-1",
      positionType: "Yes",
      restoredShares: 3,
      market: mkt,
    });
    assert.equal(incremented[0]?.qty, 8);

    const afterRedeem = removePositionFromList(incremented, "mkt-1", "Yes");
    assert.equal(afterRedeem.length, 0);
  });

  it("upserts resting open/partial orders and removes filled/cancelled orders", () => {
    const openOrder = makeOrder({ id: "ord-1", status: "Open" });
    const partialOrder = makeOrder({ id: "ord-2", status: "Partial", filledQty: 4 });
    const filledOrder = makeOrder({ id: "ord-3", status: "Filled", filledQty: 10 });
    const otherMarketOrder = makeOrder({ id: "ord-other", marketId: "mkt-2" });

    let list = upsertOpenMarketOrder([], openOrder, "mkt-1");
    list = upsertOpenMarketOrder(list, partialOrder, "mkt-1");
    list = upsertOpenMarketOrder(list, filledOrder, "mkt-1");
    list = upsertOpenMarketOrder(list, otherMarketOrder, "mkt-1");

    assert.deepEqual(
      list.map((o) => o.id),
      ["ord-2", "ord-1"],
    );

    const afterCancel = removeCancelledOrder(list, "ord-1");
    assert.deepEqual(
      afterCancel.map((o) => o.id),
      ["ord-2"],
    );
  });
});
