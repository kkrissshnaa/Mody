import type {
  Market,
  MarketOrderbookResponse,
  OrderHistoryItem,
  Position,
  PositionType,
} from "../types/market";

export const MARKET_ORDERBOOK_FRESH_MS = 15_000;

/** Converts a Market record into a MarketOrderbookResponse snapshot. */
export function marketToOrderbookResponse(
  market: Market,
): MarketOrderbookResponse {
  return {
    marketId: market.id,
    resolution: market.resolution,
    totalQty: market.totalQty,
    yes: market.yesOrderbook,
    no: market.noOrderbook,
  };
}

/** Chooses the active market ID while preserving an existing valid selection. */
export function resolveSelectedMarketId(
  currentSelectedId: string,
  markets: ReadonlyArray<Market>,
): string {
  if (currentSelectedId && markets.some((m) => m.id === currentSelectedId)) {
    return currentSelectedId;
  }
  return (
    markets.find((m) => m.resolution === null)?.id ?? markets[0]?.id ?? ""
  );
}

/** Returns true when a market's hydrated orderbook snapshot is still fresh. */
export function isMarketHydrationFresh(
  hydratedAtMs: number | undefined,
  nowMs: number,
  ttlMs: number = MARKET_ORDERBOOK_FRESH_MS,
): boolean {
  if (hydratedAtMs === undefined || !Number.isFinite(hydratedAtMs)) {
    return false;
  }
  const age = nowMs - hydratedAtMs;
  return age >= 0 && age < ttlMs;
}

/**
 * Applies an updated MarketOrderbookResponse directly into the matching market
 * entry without cloning unrelated market records.
 */
export function applyOrderbookToMarkets(
  markets: ReadonlyArray<Market>,
  orderbook: MarketOrderbookResponse,
  options?: {
    updatedAt?: string;
    incrementOrderCount?: boolean;
  },
): Market[] {
  const index = markets.findIndex((m) => m.id === orderbook.marketId);
  if (index === -1) {
    return [...markets];
  }

  const target = markets[index]!;
  const nextMarket: Market = {
    ...target,
    yesOrderbook: orderbook.yes,
    noOrderbook: orderbook.no,
    totalQty: orderbook.totalQty,
    resolution: orderbook.resolution,
    ...(options?.incrementOrderCount
      ? { orderCount: (target.orderCount ?? 0) + 1 }
      : {}),
    ...(options?.updatedAt ? { updatedAt: options.updatedAt } : {}),
  };

  const next = [...markets];
  next[index] = nextMarket;
  return next;
}

/**
 * Inserts or updates a full Market payload (e.g. from /split or /merge) while
 * preserving existing orderCount metadata when omitted/zeroed on lean updates.
 */
export function upsertMarketInList(
  markets: ReadonlyArray<Market>,
  incoming: Market,
  options?: {
    orderbook?: MarketOrderbookResponse;
    incrementOrderCount?: boolean;
  },
): Market[] {
  const index = markets.findIndex((m) => m.id === incoming.id);
  const existing = index >= 0 ? markets[index] : undefined;

  const baseOrderCount =
    existing !== undefined &&
    (incoming.orderCount === undefined || incoming.orderCount === 0)
      ? (existing.orderCount ?? 0)
      : (incoming.orderCount ?? existing?.orderCount ?? 0);

  const nextOrderCount = options?.incrementOrderCount
    ? baseOrderCount + 1
    : baseOrderCount;

  const merged: Market = {
    ...incoming,
    yesOrderbook: options?.orderbook?.yes ?? incoming.yesOrderbook,
    noOrderbook: options?.orderbook?.no ?? incoming.noOrderbook,
    totalQty: options?.orderbook?.totalQty ?? incoming.totalQty,
    resolution: options?.orderbook?.resolution ?? incoming.resolution,
    orderCount: nextOrderCount,
  };

  if (index === -1) {
    return [merged, ...markets];
  }

  const next = [...markets];
  next[index] = merged;
  return next;
}

function findMarketMetadata(
  marketLookup: ReadonlyArray<Market> | ReadonlyMap<string, Market> | undefined,
  marketId: string,
): Market | undefined {
  if (!marketLookup) {
    return undefined;
  }
  if (marketLookup instanceof Map) {
    return marketLookup.get(marketId);
  }
  if (Array.isArray(marketLookup)) {
    return marketLookup.find((m) => m.id === marketId);
  }
  return undefined;
}

/**
 * Upserts a Position returned from /buy, /sell, /split, or /merge, attaching
 * cached market metadata and removing zero-qty rows so active positions match GET /position.
 */
export function upsertPositionInList(
  positions: ReadonlyArray<Position>,
  incoming: Position | null | undefined,
  marketLookup?: ReadonlyArray<Market> | ReadonlyMap<string, Market>,
): Position[] {
  if (!incoming) {
    return positions as Position[];
  }

  const index = positions.findIndex(
    (p) => p.marketId === incoming.marketId && p.type === incoming.type,
  );

  if (incoming.qty <= 0) {
    if (index === -1) {
      return positions as Position[];
    }
    return positions.filter((_, i) => i !== index);
  }

  const existing = index >= 0 ? positions[index] : undefined;
  const attachedMarket =
    incoming.market ??
    existing?.market ??
    findMarketMetadata(marketLookup, incoming.marketId);

  const merged: Position = {
    ...incoming,
    ...(attachedMarket ? { market: attachedMarket } : {}),
  };

  if (index === -1) {
    return [...positions, merged];
  }

  const next = [...positions];
  next[index] = merged;
  return next;
}

/**
 * Optimistically restores shares into positions after cancelling a resting sell order.
 */
export function applyRestoredSharesToPositions(
  positions: ReadonlyArray<Position>,
  params: {
    userId: string;
    marketId: string;
    positionType: PositionType;
    restoredShares: number;
    market?: Market | null;
  },
): Position[] {
  if (params.restoredShares <= 0) {
    return positions as Position[];
  }

  const index = positions.findIndex(
    (p) => p.marketId === params.marketId && p.type === params.positionType,
  );

  if (index >= 0) {
    const existing = positions[index]!;
    const next = [...positions];
    next[index] = {
      ...existing,
      qty: existing.qty + params.restoredShares,
      ...(existing.market || params.market
        ? { market: existing.market ?? params.market ?? undefined }
        : {}),
    };
    return next;
  }

  const syntheticPosition: Position = {
    id: `${params.marketId}:${params.positionType}`,
    userId: params.userId,
    marketId: params.marketId,
    type: params.positionType,
    qty: params.restoredShares,
    ...(params.market ? { market: params.market } : {}),
  };

  return [...positions, syntheticPosition];
}

/** Removes a redeemed winning position after POST /redeem succeeds. */
export function removePositionFromList(
  positions: ReadonlyArray<Position>,
  marketId: string,
  positionType: PositionType,
): Position[] {
  const index = positions.findIndex(
    (p) => p.marketId === marketId && p.type === positionType,
  );
  if (index === -1) {
    return positions as Position[];
  }
  return positions.filter((_, i) => i !== index);
}

/**
 * Updates the active market's open-orders list directly from a trade response's
 * orderHistory item without firing an extra GET /history round-trip.
 */
export function upsertOpenMarketOrder(
  orders: ReadonlyArray<OrderHistoryItem>,
  incoming: OrderHistoryItem | null | undefined,
  activeMarketId: string,
): OrderHistoryItem[] {
  if (!incoming || incoming.marketId !== activeMarketId) {
    return orders as OrderHistoryItem[];
  }

  const isResting =
    incoming.status === "Open" || incoming.status === "Partial";
  const index = orders.findIndex((order) => order.id === incoming.id);

  if (!isResting) {
    if (index === -1) {
      return orders as OrderHistoryItem[];
    }
    return orders.filter((_, i) => i !== index);
  }

  if (index === -1) {
    return [incoming, ...orders];
  }

  const next = [...orders];
  next[index] = incoming;
  return next;
}

/** Removes a cancelled order from the active market's open-orders list. */
export function removeCancelledOrder(
  orders: ReadonlyArray<OrderHistoryItem>,
  cancelledOrderId: string,
): OrderHistoryItem[] {
  const index = orders.findIndex((order) => order.id === cancelledOrderId);
  if (index === -1) {
    return orders as OrderHistoryItem[];
  }
  return orders.filter((_, i) => i !== index);
}
