import { PositionType } from "db";

export const COLLATERAL_PER_SHARE_PAIR = 100;
export const MIN_SHARE_PRICE = 1;
export const MAX_SHARE_PRICE = 99;

export interface OrderBookEntry {
  id: string;
  userId: string;
  price: number;
  qty: number;
  originalQty: number;
  createdAt: string;
  bonusEscrowed?: number;
  bonusCost?: number;
}

export interface SideOrderbook {
  bids: OrderBookEntry[];
  asks: OrderBookEntry[];
}

export interface OrderbookLevelSummary {
  price: number;
  qty: number;
  orderCount: number;
}

export interface OrderbookSummary {
  bids: OrderbookLevelSummary[];
  asks: OrderbookLevelSummary[];
  bestBid: number | null;
  bestAsk: number | null;
}

export interface MatchFill {
  makerOrderId: string;
  makerUserId: string;
  qty: number;
  price: number;
  makerRemainingQty: number;
  makerBonusUsed?: number;
}

/** Computes a ceiling-rounded proportional slice of a bonus basis without integer overflow. */
export function proportionalBonusSlice(
  totalBonus: number,
  sliceQty: number,
  totalQty: number,
): number {
  if (totalBonus <= 0 || sliceQty <= 0 || totalQty <= 0) {
    return 0;
  }
  if (sliceQty >= totalQty) {
    return totalBonus;
  }
  const numerator =
    BigInt(totalBonus) * BigInt(sliceQty) + BigInt(totalQty) - 1n;
  const sliced = Number(numerator / BigInt(totalQty));
  return Math.min(totalBonus, sliced);
}

/** Allocates bonus tokens spent on a buy across filled shares, resting bid escrow, and price-improvement refund. */
export function allocateBuyBonus(params: {
  bonusUsed: number;
  actualCost: number;
  remainingQty: number;
  price: number;
}): {
  filledBonusCost: number;
  restingBonusEscrowed: number;
  bonusRefund: number;
} {
  const remainingEscrow = params.remainingQty * params.price;
  const actualCommitted = params.actualCost + remainingEscrow;
  const bonusCommitted = Math.min(params.bonusUsed, actualCommitted);
  const bonusRefund = params.bonusUsed - bonusCommitted;
  const filledBonusCost = Math.min(bonusCommitted, params.actualCost);
  const restingBonusEscrowed = bonusCommitted - filledBonusCost;
  return { filledBonusCost, restingBonusEscrowed, bonusRefund };
}

export class SelfTradeError extends Error {
  constructor() {
    super("Cannot match against your own open order");
    this.name = "SelfTradeError";
  }
}

function compareTimeAsc(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sortBids(bids: OrderBookEntry[]): OrderBookEntry[] {
  return [...bids].sort((a, b) => {
    if (b.price !== a.price) return b.price - a.price;
    return compareTimeAsc(a.createdAt, b.createdAt);
  });
}

function sortAsks(asks: OrderBookEntry[]): OrderBookEntry[] {
  return [...asks].sort((a, b) => {
    if (a.price !== b.price) return a.price - b.price;
    return compareTimeAsc(a.createdAt, b.createdAt);
  });
}

function isValidEntry(raw: unknown): raw is OrderBookEntry {
  if (!raw || typeof raw !== "object") return false;
  const candidate = raw as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    typeof candidate.userId === "string" &&
    candidate.userId.length > 0 &&
    typeof candidate.price === "number" &&
    Number.isInteger(candidate.price) &&
    candidate.price >= MIN_SHARE_PRICE &&
    candidate.price <= MAX_SHARE_PRICE &&
    typeof candidate.qty === "number" &&
    Number.isInteger(candidate.qty) &&
    candidate.qty > 0 &&
    typeof candidate.originalQty === "number" &&
    Number.isInteger(candidate.originalQty) &&
    candidate.originalQty >= candidate.qty &&
    typeof candidate.createdAt === "string" &&
    (candidate.bonusEscrowed === undefined ||
      (typeof candidate.bonusEscrowed === "number" &&
        Number.isInteger(candidate.bonusEscrowed) &&
        candidate.bonusEscrowed >= 0)) &&
    (candidate.bonusCost === undefined ||
      (typeof candidate.bonusCost === "number" &&
        Number.isInteger(candidate.bonusCost) &&
        candidate.bonusCost >= 0))
  );
}

/** Parses and normalizes a persisted JSON orderbook side into sorted bids and asks. */
export function parseOrderbook(raw: unknown): SideOrderbook {
  if (!raw || typeof raw !== "object") {
    return { bids: [], asks: [] };
  }

  const obj = raw as Record<string, unknown>;
  const rawBids = Array.isArray(obj.bids) ? obj.bids : [];
  const rawAsks = Array.isArray(obj.asks) ? obj.asks : [];

  return {
    bids: sortBids(rawBids.filter(isValidEntry).map((entry) => ({ ...entry }))),
    asks: sortAsks(rawAsks.filter(isValidEntry).map((entry) => ({ ...entry }))),
  };
}

function aggregateLevels(entries: OrderBookEntry[]): OrderbookLevelSummary[] {
  const levels = new Map<number, OrderbookLevelSummary>();
  for (const entry of entries) {
    const existing = levels.get(entry.price);
    if (existing) {
      existing.qty += entry.qty;
      existing.orderCount += 1;
    } else {
      levels.set(entry.price, {
        price: entry.price,
        qty: entry.qty,
        orderCount: 1,
      });
    }
  }
  return Array.from(levels.values());
}

/** Aggregates public depth levels without exposing internal user IDs. */
export function summarizeOrderbook(raw: unknown): OrderbookSummary {
  const book = parseOrderbook(raw);
  const bids = aggregateLevels(book.bids);
  const asks = aggregateLevels(book.asks);
  return {
    bids,
    asks,
    bestBid: bids[0]?.price ?? null,
    bestAsk: asks[0]?.price ?? null,
  };
}

/** Matches an incoming limit buy against resting asks using price-time priority. */
export function matchBuyOrder(
  book: SideOrderbook,
  incoming: OrderBookEntry,
): {
  nextBook: SideOrderbook;
  fills: MatchFill[];
  filledQty: number;
  remainingQty: number;
  actualCost: number;
  refund: number;
} {
  const sortedAsks = sortAsks(book.asks);
  const nextAsks: OrderBookEntry[] = [];
  const fills: MatchFill[] = [];

  let remainingQty = incoming.qty;
  let actualCost = 0;

  for (const ask of sortedAsks) {
    if (remainingQty === 0 || ask.price > incoming.price) {
      nextAsks.push({ ...ask });
      continue;
    }

    if (ask.userId === incoming.userId) {
      throw new SelfTradeError();
    }

    const fillQty = Math.min(remainingQty, ask.qty);
    const fillPrice = ask.price;
    const leftoverAskQty = ask.qty - fillQty;
    const hasBonusCost = ask.bonusCost !== undefined;
    const makerBonusUsed = hasBonusCost
      ? proportionalBonusSlice(ask.bonusCost!, fillQty, ask.qty)
      : 0;

    fills.push({
      makerOrderId: ask.id,
      makerUserId: ask.userId,
      qty: fillQty,
      price: fillPrice,
      makerRemainingQty: leftoverAskQty,
      ...(hasBonusCost ? { makerBonusUsed } : {}),
    });

    remainingQty -= fillQty;
    actualCost += fillQty * fillPrice;

    if (leftoverAskQty > 0) {
      nextAsks.push({
        ...ask,
        qty: leftoverAskQty,
        ...(hasBonusCost ? { bonusCost: ask.bonusCost! - makerBonusUsed } : {}),
      });
    }
  }

  const filledQty = incoming.qty - remainingQty;
  const refund = filledQty * incoming.price - actualCost;

  const nextBids =
    remainingQty > 0
      ? sortBids([
          ...book.bids.map((b) => ({ ...b })),
          {
            ...incoming,
            qty: remainingQty,
          },
        ])
      : sortBids(book.bids.map((b) => ({ ...b })));

  return {
    nextBook: {
      bids: nextBids,
      asks: nextAsks,
    },
    fills,
    filledQty,
    remainingQty,
    actualCost,
    refund,
  };
}

/** Matches an incoming limit sell against resting bids using price-time priority. */
export function matchSellOrder(
  book: SideOrderbook,
  incoming: OrderBookEntry,
): {
  nextBook: SideOrderbook;
  fills: MatchFill[];
  filledQty: number;
  remainingQty: number;
  proceeds: number;
  filledBasisUsed: number;
  restingAskBonusCost: number;
} {
  const sortedBids = sortBids(book.bids);
  const nextBids: OrderBookEntry[] = [];
  const fills: MatchFill[] = [];

  let remainingQty = incoming.qty;
  let proceeds = 0;

  for (const bid of sortedBids) {
    if (remainingQty === 0 || bid.price < incoming.price) {
      nextBids.push({ ...bid });
      continue;
    }

    if (bid.userId === incoming.userId) {
      throw new SelfTradeError();
    }

    const fillQty = Math.min(remainingQty, bid.qty);
    const fillPrice = bid.price;
    const leftoverBidQty = bid.qty - fillQty;
    const hasBonusEscrowed = bid.bonusEscrowed !== undefined;
    const makerBonusUsed = hasBonusEscrowed
      ? proportionalBonusSlice(bid.bonusEscrowed!, fillQty, bid.qty)
      : 0;

    fills.push({
      makerOrderId: bid.id,
      makerUserId: bid.userId,
      qty: fillQty,
      price: fillPrice,
      makerRemainingQty: leftoverBidQty,
      ...(hasBonusEscrowed ? { makerBonusUsed } : {}),
    });

    remainingQty -= fillQty;
    proceeds += fillQty * fillPrice;

    if (leftoverBidQty > 0) {
      nextBids.push({
        ...bid,
        qty: leftoverBidQty,
        ...(hasBonusEscrowed
          ? { bonusEscrowed: bid.bonusEscrowed! - makerBonusUsed }
          : {}),
      });
    }
  }

  const filledQty = incoming.qty - remainingQty;
  const totalBonusCost = incoming.bonusCost ?? 0;
  const filledBasisUsed =
    totalBonusCost > 0
      ? proportionalBonusSlice(totalBonusCost, filledQty, incoming.qty)
      : 0;
  const restingAskBonusCost = totalBonusCost - filledBasisUsed;

  const nextAsks =
    remainingQty > 0
      ? sortAsks([
          ...book.asks.map((a) => ({ ...a })),
          {
            ...incoming,
            qty: remainingQty,
            ...(incoming.bonusCost !== undefined
              ? { bonusCost: restingAskBonusCost }
              : {}),
          },
        ])
      : sortAsks(book.asks.map((a) => ({ ...a })));

  return {
    nextBook: {
      bids: nextBids,
      asks: nextAsks,
    },
    fills,
    filledQty,
    remainingQty,
    proceeds,
    filledBasisUsed,
    restingAskBonusCost,
  };
}

export interface LocatedOrder {
  positionType: PositionType;
  side: "bid" | "ask";
  entry: OrderBookEntry;
  nextYesBook: SideOrderbook;
  nextNoBook: SideOrderbook;
}

/** Finds and removes a resting order by ID across both Yes and No orderbooks. */
export function removeOrderFromBooks(
  yesBook: SideOrderbook,
  noBook: SideOrderbook,
  orderId: string,
): LocatedOrder | null {
  const candidates: Array<{
    positionType: PositionType;
    side: "bid" | "ask";
    listKey: "bids" | "asks";
    book: SideOrderbook;
  }> = [
    { positionType: PositionType.Yes, side: "bid", listKey: "bids", book: yesBook },
    { positionType: PositionType.Yes, side: "ask", listKey: "asks", book: yesBook },
    { positionType: PositionType.No, side: "bid", listKey: "bids", book: noBook },
    { positionType: PositionType.No, side: "ask", listKey: "asks", book: noBook },
  ];

  for (const candidate of candidates) {
    const idx = candidate.book[candidate.listKey].findIndex(
      (entry) => entry.id === orderId,
    );
    if (idx === -1) continue;

    const entry = candidate.book[candidate.listKey][idx]!;
    const updatedList = candidate.book[candidate.listKey].filter(
      (_, i) => i !== idx,
    );

    const updatedBook: SideOrderbook = {
      bids: candidate.listKey === "bids" ? updatedList : [...candidate.book.bids],
      asks: candidate.listKey === "asks" ? updatedList : [...candidate.book.asks],
    };

    return {
      positionType: candidate.positionType,
      side: candidate.side,
      entry,
      nextYesBook:
        candidate.positionType === PositionType.Yes ? updatedBook : yesBook,
      nextNoBook:
        candidate.positionType === PositionType.No ? updatedBook : noBook,
    };
  }

  return null;
}
