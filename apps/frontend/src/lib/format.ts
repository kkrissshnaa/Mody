import type {
  Market,
  MarketSortOption,
  OrderbookSummary,
} from "../types/market";

export const CENTS_PER_DOLLAR = 100;
export const COLLATERAL_PER_SHARE_PAIR = 100;
export const MAX_POSTGRES_INT32 = 2_147_483_647;

const USD_FORMATTER = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const TOKEN_FORMATTER = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const INTEGER_FORMATTER = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 0,
});

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) || value === 0 ? 0 : value;
}

/** Formats integer cents as USD currency (e.g., 1250 -> "$12.50"). */
export function formatCents(cents: number | null | undefined): string {
  if (!isFiniteNumber(cents)) {
    return "—";
  }
  const normalizedCents = normalizeZero(Math.round(cents));
  return USD_FORMATTER.format(normalizeZero(normalizedCents / CENTS_PER_DOLLAR));
}

/** Formats integer cents as a Trading Token amount (100 cents = 1.00 Trading Token). */
export function formatTokens(cents: number | null | undefined): string {
  if (!isFiniteNumber(cents)) {
    return "—";
  }
  const normalizedCents = normalizeZero(Math.round(cents));
  return TOKEN_FORMATTER.format(normalizeZero(normalizedCents / CENTS_PER_DOLLAR));
}

/** Formats share price in cents (e.g., 65 -> "65¢"). */
export function formatPriceCents(priceCents: number | null | undefined): string {
  if (!isFiniteNumber(priceCents)) {
    return "—";
  }
  const rounded = normalizeZero(Math.round(priceCents));
  return `${rounded}¢`;
}

/** Truncates a wallet address to head...tail form (e.g., "So1a...1111"). */
export function formatAddress(
  address: string | null | undefined,
  head = 4,
  tail = 4,
): string {
  if (typeof address !== "string") {
    return "—";
  }
  const trimmed = address.trim();
  if (!trimmed) {
    return "—";
  }

  const safeHead = Math.max(0, Math.floor(head));
  const safeTail = Math.max(0, Math.floor(tail));

  if (trimmed.length <= safeHead + safeTail + 3) {
    return trimmed;
  }

  const prefix = safeHead > 0 ? trimmed.slice(0, safeHead) : "";
  const suffix = safeTail > 0 ? trimmed.slice(-safeTail) : "";
  return `${prefix}...${suffix}`;
}

/** Formats share counts with thousands separators (e.g., 1250 -> "1,250"). */
export function formatShares(qty: number | null | undefined): string {
  if (!isFiniteNumber(qty)) {
    return "—";
  }
  return INTEGER_FORMATTER.format(normalizeZero(Math.round(qty)));
}

/** Formats an implied probability percentage (e.g., 65 -> "65%"). */
export function formatPercent(
  prob: number | null | undefined,
  decimals = 0,
): string {
  if (!isFiniteNumber(prob)) {
    return "—";
  }
  const safeDecimals = Math.max(0, Math.min(2, Math.floor(decimals)));
  const clamped = Math.min(100, Math.max(0, prob));
  const factor = 10 ** safeDecimals;
  const rounded = normalizeZero(Math.round(clamped * factor) / factor);
  return `${rounded.toFixed(safeDecimals)}%`;
}

/** Formats an ISO timestamp or Date for UI display. */
export function formatDateTime(
  value: string | Date | null | undefined,
): string {
  if (!value) {
    return "—";
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Calculates total order cost (or gross proceeds) in cents for amount shares at priceCents. */
export function calcOrderCost(amount: number, priceCents: number): number {
  if (
    !isFiniteNumber(amount) ||
    !isFiniteNumber(priceCents) ||
    amount <= 0 ||
    priceCents <= 0
  ) {
    return 0;
  }
  return Math.round(amount * priceCents);
}

/** Calculates maximum settlement payout in cents ($1.00 per winning share). */
export function calcMaxPayout(amount: number): number {
  if (!isFiniteNumber(amount) || amount <= 0) {
    return 0;
  }
  return Math.round(amount * COLLATERAL_PER_SHARE_PAIR);
}

/**
 * Calculates implied probability (0..100) from a single price in cents
 * or from orderbook (bestBid, bestAsk) spread midpoint.
 */
export function calcImpliedProb(
  bestBidOrPrice: number | null | undefined,
  bestAsk?: number | null | undefined,
): number | null {
  const validBid =
    isFiniteNumber(bestBidOrPrice) &&
    bestBidOrPrice >= 0 &&
    bestBidOrPrice <= 100
      ? bestBidOrPrice
      : null;

  if (bestAsk === undefined) {
    return validBid;
  }

  const validAsk =
    isFiniteNumber(bestAsk) && bestAsk >= 0 && bestAsk <= 100 ? bestAsk : null;

  if (validBid !== null && validAsk !== null) {
    return (validBid + validAsk) / 2;
  }
  if (validBid !== null) {
    return validBid;
  }
  if (validAsk !== null) {
    return validAsk;
  }
  return null;
}

/**
 * Parses a non-negative USD decimal string (up to 2 decimal places) into exact integer cents.
 * Returns null if invalid, negative, >2 decimal places, or exceeds PostgreSQL INT32 max.
 */
export function parseUsdToCents(raw: string): number | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const match = trimmed.match(/^(?:(\d+)(?:\.(\d{1,2}))?|\.(\d{1,2}))$/);
  if (!match) {
    return null;
  }

  const dollars = Number(match[1] ?? "0");
  const cents = Number((match[2] ?? match[3] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(dollars) || !Number.isSafeInteger(cents)) {
    return null;
  }

  const totalCents = dollars * CENTS_PER_DOLLAR + cents;
  if (!Number.isSafeInteger(totalCents) || totalCents > MAX_POSTGRES_INT32) {
    return null;
  }
  return totalCents;
}

/** Formats integer cents into a plain USD decimal input string (e.g., 1250 -> "12.50"). */
export function formatCentsInput(cents: number | null | undefined): string {
  if (!isFiniteNumber(cents) || cents < 0) {
    return "";
  }
  const rounded = normalizeZero(Math.round(cents));
  return (rounded / CENTS_PER_DOLLAR).toFixed(2);
}

function summarizeBookActivity(book: OrderbookSummary | null | undefined): {
  orders: number;
  depthQty: number;
  hasTwoSidedQuote: boolean;
} {
  if (!book) {
    return { orders: 0, depthQty: 0, hasTwoSidedQuote: false };
  }

  const bids = Array.isArray(book.bids) ? book.bids : [];
  const asks = Array.isArray(book.asks) ? book.asks : [];
  let orders = 0;
  let depthQty = 0;

  for (const level of bids) {
    if (isFiniteNumber(level.orderCount) && level.orderCount > 0) {
      orders += level.orderCount;
    }
    if (isFiniteNumber(level.qty) && level.qty > 0) {
      depthQty += level.qty;
    }
  }
  for (const level of asks) {
    if (isFiniteNumber(level.orderCount) && level.orderCount > 0) {
      orders += level.orderCount;
    }
    if (isFiniteNumber(level.qty) && level.qty > 0) {
      depthQty += level.qty;
    }
  }

  const hasTwoSidedQuote =
    (isFiniteNumber(book.bestBid) && isFiniteNumber(book.bestAsk)) ||
    (bids.length > 0 && asks.length > 0);

  return { orders, depthQty, hasTwoSidedQuote };
}

/**
 * Computes a deterministic market relevance/activity score from total order activity,
 * resting orderbook orders/depth, minted share pairs, and two-sided quote liquidity.
 */
export function getMarketActivityScore(market: Market): number {
  const yesStats = summarizeBookActivity(market.yesOrderbook);
  const noStats = summarizeBookActivity(market.noOrderbook);

  const orderCount =
    isFiniteNumber(market.orderCount) && market.orderCount > 0
      ? market.orderCount
      : 0;
  const totalQty =
    isFiniteNumber(market.totalQty) && market.totalQty > 0
      ? market.totalQty
      : 0;
  const activeOrderbookOrders = yesStats.orders + noStats.orders;
  const restingDepthQty = yesStats.depthQty + noStats.depthQty;
  const twoSidedBonus =
    yesStats.hasTwoSidedQuote || noStats.hasTwoSidedQuote ? 3 : 0;

  return (
    orderCount * 10 +
    activeOrderbookOrders * 5 +
    totalQty * 2 +
    restingDepthQty +
    twoSidedBonus
  );
}

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) {
    return Number.NEGATIVE_INFINITY;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function compareTimestampsDesc(
  aValue: string | null | undefined,
  bValue: string | null | undefined,
): number {
  const aMs = parseTimestampMs(aValue);
  const bMs = parseTimestampMs(bValue);
  if (aMs !== bMs) {
    return bMs - aMs;
  }
  return 0;
}

function compareIdsAsc(aId: string, bId: string): number {
  if (aId === bId) {
    return 0;
  }
  return aId < bId ? -1 : 1;
}

/**
 * Returns a new array of markets sorted either by relevance/activity ("hot")
 * or strictly by creation timestamp descending ("newest").
 */
export function sortMarkets(
  markets: ReadonlyArray<Market>,
  sortBy: MarketSortOption = "hot",
): Market[] {
  if (markets.length <= 1) {
    return [...markets];
  }

  if (sortBy === "newest") {
    return [...markets].sort((a, b) => {
      const createdDiff = compareTimestampsDesc(a.createdAt, b.createdAt);
      if (createdDiff !== 0) {
        return createdDiff;
      }
      const updatedDiff = compareTimestampsDesc(a.updatedAt, b.updatedAt);
      if (updatedDiff !== 0) {
        return updatedDiff;
      }
      return compareIdsAsc(a.id, b.id);
    });
  }

  const scores = new Map<Market, number>();
  for (const market of markets) {
    scores.set(market, getMarketActivityScore(market));
  }

  return [...markets].sort((a, b) => {
    const aResolved = a.resolution !== null ? 1 : 0;
    const bResolved = b.resolution !== null ? 1 : 0;
    if (aResolved !== bResolved) {
      return aResolved - bResolved;
    }

    const scoreDiff =
      (scores.get(b) ?? getMarketActivityScore(b)) -
      (scores.get(a) ?? getMarketActivityScore(a));
    if (scoreDiff !== 0) {
      return scoreDiff;
    }

    const updatedDiff = compareTimestampsDesc(a.updatedAt, b.updatedAt);
    if (updatedDiff !== 0) {
      return updatedDiff;
    }

    const createdDiff = compareTimestampsDesc(a.createdAt, b.createdAt);
    if (createdDiff !== 0) {
      return createdDiff;
    }

    return compareIdsAsc(a.id, b.id);
  });
}
