import {
  OrderStatus,
  PositionType,
  type Prisma,
  type PrismaClient,
} from "db";
import {
  COLLATERAL_PER_SHARE_PAIR,
  parseOrderbook,
  proportionalBonusSlice,
  summarizeOrderbook,
  type SideOrderbook,
} from "./orderbook";
import { HttpError, MAX_POSTGRES_INT32 } from "./validators";

export type TxClient = Prisma.TransactionClient;
export type DbClient = PrismaClient | TxClient;

export const MARKET_TX_OPTIONS = {
  maxWait: 10_000,
  timeout: 15_000,
} as const;

const MAX_TRANSIENT_TX_ATTEMPTS = 3;
const TRANSIENT_TX_ERROR_CODES = new Set(["40P01", "40001", "P2034"]);

const marketOrderbookLocks = new Map<string, Promise<void>>();

/** Acquires an exclusive in-process FIFO lock for a single market's orderbook and returns a release callback. */
export async function acquireOrderbookLock(
  marketId: string,
): Promise<() => void> {
  const previousTail =
    marketOrderbookLocks.get(marketId) ?? Promise.resolve();
  let releaseCurrent!: () => void;
  const currentTail = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const chainedTail = previousTail.then(() => currentTail);
  marketOrderbookLocks.set(marketId, chainedTail);

  await previousTail;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseCurrent();
    if (marketOrderbookLocks.get(marketId) === chainedTail) {
      marketOrderbookLocks.delete(marketId);
    }
  };
}

/** Serializes async mutations on the same marketId in FIFO order while different markets proceed concurrently. */
export async function withMarketOrderbookLock<T>(
  marketId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const release = await acquireOrderbookLock(marketId);
  try {
    return await fn();
  } finally {
    release();
  }
}

export { withMarketOrderbookLock as withOrderbookLock };

/** Returns the number of markets currently holding or waiting on an in-process orderbook lock. */
export function getActiveOrderbookLockCount(): number {
  return marketOrderbookLocks.size;
}

function readErrorStringProp(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = obj[key];
  return typeof value === "string" ? value : undefined;
}

/** Checks whether an error is a transient Postgres deadlock or serialization conflict safe to retry at tx start. */
export function isTransientTransactionError(error: unknown): boolean {
  const queue: unknown[] = [error];
  const visited = new Set<unknown>();

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== "object" || visited.has(current)) {
      continue;
    }
    visited.add(current);

    const record = current as Record<string, unknown>;
    const code =
      readErrorStringProp(record, "code") ??
      readErrorStringProp(record, "originalCode");
    if (code && TRANSIENT_TX_ERROR_CODES.has(code.toUpperCase())) {
      return true;
    }

    const kind = readErrorStringProp(record, "kind");
    if (kind === "TransactionWriteConflict") {
      return true;
    }

    const message = readErrorStringProp(record, "message");
    if (message) {
      const normalized = message.toLowerCase();
      if (
        normalized.includes("deadlock detected") ||
        normalized.includes("could not serialize access") ||
        normalized.includes("write conflict")
      ) {
        return true;
      }
    }

    if ("meta" in record) queue.push(record.meta);
    if ("cause" in record) queue.push(record.cause);
    if ("driverAdapterError" in record) queue.push(record.driverAdapterError);
  }

  return false;
}

/** Executes a market mutation under the per-market FIFO lock and an atomic DB transaction with bounded transient retry. */
export async function runMarketTransaction<T>(
  db: PrismaClient,
  marketId: string,
  fn: (tx: TxClient) => Promise<T>,
): Promise<T> {
  return withMarketOrderbookLock(marketId, async () => {
    let attempt = 0;
    while (true) {
      try {
        return await db.$transaction(fn, MARKET_TX_OPTIONS);
      } catch (error) {
        attempt += 1;
        if (
          attempt >= MAX_TRANSIENT_TX_ATTEMPTS ||
          !isTransientTransactionError(error)
        ) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
      }
    }
  });
}

export interface MarketRow {
  id: string;
  title: string;
  description: string;
  resolutionDescription: string;
  yesOrderbook: unknown;
  noOrderbook: unknown;
  totalQty: number;
  resolution: PositionType | null;
  creatorId: string | null;
  createdAt: Date;
  updatedAt: Date;
  _count?: { orders?: number };
}

/** Formats a market row with summarized public orderbooks. */
export function formatMarketSummary(market: MarketRow) {
  return {
    id: market.id,
    title: market.title,
    description: market.description,
    resolutionDescription: market.resolutionDescription,
    yesOrderbook: summarizeOrderbook(market.yesOrderbook),
    noOrderbook: summarizeOrderbook(market.noOrderbook),
    totalQty: market.totalQty,
    resolution: market.resolution,
    creatorId: market.creatorId,
    createdAt: market.createdAt,
    updatedAt: market.updatedAt,
    orderCount: market._count?.orders ?? 0,
  };
}

/** Formats a market's public summarized Yes/No orderbooks for API responses. */
export function formatMarketOrderbook(market: {
  id: string;
  resolution: PositionType | null;
  totalQty: number;
  yesOrderbook: unknown;
  noOrderbook: unknown;
}) {
  return {
    marketId: market.id,
    resolution: market.resolution,
    totalQty: market.totalQty,
    yes: summarizeOrderbook(market.yesOrderbook),
    no: summarizeOrderbook(market.noOrderbook),
  };
}

/** Extracts the public orderbook payload from an already-summarized MarketSummary. */
export function marketSummaryToOrderbook(
  summary: ReturnType<typeof formatMarketSummary>,
) {
  return {
    marketId: summary.id,
    resolution: summary.resolution,
    totalQty: summary.totalQty,
    yes: summary.yesOrderbook,
    no: summary.noOrderbook,
  };
}

function normalizeMarketRow(row: MarketRow): MarketRow {
  return {
    ...row,
    createdAt:
      row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
    updatedAt:
      row.updatedAt instanceof Date ? row.updatedAt : new Date(row.updatedAt),
  };
}

/** Acquires a per-market transaction advisory lock and row-level FOR UPDATE lock in one query. */
export async function lockMarket(
  tx: TxClient,
  marketId: string,
): Promise<MarketRow> {
  const advisoryKey = `orderbook:${marketId}`;
  const rows = await tx.$queryRaw<MarketRow[]>`
    WITH advisory AS MATERIALIZED (
      SELECT 1 AS locked
      FROM pg_advisory_xact_lock(
        ('x' || substr(md5(${advisoryKey}::text), 1, 16))::bit(64)::bigint
      )
    )
    SELECT
      m.id,
      m.title,
      m.desciption AS "description",
      m."resolutionDescription",
      m."yesOrderbook",
      m."noOrderbook",
      m."totalQty",
      m.resolution,
      m."creatorId",
      m."createdAt",
      m."updatedAt"
    FROM "Market" m
    CROSS JOIN advisory
    WHERE m.id = ${marketId}
    FOR UPDATE OF m
  `;

  if (rows.length > 0) {
    return normalizeMarketRow(rows[0]!);
  }

  const market = await tx.market.findUnique({ where: { id: marketId } });
  if (!market) {
    throw new HttpError(404, "Market not found");
  }
  return market;
}

/** Locks a market and rejects already-resolved markets. */
export async function lockOpenMarket(
  tx: TxClient,
  marketId: string,
): Promise<MarketRow> {
  const market = await lockMarket(tx, marketId);
  if (market.resolution !== null) {
    throw new HttpError(400, "Market is already resolved");
  }
  return market;
}

/** Persists market orderbook/liquidity changes with Compare-And-Swap on resolution and updatedAt. */
export async function persistMarketOrderbookCas(
  tx: TxClient,
  params: {
    marketId: string;
    expectedResolution: PositionType | null;
    expectedUpdatedAt: Date;
    expectedTotalQtyGte?: number;
    data: Prisma.MarketUpdateManyMutationInput;
  },
): Promise<void> {
  const result = await tx.market.updateMany({
    where: {
      id: params.marketId,
      resolution: params.expectedResolution,
      updatedAt: params.expectedUpdatedAt,
      ...(params.expectedTotalQtyGte !== undefined
        ? { totalQty: { gte: params.expectedTotalQtyGte } }
        : {}),
    },
    data: params.data,
  });

  if (result.count !== 1) {
    throw new HttpError(
      409,
      "Orderbook state changed concurrently; transaction rolled back",
    );
  }
}

export const USER_BALANCE_SELECT = {
  id: true,
  address: true,
  username: true,
  tradeTokenBalance: true,
  bonusBalance: true,
  bonusGranted: true,
} as const;

export interface UserBalanceRecord {
  id: string;
  address: string;
  username: string | null;
  tradeTokenBalance: number;
  bonusBalance: number;
  bonusGranted: boolean;
}

/** Formats user balances including computed withdrawable balance. */
export function formatUserBalance(user: UserBalanceRecord) {
  return {
    id: user.id,
    address: user.address,
    username: user.username ?? null,
    tradeTokenBalance: user.tradeTokenBalance,
    bonusBalance: user.bonusBalance,
    withdrawableBalance: Math.max(
      0,
      user.tradeTokenBalance - user.bonusBalance,
    ),
    bonusGranted: user.bonusGranted,
  };
}

/** Acquires a row-level lock on a user inside a transaction and returns balance fields directly. */
export async function lockUser(
  tx: TxClient,
  userId: string,
): Promise<UserBalanceRecord> {
  const rows = await tx.$queryRaw<UserBalanceRecord[]>`
    SELECT
      id,
      address,
      username,
      "tradeTokenBalance",
      "bonusBalance",
      "bonusGranted"
    FROM "User"
    WHERE id = ${userId}
    FOR UPDATE
  `;
  if (rows.length > 0) {
    return rows[0]!;
  }
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: USER_BALANCE_SELECT,
  });
  if (!user) {
    throw new HttpError(404, "User not found");
  }
  return user;
}

/** Locks multiple User rows in sorted ID order to prevent AB-BA deadlocks across transactions. */
export async function lockUsers(
  tx: TxClient,
  userIds: string[],
): Promise<Map<string, UserBalanceRecord>> {
  const sortedIds = Array.from(new Set(userIds)).sort();
  const locked = new Map<string, UserBalanceRecord>();
  if (sortedIds.length === 0) {
    return locked;
  }
  if (sortedIds.length === 1) {
    const user = await lockUser(tx, sortedIds[0]!);
    locked.set(user.id, user);
    return locked;
  }

  const rows = await tx.$queryRaw<UserBalanceRecord[]>`
    SELECT
      id,
      address,
      username,
      "tradeTokenBalance",
      "bonusBalance",
      "bonusGranted"
    FROM "User"
    WHERE id = ANY(${sortedIds}::text[])
    ORDER BY id ASC
    FOR UPDATE
  `;

  if (rows.length > 0) {
    for (const row of rows) {
      locked.set(row.id, row);
    }
    if (locked.size !== sortedIds.length) {
      throw new HttpError(404, "User not found");
    }
    return locked;
  }

  if (typeof tx.user.findMany === "function") {
    const users = await tx.user.findMany({
      where: { id: { in: sortedIds } },
      select: USER_BALANCE_SELECT,
    });
    for (const user of users) {
      locked.set(user.id, user);
    }
  } else {
    for (const id of sortedIds) {
      const user = await tx.user.findUnique({
        where: { id },
        select: USER_BALANCE_SELECT,
      });
      if (user) {
        locked.set(user.id, user);
      }
    }
  }

  if (locked.size !== sortedIds.length) {
    throw new HttpError(404, "User not found");
  }
  return locked;
}

/** Acquires a row-level lock on a user's positions in a market in deterministic order. */
export async function lockUserMarketPositions(
  tx: TxClient,
  userId: string,
  marketId: string,
) {
  await tx.$queryRaw`
    SELECT id
    FROM "Position"
    WHERE "userId" = ${userId} AND "marketId" = ${marketId}
    ORDER BY type ASC, id ASC
    FOR UPDATE
  `;
}

/** Batch-locks market positions for multiple users in sorted order to prevent deadlocks. */
export async function lockUsersMarketPositions(
  tx: TxClient,
  userIds: string[],
  marketId: string,
): Promise<void> {
  const sortedIds = Array.from(new Set(userIds)).sort();
  if (sortedIds.length === 0) {
    return;
  }
  if (sortedIds.length === 1) {
    await lockUserMarketPositions(tx, sortedIds[0]!, marketId);
    return;
  }
  await tx.$queryRaw`
    SELECT id
    FROM "Position"
    WHERE "marketId" = ${marketId}
      AND "userId" = ANY(${sortedIds}::text[])
    ORDER BY "userId" ASC, type ASC, id ASC
    FOR UPDATE
  `;
}

/** Debits trade tokens from an already-locked user, spending bonusBalance first. */
export async function debitLockedUser(
  tx: TxClient,
  user: UserBalanceRecord,
  amount: number,
): Promise<{ bonusUsed: number; updatedUser: UserBalanceRecord }> {
  if (user.tradeTokenBalance < amount) {
    throw new HttpError(
      400,
      "Insufficient trade token balance; add USDT from your wallet first",
    );
  }
  const bonusUsed = Math.min(user.bonusBalance, amount);
  const updatedUser = await tx.user.update({
    where: { id: user.id },
    data: {
      tradeTokenBalance: { decrement: amount },
      ...(bonusUsed > 0 ? { bonusBalance: { decrement: bonusUsed } } : {}),
    },
    select: USER_BALANCE_SELECT,
  });
  return { bonusUsed, updatedUser };
}

/** Atomically debits trade tokens for trading/collateralized operations, spending bonusBalance first. */
export async function debitTradeTokens(
  tx: TxClient,
  userId: string,
  amount: number,
): Promise<{ bonusUsed: number; updatedUser: UserBalanceRecord }> {
  const user = await lockUser(tx, userId);
  return debitLockedUser(tx, user, amount);
}

/** Credits trade tokens and bonus recovery to an already-locked user with int32 overflow checks. */
export async function creditLockedUser(
  tx: TxClient,
  user: UserBalanceRecord,
  amount: number,
  bonusRecovered = 0,
): Promise<UserBalanceRecord> {
  const safeBonus = Math.min(amount, Math.max(0, bonusRecovered));
  if (amount <= 0 && safeBonus <= 0) return user;

  if (user.tradeTokenBalance + amount > MAX_POSTGRES_INT32) {
    throw new HttpError(
      400,
      "Resulting trade token balance exceeds maximum integer limit",
    );
  }
  if (user.bonusBalance + safeBonus > MAX_POSTGRES_INT32) {
    throw new HttpError(
      400,
      "Resulting bonus balance exceeds maximum integer limit",
    );
  }
  return tx.user.update({
    where: { id: user.id },
    data: {
      ...(amount > 0 ? { tradeTokenBalance: { increment: amount } } : {}),
      ...(safeBonus > 0 ? { bonusBalance: { increment: safeBonus } } : {}),
    },
    select: USER_BALANCE_SELECT,
  });
}

/** Credits trade tokens (and recovers bonusBasis into bonusBalance) inside a transaction with int32 overflow protection. */
export async function creditTradeTokens(
  tx: TxClient,
  userId: string,
  amount: number,
  bonusRecovered = 0,
): Promise<UserBalanceRecord | null> {
  const safeBonus = Math.min(amount, Math.max(0, bonusRecovered));
  if (amount <= 0 && safeBonus <= 0) return null;

  const user = await lockUser(tx, userId);
  return creditLockedUser(tx, user, amount, safeBonus);
}

/** Adds Yes/No shares and optional bonus cost basis to a user's market position. */
export async function addShares(
  tx: TxClient,
  userId: string,
  marketId: string,
  type: PositionType,
  qty: number,
  bonusCost = 0,
) {
  const safeBonusCost = Math.max(0, bonusCost);
  return tx.position.upsert({
    where: {
      userId_marketId_type: { userId, marketId, type },
    },
    create: {
      userId,
      marketId,
      type,
      qty,
      bonusCost: safeBonusCost,
    },
    update: {
      qty: { increment: qty },
      ...(safeBonusCost > 0
        ? { bonusCost: { increment: safeBonusCost } }
        : {}),
    },
  });
}

/** Deducts shares and proportional bonusCost from an already-locked position. */
export async function deductLockedShares(
  tx: TxClient,
  userId: string,
  marketId: string,
  type: PositionType,
  qty: number,
  errorMessage: string,
) {
  const existing = await tx.position.findUnique({
    where: {
      userId_marketId_type: { userId, marketId, type },
    },
  });
  if (!existing || existing.qty < qty) {
    throw new HttpError(400, errorMessage);
  }

  const bonusBasisUsed = proportionalBonusSlice(
    existing.bonusCost,
    qty,
    existing.qty,
  );

  const position = await tx.position.update({
    where: { id: existing.id },
    data: {
      qty: { decrement: qty },
      ...(bonusBasisUsed > 0
        ? { bonusCost: { decrement: bonusBasisUsed } }
        : {}),
    },
  });

  return { position, bonusBasisUsed };
}

/** Atomically deducts available shares and proportional bonusCost from a user's market position. */
export async function deductShares(
  tx: TxClient,
  userId: string,
  marketId: string,
  type: PositionType,
  qty: number,
  errorMessage: string,
) {
  await lockUserMarketPositions(tx, userId, marketId);
  return deductLockedShares(tx, userId, marketId, type, qty, errorMessage);
}

export interface BookBonusSide {
  type: PositionType;
  book: SideOrderbook;
  bookChanged: boolean;
}

async function applyBonusDeltaToSide(
  tx: TxClient,
  params: {
    userId: string;
    marketId: string;
    side: BookBonusSide;
    amount: number;
    mode: "reclaim" | "transfer";
  },
): Promise<{ applied: number; updatedPositionBonusCost: number | null }> {
  let remaining = Math.max(0, params.amount);
  let updatedPositionBonusCost: number | null = null;

  if (remaining === 0) {
    return { applied: 0, updatedPositionBonusCost };
  }

  const pos = await tx.position.findUnique({
    where: {
      userId_marketId_type: {
        userId: params.userId,
        marketId: params.marketId,
        type: params.side.type,
      },
    },
  });

  if (pos) {
    const posDelta =
      params.mode === "reclaim"
        ? Math.min(remaining, Math.max(0, pos.bonusCost))
        : Math.min(
            remaining,
            Math.max(0, pos.qty * COLLATERAL_PER_SHARE_PAIR - pos.bonusCost),
          );

    if (posDelta > 0) {
      const updatedPos = await tx.position.update({
        where: { id: pos.id },
        data: {
          bonusCost:
            params.mode === "reclaim"
              ? { decrement: posDelta }
              : { increment: posDelta },
        },
      });
      updatedPositionBonusCost = updatedPos.bonusCost;
      remaining -= posDelta;
    } else {
      updatedPositionBonusCost = pos.bonusCost;
    }
  }

  if (remaining > 0) {
    for (const ask of params.side.book.asks) {
      if (ask.userId !== params.userId) continue;
      const currentBonus = Math.max(0, ask.bonusCost ?? 0);
      const askDelta =
        params.mode === "reclaim"
          ? Math.min(remaining, currentBonus)
          : Math.min(
              remaining,
              Math.max(0, ask.qty * COLLATERAL_PER_SHARE_PAIR - currentBonus),
            );
      if (askDelta > 0) {
        ask.bonusCost =
          params.mode === "reclaim"
            ? currentBonus - askDelta
            : currentBonus + askDelta;
        params.side.bookChanged = true;
        remaining -= askDelta;
        if (remaining === 0) break;
      }
    }
  }

  return {
    applied: params.amount - remaining,
    updatedPositionBonusCost,
  };
}

/** Reconciles proceeds or collateral against bonusCost across target sides in the same market. */
export async function reconcileMarketBonusBasis(
  tx: TxClient,
  params: {
    userId: string;
    marketId: string;
    proceeds: number;
    basisUsed: number;
    targetSides: BookBonusSide[];
  },
): Promise<{
  bonusRecovered: number;
  updatedBonusCostByType: Partial<Record<PositionType, number>>;
}> {
  const updatedBonusCostByType: Partial<Record<PositionType, number>> = {};

  if (params.proceeds > params.basisUsed) {
    let remainingExcess = params.proceeds - params.basisUsed;
    let totalReclaimed = 0;

    for (const side of params.targetSides) {
      if (remainingExcess === 0) break;
      const { applied, updatedPositionBonusCost } = await applyBonusDeltaToSide(
        tx,
        {
          userId: params.userId,
          marketId: params.marketId,
          side,
          amount: remainingExcess,
          mode: "reclaim",
        },
      );
      if (updatedPositionBonusCost !== null) {
        updatedBonusCostByType[side.type] = updatedPositionBonusCost;
      }
      totalReclaimed += applied;
      remainingExcess -= applied;
    }

    return {
      bonusRecovered: params.basisUsed + totalReclaimed,
      updatedBonusCostByType,
    };
  }

  if (params.proceeds < params.basisUsed) {
    let remainingShortfall = params.basisUsed - params.proceeds;

    for (const side of params.targetSides) {
      if (remainingShortfall === 0) break;
      const { applied, updatedPositionBonusCost } = await applyBonusDeltaToSide(
        tx,
        {
          userId: params.userId,
          marketId: params.marketId,
          side,
          amount: remainingShortfall,
          mode: "transfer",
        },
      );
      if (updatedPositionBonusCost !== null) {
        updatedBonusCostByType[side.type] = updatedPositionBonusCost;
      }
      remainingShortfall -= applied;
    }

    return {
      bonusRecovered: params.proceeds,
      updatedBonusCostByType,
    };
  }

  return {
    bonusRecovered: params.proceeds,
    updatedBonusCostByType,
  };
}

/** Creates a new prediction market with empty Yes/No orderbooks. */
export async function createPredictionMarket(
  db: DbClient,
  params: {
    title: string;
    description: string;
    resolutionDescription?: string;
    creatorId?: string | null;
  },
) {
  const emptyBook: SideOrderbook = { bids: [], asks: [] };
  const market = await db.market.create({
    data: {
      title: params.title,
      description: params.description,
      resolutionDescription:
        params.resolutionDescription?.trim() || params.description,
      yesOrderbook: emptyBook as unknown as Prisma.InputJsonValue,
      noOrderbook: emptyBook as unknown as Prisma.InputJsonValue,
      totalQty: 0,
      creatorId: params.creatorId ?? null,
    },
  });
  return formatMarketSummary(market);
}

/** Resolves a market and refunds resting bids in trade tokens and resting asks in shares. */
export async function resolvePredictionMarket(
  db: PrismaClient,
  params: {
    marketId: string;
    resolution: PositionType;
    actor?: { userId: string; isAdmin: boolean };
  },
) {
  return runMarketTransaction(db, params.marketId, async (tx) => {
    const market = await lockOpenMarket(tx, params.marketId);

    if (params.actor) {
      const isCreator =
        market.creatorId !== null && market.creatorId === params.actor.userId;
      if (!isCreator && !params.actor.isAdmin) {
        throw new HttpError(403, "Not authorized to resolve this market");
      }
    }

    const yesBook = parseOrderbook(market.yesOrderbook);
    const noBook = parseOrderbook(market.noOrderbook);

    const bidRefunds = new Map<string, { tokens: number; bonus: number }>();
    const askRestores = new Map<
      string,
      { userId: string; type: PositionType; qty: number; bonusCost: number }
    >();
    const askUserIds = new Set<string>();
    const cancelledOrderIds: string[] = [];

    for (const bid of [...yesBook.bids, ...noBook.bids]) {
      cancelledOrderIds.push(bid.id);
      const tokenRefund = bid.qty * bid.price;
      const bonusRefund = Math.min(
        tokenRefund,
        Math.max(0, bid.bonusEscrowed ?? 0),
      );
      const current = bidRefunds.get(bid.userId);
      bidRefunds.set(bid.userId, {
        tokens: (current?.tokens ?? 0) + tokenRefund,
        bonus: (current?.bonus ?? 0) + bonusRefund,
      });
    }

    for (const ask of yesBook.asks) {
      cancelledOrderIds.push(ask.id);
      askUserIds.add(ask.userId);
      const key = `${ask.userId}:Yes`;
      const current = askRestores.get(key);
      askRestores.set(key, {
        userId: ask.userId,
        type: PositionType.Yes,
        qty: (current?.qty ?? 0) + ask.qty,
        bonusCost:
          (current?.bonusCost ?? 0) + Math.max(0, ask.bonusCost ?? 0),
      });
    }

    for (const ask of noBook.asks) {
      cancelledOrderIds.push(ask.id);
      askUserIds.add(ask.userId);
      const key = `${ask.userId}:No`;
      const current = askRestores.get(key);
      askRestores.set(key, {
        userId: ask.userId,
        type: PositionType.No,
        qty: (current?.qty ?? 0) + ask.qty,
        bonusCost:
          (current?.bonusCost ?? 0) + Math.max(0, ask.bonusCost ?? 0),
      });
    }

    // Canonical lock order: Market (already locked) -> Users (sorted) -> Positions (sorted).
    const sortedUserIds = Array.from(
      new Set([...bidRefunds.keys(), ...askUserIds]),
    ).sort();
    const lockedUsers = await lockUsers(tx, sortedUserIds);
    await lockUsersMarketPositions(
      tx,
      Array.from(askUserIds),
      params.marketId,
    );

    for (const refundUserId of Array.from(bidRefunds.keys()).sort()) {
      const refund = bidRefunds.get(refundUserId)!;
      const lockedUser = lockedUsers.get(refundUserId)!;
      await creditLockedUser(tx, lockedUser, refund.tokens, refund.bonus);
    }

    for (const restoreKey of Array.from(askRestores.keys()).sort()) {
      const restore = askRestores.get(restoreKey)!;
      await addShares(
        tx,
        restore.userId,
        params.marketId,
        restore.type,
        restore.qty,
        restore.bonusCost,
      );
    }

    if (cancelledOrderIds.length > 0) {
      await tx.orderHistory.updateMany({
        where: { id: { in: cancelledOrderIds } },
        data: { status: OrderStatus.Cancelled },
      });
    }

    const emptyBook: SideOrderbook = { bids: [], asks: [] };
    const updatedMarket = await tx.market.update({
      where: { id: params.marketId },
      data: {
        resolution: params.resolution,
        yesOrderbook: emptyBook as unknown as Prisma.InputJsonValue,
        noOrderbook: emptyBook as unknown as Prisma.InputJsonValue,
      },
    });

    return {
      market: formatMarketSummary(updatedMarket),
      cancelledOrdersCount: cancelledOrderIds.length,
    };
  });
}
