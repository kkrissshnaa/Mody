import { describe, expect, it } from "bun:test";
import { PositionType } from "db";
import {
  matchBuyOrder,
  matchSellOrder,
  parseOrderbook,
  removeOrderFromBooks,
  SelfTradeError,
  summarizeOrderbook,
} from "./orderbook";

describe("CLOB orderbook engine", () => {
  it("normalizes empty, null, or malformed orderbooks safely", () => {
    expect(parseOrderbook(null)).toEqual({ bids: [], asks: [] });
    expect(parseOrderbook({})).toEqual({ bids: [], asks: [] });
    expect(
      parseOrderbook({
        bids: [
          { id: "bad", userId: "u1", price: 0, qty: 1, originalQty: 1, createdAt: "2026-01-01T00:00:00Z" },
          { id: "b1", userId: "u1", price: 40, qty: 5, originalQty: 5, createdAt: "2026-01-01T00:00:02Z" },
          { id: "b2", userId: "u2", price: 50, qty: 3, originalQty: 3, createdAt: "2026-01-01T00:00:03Z" },
          { id: "b3", userId: "u3", price: 50, qty: 2, originalQty: 2, createdAt: "2026-01-01T00:00:01Z" },
        ],
        asks: [
          { id: "a1", userId: "u4", price: 70, qty: 4, originalQty: 4, createdAt: "2026-01-01T00:00:01Z" },
          { id: "a2", userId: "u5", price: 60, qty: 2, originalQty: 2, createdAt: "2026-01-01T00:00:02Z" },
          { id: "a3", userId: "u6", price: 60, qty: 1, originalQty: 1, createdAt: "2026-01-01T00:00:01Z" },
        ],
      }),
    ).toEqual({
      bids: [
        { id: "b3", userId: "u3", price: 50, qty: 2, originalQty: 2, createdAt: "2026-01-01T00:00:01Z" },
        { id: "b2", userId: "u2", price: 50, qty: 3, originalQty: 3, createdAt: "2026-01-01T00:00:03Z" },
        { id: "b1", userId: "u1", price: 40, qty: 5, originalQty: 5, createdAt: "2026-01-01T00:00:02Z" },
      ],
      asks: [
        { id: "a3", userId: "u6", price: 60, qty: 1, originalQty: 1, createdAt: "2026-01-01T00:00:01Z" },
        { id: "a2", userId: "u5", price: 60, qty: 2, originalQty: 2, createdAt: "2026-01-01T00:00:02Z" },
        { id: "a1", userId: "u4", price: 70, qty: 4, originalQty: 4, createdAt: "2026-01-01T00:00:01Z" },
      ],
    });
  });

  it("summarizes depth levels without exposing user IDs", () => {
    const summary = summarizeOrderbook({
      bids: [
        { id: "b1", userId: "secret-1", price: 55, qty: 3, originalQty: 3, createdAt: "2026-01-01T00:00:00Z" },
        { id: "b2", userId: "secret-2", price: 55, qty: 2, originalQty: 2, createdAt: "2026-01-01T00:00:01Z" },
      ],
      asks: [
        { id: "a1", userId: "secret-3", price: 62, qty: 4, originalQty: 4, createdAt: "2026-01-01T00:00:00Z" },
      ],
    });

    expect(summary).toEqual({
      bids: [{ price: 55, qty: 5, orderCount: 2 }],
      asks: [{ price: 62, qty: 4, orderCount: 1 }],
      bestBid: 55,
      bestAsk: 62,
    });
    expect(JSON.stringify(summary)).not.toContain("secret-");
  });

  it("matches buy orders with price-time priority, price improvement, and resting remainder", () => {
    const book = parseOrderbook({
      bids: [],
      asks: [
        { id: "ask-late", userId: "seller-2", price: 50, qty: 3, originalQty: 3, createdAt: "2026-01-01T00:00:02Z" },
        { id: "ask-early", userId: "seller-1", price: 50, qty: 2, originalQty: 2, createdAt: "2026-01-01T00:00:01Z" },
        { id: "ask-high", userId: "seller-3", price: 60, qty: 4, originalQty: 4, createdAt: "2026-01-01T00:00:00Z" },
        { id: "ask-uncrossed", userId: "seller-4", price: 75, qty: 5, originalQty: 5, createdAt: "2026-01-01T00:00:00Z" },
      ],
    });

    const res = matchBuyOrder(book, {
      id: "buy-1",
      userId: "buyer-1",
      price: 65,
      qty: 12,
      originalQty: 12,
      createdAt: "2026-01-01T00:01:00Z",
    });

    expect(res.fills).toEqual([
      { makerOrderId: "ask-early", makerUserId: "seller-1", qty: 2, price: 50, makerRemainingQty: 0 },
      { makerOrderId: "ask-late", makerUserId: "seller-2", qty: 3, price: 50, makerRemainingQty: 0 },
      { makerOrderId: "ask-high", makerUserId: "seller-3", qty: 4, price: 60, makerRemainingQty: 0 },
    ]);
    expect(res.filledQty).toBe(9);
    expect(res.remainingQty).toBe(3);
    expect(res.actualCost).toBe(2 * 50 + 3 * 50 + 4 * 60); // 490
    expect(res.refund).toBe(9 * 65 - 490); // 95
    expect(res.nextBook.asks).toEqual([
      { id: "ask-uncrossed", userId: "seller-4", price: 75, qty: 5, originalQty: 5, createdAt: "2026-01-01T00:00:00Z" },
    ]);
    expect(res.nextBook.bids).toEqual([
      { id: "buy-1", userId: "buyer-1", price: 65, qty: 3, originalQty: 12, createdAt: "2026-01-01T00:01:00Z" },
    ]);
  });

  it("matches sell orders with price-time priority and rests remaining shares", () => {
    const book = parseOrderbook({
      bids: [
        { id: "bid-low", userId: "buyer-1", price: 55, qty: 5, originalQty: 5, createdAt: "2026-01-01T00:00:00Z" },
        { id: "bid-high-1", userId: "buyer-2", price: 70, qty: 2, originalQty: 2, createdAt: "2026-01-01T00:00:01Z" },
        { id: "bid-high-2", userId: "buyer-3", price: 70, qty: 4, originalQty: 4, createdAt: "2026-01-01T00:00:02Z" },
      ],
      asks: [],
    });

    const res = matchSellOrder(book, {
      id: "sell-1",
      userId: "seller-1",
      price: 60,
      qty: 8,
      originalQty: 8,
      createdAt: "2026-01-01T00:01:00Z",
    });

    expect(res.fills).toEqual([
      { makerOrderId: "bid-high-1", makerUserId: "buyer-2", qty: 2, price: 70, makerRemainingQty: 0 },
      { makerOrderId: "bid-high-2", makerUserId: "buyer-3", qty: 4, price: 70, makerRemainingQty: 0 },
    ]);
    expect(res.filledQty).toBe(6);
    expect(res.remainingQty).toBe(2);
    expect(res.proceeds).toBe(420);
    expect(res.nextBook.bids).toEqual([
      { id: "bid-low", userId: "buyer-1", price: 55, qty: 5, originalQty: 5, createdAt: "2026-01-01T00:00:00Z" },
    ]);
    expect(res.nextBook.asks).toEqual([
      { id: "sell-1", userId: "seller-1", price: 60, qty: 2, originalQty: 8, createdAt: "2026-01-01T00:01:00Z" },
    ]);
  });

  it("throws SelfTradeError when an incoming order crosses the same user's resting order", () => {
    const book = parseOrderbook({
      bids: [
        { id: "b1", userId: "user-1", price: 65, qty: 2, originalQty: 2, createdAt: "2026-01-01T00:00:00Z" },
      ],
      asks: [
        { id: "a1", userId: "user-1", price: 70, qty: 2, originalQty: 2, createdAt: "2026-01-01T00:00:00Z" },
      ],
    });

    expect(() =>
      matchBuyOrder(book, {
        id: "b2",
        userId: "user-1",
        price: 70,
        qty: 1,
        originalQty: 1,
        createdAt: "2026-01-01T00:00:01Z",
      }),
    ).toThrow(SelfTradeError);

    expect(() =>
      matchSellOrder(book, {
        id: "s2",
        userId: "user-1",
        price: 65,
        qty: 1,
        originalQty: 1,
        createdAt: "2026-01-01T00:00:01Z",
      }),
    ).toThrow(SelfTradeError);
  });

  it("locates and removes orders cleanly across Yes/No books", () => {
    const yesBook = parseOrderbook({
      bids: [{ id: "yb1", userId: "u1", price: 40, qty: 2, originalQty: 2, createdAt: "2026-01-01T00:00:00Z" }],
      asks: [],
    });
    const noBook = parseOrderbook({
      bids: [],
      asks: [{ id: "na1", userId: "u2", price: 55, qty: 3, originalQty: 3, createdAt: "2026-01-01T00:00:00Z" }],
    });

    const removed = removeOrderFromBooks(yesBook, noBook, "na1");
    expect(removed).not.toBeNull();
    expect(removed?.positionType).toBe(PositionType.No);
    expect(removed?.side).toBe("ask");
    expect(removed?.entry.qty).toBe(3);
    expect(removed?.nextNoBook.asks).toEqual([]);
    expect(removed?.nextYesBook.bids).toHaveLength(1);
    expect(removeOrderFromBooks(yesBook, noBook, "missing")).toBeNull();
  });
});
