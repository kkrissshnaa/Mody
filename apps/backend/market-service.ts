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

/** Acquires a row-level lock on a market inside a transaction. */
export async function lockMarket(tx: TxClient, marketId: string) {
  await tx.$queryRaw`SELECT id FROM "Market" WHERE id = ${marketId} FOR UPDATE`;
  const market = await tx.market.findUnique({ where: { id: marketId } });
  if (!market) {
    throw new HttpError(404, "Market not found");
  }
  return market;
}

/** Locks a market and rejects already-resolved markets. */
export async function lockOpenMarket(tx: TxClient, marketId: string) {
  const market = await lockMarket(tx, marketId);
  if (market.resolution !== null) {
    throw new HttpError(400, "Market is already resolved");
  }
  return market;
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

/** Acquires a row-level lock on a user inside a transaction. */
export async function lockUser(tx: TxClient, userId: string) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: USER_BALANCE_SELECT,
  });
  if (!user) {
    throw new HttpError(404, "User not found");
  }
  return user;
}

/** Acquires a row-level lock on a user's positions in a market. */
export async function lockUserMarketPositions(
  tx: TxClient,
  userId: string,
  marketId: string,
) {
  await tx.$queryRaw`SELECT id FROM "Position" WHERE "userId" = ${userId} AND "marketId" = ${marketId} FOR UPDATE`;
}

/** Atomically debits trade tokens for trading/collateralized operations, spending bonusBalance first. */
export async function debitTradeTokens(
  tx: TxClient,
  userId: string,
  amount: number,
): Promise<{ bonusUsed: number }> {
  const user = await lockUser(tx, userId);
  if (user.tradeTokenBalance < amount) {
    throw new HttpError(
      400,
      "Insufficient trade token balance; add USDT from your wallet first",
    );
  }
  const bonusUsed = Math.min(user.bonusBalance, amount);
  await tx.user.update({
    where: { id: userId },
    data: {
      tradeTokenBalance: { decrement: amount },
      ...(bonusUsed > 0 ? { bonusBalance: { decrement: bonusUsed } } : {}),
    },
  });
  return { bonusUsed };
}

/** Credits trade tokens and bonus recovery to an already-locked user with int32 overflow checks. */
export async function creditLockedUser(
  tx: TxClient,
  user: UserBalanceRecord,
  amount: number,
  bonusRecovered = 0,
) {
  const safeBonus = Math.min(amount, Math.max(0, bonusRecovered));
  if (amount <= 0 && safeBonus <= 0) return;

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
  await tx.user.update({
    where: { id: user.id },
    data: {
      ...(amount > 0 ? { tradeTokenBalance: { increment: amount } } : {}),
      ...(safeBonus > 0 ? { bonusBalance: { increment: safeBonus } } : {}),
    },
  });
}

/** Credits trade tokens (and recovers bonusBasis into bonusBalance) inside a transaction with int32 overflow protection. */
export async function creditTradeTokens(
  tx: TxClient,
  userId: string,
  amount: number,
  bonusRecovered = 0,
) {
  const safeBonus = Math.min(amount, Math.max(0, bonusRecovered));
  if (amount <= 0 && safeBonus <= 0) return;

  const user = await lockUser(tx, userId);
  await creditLockedUser(tx, user, amount, safeBonus);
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
  return db.$transaction(async (tx) => {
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

    for (const refundUserId of Array.from(bidRefunds.keys()).sort()) {
      const refund = bidRefunds.get(refundUserId)!;
      await creditTradeTokens(tx, refundUserId, refund.tokens, refund.bonus);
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
