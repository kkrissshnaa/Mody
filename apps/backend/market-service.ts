import {
  OrderStatus,
  PositionType,
  type Prisma,
  type PrismaClient,
} from "db";
import {
  parseOrderbook,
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

/** Atomically debits trade tokens for trading/collateralized operations. */
export async function debitTradeTokens(
  tx: TxClient,
  userId: string,
  amount: number,
) {
  const debited = await tx.user.updateMany({
    where: {
      id: userId,
      tradeTokenBalance: { gte: amount },
    },
    data: {
      tradeTokenBalance: { decrement: amount },
    },
  });
  if (debited.count === 0) {
    throw new HttpError(
      400,
      "Insufficient trade token balance; convert USDT to trade tokens first",
    );
  }
}

/** Credits trade tokens to a user inside a transaction with int32 overflow protection. */
export async function creditTradeTokens(
  tx: TxClient,
  userId: string,
  amount: number,
) {
  if (amount <= 0) return;
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { tradeTokenBalance: true },
  });
  if (!user) {
    throw new HttpError(404, "User not found");
  }
  if (user.tradeTokenBalance + amount > MAX_POSTGRES_INT32) {
    throw new HttpError(
      400,
      "Resulting trade token balance exceeds maximum integer limit",
    );
  }
  await tx.user.update({
    where: { id: userId },
    data: {
      tradeTokenBalance: { increment: amount },
    },
  });
}

/** Adds Yes/No shares to a user's market position. */
export async function addShares(
  tx: TxClient,
  userId: string,
  marketId: string,
  type: PositionType,
  qty: number,
) {
  return tx.position.upsert({
    where: {
      userId_marketId_type: { userId, marketId, type },
    },
    create: {
      userId,
      marketId,
      type,
      qty,
    },
    update: {
      qty: { increment: qty },
    },
  });
}

/** Atomically deducts available shares from a user's market position. */
export async function deductShares(
  tx: TxClient,
  userId: string,
  marketId: string,
  type: PositionType,
  qty: number,
  errorMessage: string,
) {
  const updated = await tx.position.updateMany({
    where: {
      userId,
      marketId,
      type,
      qty: { gte: qty },
    },
    data: {
      qty: { decrement: qty },
    },
  });
  if (updated.count === 0) {
    throw new HttpError(400, errorMessage);
  }
  return tx.position.findUniqueOrThrow({
    where: {
      userId_marketId_type: { userId, marketId, type },
    },
  });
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

    const bidRefunds = new Map<string, number>();
    const askRestores = new Map<
      string,
      { userId: string; type: PositionType; qty: number }
    >();
    const cancelledOrderIds: string[] = [];

    for (const bid of [...yesBook.bids, ...noBook.bids]) {
      cancelledOrderIds.push(bid.id);
      bidRefunds.set(
        bid.userId,
        (bidRefunds.get(bid.userId) ?? 0) + bid.qty * bid.price,
      );
    }

    for (const ask of yesBook.asks) {
      cancelledOrderIds.push(ask.id);
      const key = `${ask.userId}:Yes`;
      const current = askRestores.get(key);
      askRestores.set(key, {
        userId: ask.userId,
        type: PositionType.Yes,
        qty: (current?.qty ?? 0) + ask.qty,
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
      });
    }

    for (const refundUserId of Array.from(bidRefunds.keys()).sort()) {
      await creditTradeTokens(tx, refundUserId, bidRefunds.get(refundUserId)!);
    }

    for (const restoreKey of Array.from(askRestores.keys()).sort()) {
      const restore = askRestores.get(restoreKey)!;
      await addShares(
        tx,
        restore.userId,
        params.marketId,
        restore.type,
        restore.qty,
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

/** Credits USDT balance (in cents) to a wallet address, creating the user if needed. */
export async function creditUserUsdt(
  db: PrismaClient,
  params: { address: string; amount: number },
) {
  const address = params.address.trim();
  if (!address) {
    throw new HttpError(400, "address must be a non-empty string");
  }
  if (!Number.isInteger(params.amount) || params.amount <= 0) {
    throw new HttpError(400, "amount must be a positive integer");
  }

  return db.$transaction(async (tx) => {
    const existing = await tx.user.findUnique({ where: { address } });
    if (existing) {
      if (existing.usdtBalance + params.amount > MAX_POSTGRES_INT32) {
        throw new HttpError(
          400,
          "Resulting USDT balance exceeds maximum integer limit",
        );
      }
      return tx.user.update({
        where: { id: existing.id },
        data: { usdtBalance: { increment: params.amount } },
        select: {
          id: true,
          address: true,
          usdtBalance: true,
          tradeTokenBalance: true,
        },
      });
    }

    if (params.amount > MAX_POSTGRES_INT32) {
      throw new HttpError(400, "amount exceeds maximum integer limit");
    }

    return tx.user.create({
      data: {
        address,
        usdtBalance: params.amount,
        tradeTokenBalance: 0,
      },
      select: {
        id: true,
        address: true,
        usdtBalance: true,
        tradeTokenBalance: true,
      },
    });
  });
}
