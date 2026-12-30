import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from "bun:test";
import {
  getAdminAddresses,
  isValidAdminKey,
  resetAdminState,
  setAdminStateFilePath,
} from "./admin-state";
import { sanitizeLogMessage } from "./env";

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
const DEFAULT_TEST_ADMIN_ADDRESS =
  "AdminWallet11111111111111111111111111111111";
const MAX_POSTGRES_INT32 = 2_147_483_647;

process.env.SUPABASE_SECRET_KEY = "test-secret-key";
process.env.DATABASE_URL = "postgresql://user:pass@localhost:5432/test";
process.env.ADMIN_ADDRESSES = DEFAULT_TEST_ADMIN_ADDRESS;

type MockTransferDirection = "DepositFromWallet" | "WithdrawToWallet";
type MockTransferStatus = "Pending" | "Confirmed" | "Refunded";

interface MockUser {
  id: string;
  address: string;
  username: string | null;
  tradeTokenBalance: number;
  bonusBalance: number;
  bonusGranted: boolean;
  createdAt: Date;
  updatedAt: Date;
}

interface MockWalletTransfer {
  id: string;
  userId: string;
  direction: MockTransferDirection;
  status: MockTransferStatus;
  asset: string;
  amount: number;
  walletAddress: string;
  reason: string | null;
  createdAt: Date;
}

interface MockMarket {
  id: string;
  title: string;
  description: string;
  resolutionDescription: string;
  yesOrderbook: Record<string, unknown>;
  noOrderbook: Record<string, unknown>;
  totalQty: number;
  resolution: "Yes" | "No" | null;
  creatorId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface MockPosition {
  id: string;
  userId: string;
  marketId: string;
  type: "Yes" | "No";
  qty: number;
  bonusCost: number;
}

interface MockOrder {
  id: string;
  orderType: "Buy" | "Sell" | "Split" | "Merge";
  positionType: "Yes" | "No" | null;
  status: "Open" | "Partial" | "Filled" | "Cancelled";
  qty: number;
  filledQty: number;
  price: number;
  userId: string;
  marketId: string;
  createdAt: Date;
  updatedAt: Date;
}

interface DbState {
  users: MockUser[];
  walletTransfers: MockWalletTransfer[];
  markets: MockMarket[];
  positions: MockPosition[];
  orders: MockOrder[];
}

interface UserSelect {
  id?: boolean;
  address?: boolean;
  username?: boolean;
  tradeTokenBalance?: boolean;
  bonusBalance?: boolean;
  bonusGranted?: boolean;
}

type BalanceMutation = number | { increment?: number; decrement?: number };

type MarketIncludeOption = {
  market?: boolean | { select?: Record<string, boolean> };
};

const authState: {
  tokens: Record<
    string,
    {
      user: {
        id: string;
        user_metadata?: Record<string, unknown>;
        identities?: Array<{ identity_data?: Record<string, unknown> }>;
      } | null;
      error: Error | null;
      delayMs?: number;
    }
  >;
} = {
  tokens: {},
};

let dbState: DbState = {
  users: [],
  walletTransfers: [],
  markets: [],
  positions: [],
  orders: [],
};

let rawQueries: string[] = [];
let supabaseGetUserCalls = 0;
let lastSupabaseCreateClientArgs: [string, string] | null = null;
let nextDbError: Error | null = null;
let nextMarketUpdateManyOverride:
  | ((args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => { count: number } | Promise<{ count: number }>)
  | null = null;
let userFindFirstCalls = 0;
let userFindUniqueCalls = 0;
let lastPositionInclude: MarketIncludeOption | undefined;
let lastOrderHistoryInclude: MarketIncludeOption | undefined;
let lastTransactionOptions: { maxWait?: number; timeout?: number } | undefined;
let txQueue = Promise.resolve();
let idCounter = 1;

function nextTimestamp(): Date {
  return new Date(Date.now() + idCounter);
}

function cloneState(src: DbState): DbState {
  return {
    users: src.users.map((u) => ({ ...u })),
    walletTransfers: src.walletTransfers.map((t) => ({ ...t })),
    markets: src.markets.map((m) => ({
      ...m,
      yesOrderbook: structuredClone(m.yesOrderbook),
      noOrderbook: structuredClone(m.noOrderbook),
    })),
    positions: src.positions.map((p) => ({ ...p })),
    orders: src.orders.map((o) => ({ ...o })),
  };
}

function applyBalanceMutation(
  current: number,
  mutation: BalanceMutation,
): number {
  if (typeof mutation === "number") return mutation;
  if (mutation.increment !== undefined) return current + mutation.increment;
  if (mutation.decrement !== undefined) return current - mutation.decrement;
  return current;
}

function pickUserFields(user: MockUser, select?: UserSelect) {
  if (!select) return user;
  return {
    ...(select.id ? { id: user.id } : {}),
    ...(select.address ? { address: user.address } : {}),
    ...(select.username ? { username: user.username } : {}),
    ...(select.tradeTokenBalance
      ? { tradeTokenBalance: user.tradeTokenBalance }
      : {}),
    ...(select.bonusBalance ? { bonusBalance: user.bonusBalance } : {}),
    ...(select.bonusGranted !== undefined
      ? { bonusGranted: user.bonusGranted }
      : {}),
  };
}

function totalUserTradeTokens(): number {
  return dbState.users.reduce((sum, user) => sum + user.tradeTokenBalance, 0);
}

function pickMarketInclude(
  market: MockMarket | null,
  include?: MarketIncludeOption,
) {
  if (!market) return null;
  if (
    include?.market &&
    typeof include.market === "object" &&
    include.market.select
  ) {
    const selected: Record<string, unknown> = {};
    for (const [key, enabled] of Object.entries(include.market.select)) {
      if (enabled && key in market) {
        selected[key] = market[key as keyof MockMarket];
      }
    }
    return selected;
  }
  return market;
}

const mockPrismaTables = {
  $queryRaw: async (strings: TemplateStringsArray) => {
    rawQueries.push(strings.join("?"));
    return [];
  },
  $disconnect: async () => {},
  user: {
    findFirst: async ({
      where,
      select,
    }: {
      where: { OR?: Array<{ id?: string; address?: string }> };
      select?: UserSelect;
    }) => {
      userFindFirstCalls += 1;
      if (nextDbError) {
        const err = nextDbError;
        nextDbError = null;
        throw err;
      }
      const clauses = where.OR ?? [];
      const user =
        dbState.users.find((u) =>
          clauses.some(
            (c) =>
              (c.id && u.id === c.id) || (c.address && u.address === c.address),
          ),
        ) ?? null;
      if (!user) return null;
      return pickUserFields(user, select);
    },
    upsert: async ({
      where,
      update,
      create,
      select,
    }: {
      where: { id: string };
      update?: { address?: string; username?: string | null };
      create: {
        id: string;
        address: string;
        username?: string | null;
        tradeTokenBalance?: number;
        bonusBalance?: number;
        bonusGranted?: boolean;
      };
      select?: UserSelect;
    }) => {
      let existing = dbState.users.find((u) => u.id === where.id);
      if (!existing) {
        const now = new Date();
        existing = {
          id: create.id,
          address: create.address,
          username: create.username ?? null,
          tradeTokenBalance: create.tradeTokenBalance ?? 0,
          bonusBalance: create.bonusBalance ?? 0,
          bonusGranted: create.bonusGranted ?? false,
          createdAt: now,
          updatedAt: now,
        };
        dbState.users.push(existing);
      } else {
        if (update?.address !== undefined) {
          existing.address = update.address;
          existing.updatedAt = new Date();
        }
        if (update?.username !== undefined) {
          existing.username = update.username;
          existing.updatedAt = new Date();
        }
      }
      return pickUserFields(existing, select);
    },
    update: async ({
      where,
      data,
      select,
    }: {
      where: { id: string };
      data: {
        address?: string;
        username?: string | null;
        tradeTokenBalance?: BalanceMutation;
        bonusBalance?: BalanceMutation;
        bonusGranted?: boolean;
      };
      select?: UserSelect;
    }) => {
      const user = dbState.users.find((u) => u.id === where.id);
      if (!user) throw new Error("User not found");
      if (data.address !== undefined) user.address = data.address;
      if (data.username !== undefined) user.username = data.username;
      if (data.tradeTokenBalance !== undefined) {
        user.tradeTokenBalance = applyBalanceMutation(
          user.tradeTokenBalance,
          data.tradeTokenBalance,
        );
      }
      if (data.bonusBalance !== undefined) {
        user.bonusBalance = applyBalanceMutation(
          user.bonusBalance,
          data.bonusBalance,
        );
      }
      if (data.bonusGranted !== undefined) {
        user.bonusGranted = data.bonusGranted;
      }
      user.updatedAt = new Date();
      return pickUserFields(user, select);
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        id: string;
        bonusGranted?: boolean;
        tradeTokenBalance?: { gte: number };
      };
      data: {
        bonusGranted?: boolean;
        tradeTokenBalance?: BalanceMutation;
        bonusBalance?: BalanceMutation;
      };
    }) => {
      const user = dbState.users.find((u) => u.id === where.id);
      if (!user) return { count: 0 };
      if (
        where.bonusGranted !== undefined &&
        user.bonusGranted !== where.bonusGranted
      ) {
        return { count: 0 };
      }
      if (
        where.tradeTokenBalance?.gte !== undefined &&
        user.tradeTokenBalance < where.tradeTokenBalance.gte
      ) {
        return { count: 0 };
      }
      if (data.bonusGranted !== undefined) {
        user.bonusGranted = data.bonusGranted;
      }
      if (data.tradeTokenBalance !== undefined) {
        user.tradeTokenBalance = applyBalanceMutation(
          user.tradeTokenBalance,
          data.tradeTokenBalance,
        );
      }
      if (data.bonusBalance !== undefined) {
        user.bonusBalance = applyBalanceMutation(
          user.bonusBalance,
          data.bonusBalance,
        );
      }
      user.updatedAt = new Date();
      return { count: 1 };
    },
    findUnique: async ({
      where,
      select,
    }: {
      where: { id?: string; address?: string };
      select?: UserSelect;
    }) => {
      userFindUniqueCalls += 1;
      const user =
        dbState.users.find(
          (u) =>
            (where.id !== undefined && u.id === where.id) ||
            (where.address !== undefined && u.address === where.address),
        ) ?? null;
      if (!user) return null;
      return pickUserFields(user, select);
    },
    findUniqueOrThrow: async ({
      where,
      select,
    }: {
      where: { id: string };
      select?: UserSelect;
    }) => {
      const user = dbState.users.find((u) => u.id === where.id);
      if (!user) throw new Error("User not found");
      return pickUserFields(user, select);
    },
    findMany: async ({
      where,
      select,
    }: {
      where?: { id?: { in: string[] } };
      select?: UserSelect;
    } = {}) => {
      const ids = where?.id?.in;
      return dbState.users
        .filter((u) => !ids || ids.includes(u.id))
        .map((u) => pickUserFields(u, select));
    },
    count: async () => dbState.users.length,
  },
  walletTransfer: {
    create: async ({
      data,
    }: {
      data: {
        userId: string;
        direction: MockTransferDirection;
        status?: MockTransferStatus;
        asset: string;
        amount: number;
        walletAddress: string;
        reason?: string | null;
      };
    }) => {
      const transfer: MockWalletTransfer = {
        id: `txfr-${idCounter++}`,
        userId: data.userId,
        direction: data.direction,
        status: data.status ?? "Confirmed",
        asset: data.asset,
        amount: data.amount,
        walletAddress: data.walletAddress,
        reason: data.reason ?? null,
        createdAt: nextTimestamp(),
      };
      dbState.walletTransfers.push(transfer);
      return transfer;
    },
    findFirst: async ({
      where,
    }: {
      where: {
        id?: string;
        userId?: string;
        direction?: MockTransferDirection;
      };
    }) => {
      return (
        dbState.walletTransfers.find((t) => {
          if (where.id !== undefined && t.id !== where.id) return false;
          if (where.userId !== undefined && t.userId !== where.userId) {
            return false;
          }
          if (where.direction !== undefined && t.direction !== where.direction) {
            return false;
          }
          return true;
        }) ?? null
      );
    },
    findUniqueOrThrow: async ({ where }: { where: { id: string } }) => {
      const found = dbState.walletTransfers.find((t) => t.id === where.id);
      if (!found) {
        throw new Error("WalletTransfer not found");
      }
      return found;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        id?: string;
        userId?: string;
        direction?: MockTransferDirection;
        status?: MockTransferStatus;
        createdAt?: { lt?: Date };
      };
      data: {
        status?: MockTransferStatus;
        reason?: string | null;
      };
    }) => {
      let count = 0;
      for (const transfer of dbState.walletTransfers) {
        if (where.id !== undefined && transfer.id !== where.id) continue;
        if (where.userId !== undefined && transfer.userId !== where.userId) {
          continue;
        }
        if (
          where.direction !== undefined &&
          transfer.direction !== where.direction
        ) {
          continue;
        }
        if (where.status !== undefined && transfer.status !== where.status) {
          continue;
        }
        if (
          where.createdAt?.lt &&
          !(transfer.createdAt.getTime() < where.createdAt.lt.getTime())
        ) {
          continue;
        }

        if (data.status !== undefined) transfer.status = data.status;
        if (data.reason !== undefined) transfer.reason = data.reason;
        count += 1;
      }
      return { count };
    },
    findMany: async ({
      where,
      take,
      skip,
    }: {
      where: {
        userId: string;
        direction?: MockTransferDirection;
        status?: MockTransferStatus;
        createdAt?: { lt?: Date };
      };
      take?: number;
      skip?: number;
    }) => {
      return dbState.walletTransfers
        .filter((t) => {
          if (t.userId !== where.userId) return false;
          if (where.direction && t.direction !== where.direction) return false;
          if (where.status && t.status !== where.status) return false;
          if (
            where.createdAt?.lt &&
            !(t.createdAt.getTime() < where.createdAt.lt.getTime())
          ) {
            return false;
          }
          return true;
        })
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(skip ?? 0, (skip ?? 0) + (take ?? 50));
    },
  },
  market: {
    count: async ({
      where,
    }: {
      where?: { resolution?: null | { not: null } };
    } = {}) => {
      if (!where || where.resolution === undefined) {
        return dbState.markets.length;
      }
      if (where.resolution === null) {
        return dbState.markets.filter((m) => m.resolution === null).length;
      }
      return dbState.markets.filter((m) => m.resolution !== null).length;
    },
    findMany: async ({
      where,
      include,
    }: {
      where?: { resolution?: null | { not: null } };
      include?: { _count?: { select?: { orders?: boolean } } };
    } = {}) => {
      if (nextDbError) {
        const err = nextDbError;
        nextDbError = null;
        throw err;
      }
      return dbState.markets
        .filter((m) => {
          if (!where || where.resolution === undefined) return true;
          if (where.resolution === null) return m.resolution === null;
          return m.resolution !== null;
        })
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .map((m) => {
          if (!include?._count?.select?.orders) {
            return m;
          }
          const orders = dbState.orders.filter(
            (o) => o.marketId === m.id,
          ).length;
          return {
            ...m,
            _count: { orders },
          };
        });
    },
    findUnique: async ({ where }: { where: { id: string } }) => {
      const market = dbState.markets.find((m) => m.id === where.id);
      if (!market) return null;
      return {
        ...market,
        yesOrderbook: structuredClone(market.yesOrderbook),
        noOrderbook: structuredClone(market.noOrderbook),
      };
    },
    findUniqueOrThrow: async ({ where }: { where: { id: string } }) => {
      const market = dbState.markets.find((m) => m.id === where.id);
      if (!market) throw new Error("Market not found");
      return market;
    },
    create: async ({
      data,
    }: {
      data: {
        title: string;
        description: string;
        resolutionDescription: string;
        yesOrderbook: Record<string, unknown>;
        noOrderbook: Record<string, unknown>;
        totalQty: number;
        creatorId?: string | null;
      };
    }) => {
      const now = nextTimestamp();
      const market: MockMarket = {
        id: `market-${idCounter++}`,
        title: data.title,
        description: data.description,
        resolutionDescription: data.resolutionDescription,
        yesOrderbook: structuredClone(data.yesOrderbook),
        noOrderbook: structuredClone(data.noOrderbook),
        totalQty: data.totalQty,
        resolution: null,
        creatorId: data.creatorId ?? null,
        createdAt: now,
        updatedAt: now,
      };
      dbState.markets.push(market);
      return market;
    },
    update: async ({
      where,
      data,
    }: {
      where: { id: string };
      data: {
        yesOrderbook?: Record<string, unknown>;
        noOrderbook?: Record<string, unknown>;
        totalQty?: { increment?: number; decrement?: number } | number;
        resolution?: "Yes" | "No" | null;
      };
    }) => {
      const market = dbState.markets.find((m) => m.id === where.id);
      if (!market) throw new Error("Market not found");
      if (data.yesOrderbook !== undefined) {
        market.yesOrderbook = structuredClone(data.yesOrderbook);
      }
      if (data.noOrderbook !== undefined) {
        market.noOrderbook = structuredClone(data.noOrderbook);
      }
      if (typeof data.totalQty === "number") {
        market.totalQty = data.totalQty;
      } else if (data.totalQty?.increment !== undefined) {
        market.totalQty += data.totalQty.increment;
      } else if (data.totalQty?.decrement !== undefined) {
        market.totalQty -= data.totalQty.decrement;
      }
      if (data.resolution !== undefined) {
        market.resolution = data.resolution;
      }
      market.updatedAt = new Date();
      return market;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        id: string;
        resolution?: "Yes" | "No" | null;
        updatedAt?: Date;
        totalQty?: { gte: number };
      };
      data: {
        yesOrderbook?: Record<string, unknown>;
        noOrderbook?: Record<string, unknown>;
        totalQty?: BalanceMutation;
        resolution?: "Yes" | "No" | null;
      };
    }) => {
      if (nextMarketUpdateManyOverride) {
        const override = nextMarketUpdateManyOverride;
        nextMarketUpdateManyOverride = null;
        return override({ where, data });
      }
      const market = dbState.markets.find((m) => m.id === where.id);
      if (!market) return { count: 0 };
      if (
        where.resolution !== undefined &&
        market.resolution !== where.resolution
      ) {
        return { count: 0 };
      }
      if (
        where.updatedAt !== undefined &&
        market.updatedAt.getTime() !== where.updatedAt.getTime()
      ) {
        return { count: 0 };
      }
      if (
        where.totalQty?.gte !== undefined &&
        market.totalQty < where.totalQty.gte
      ) {
        return { count: 0 };
      }
      if (data.yesOrderbook !== undefined) {
        market.yesOrderbook = structuredClone(data.yesOrderbook);
      }
      if (data.noOrderbook !== undefined) {
        market.noOrderbook = structuredClone(data.noOrderbook);
      }
      if (data.totalQty !== undefined) {
        market.totalQty = applyBalanceMutation(market.totalQty, data.totalQty);
      }
      if (data.resolution !== undefined) {
        market.resolution = data.resolution;
      }
      market.updatedAt = new Date();
      return { count: 1 };
    },
  },
  position: {
    findUnique: async ({
      where,
    }: {
      where: {
        userId_marketId_type: {
          userId: string;
          marketId: string;
          type: "Yes" | "No";
        };
      };
    }) => {
      const key = where.userId_marketId_type;
      return (
        dbState.positions.find(
          (p) =>
            p.userId === key.userId &&
            p.marketId === key.marketId &&
            p.type === key.type,
        ) ?? null
      );
    },
    findUniqueOrThrow: async ({
      where,
    }: {
      where: {
        userId_marketId_type: {
          userId: string;
          marketId: string;
          type: "Yes" | "No";
        };
      };
    }) => {
      const key = where.userId_marketId_type;
      const pos = dbState.positions.find(
        (p) =>
          p.userId === key.userId &&
          p.marketId === key.marketId &&
          p.type === key.type,
      );
      if (!pos) throw new Error("Position not found");
      return pos;
    },
    upsert: async ({
      where,
      create,
      update,
    }: {
      where: {
        userId_marketId_type: {
          userId: string;
          marketId: string;
          type: "Yes" | "No";
        };
      };
      create: {
        userId: string;
        marketId: string;
        type: "Yes" | "No";
        qty: number;
        bonusCost?: number;
      };
      update: {
        qty: { increment: number };
        bonusCost?: { increment: number };
      };
    }) => {
      const key = where.userId_marketId_type;
      let existing = dbState.positions.find(
        (p) =>
          p.userId === key.userId &&
          p.marketId === key.marketId &&
          p.type === key.type,
      );
      if (!existing) {
        existing = {
          id: `pos-${idCounter++}`,
          userId: create.userId,
          marketId: create.marketId,
          type: create.type,
          qty: create.qty,
          bonusCost: create.bonusCost ?? 0,
        };
        dbState.positions.push(existing);
      } else {
        existing.qty += update.qty.increment;
        if (update.bonusCost?.increment !== undefined) {
          existing.bonusCost += update.bonusCost.increment;
        }
      }
      return existing;
    },
    update: async ({
      where,
      data,
    }: {
      where: { id: string };
      data: {
        qty?: BalanceMutation;
        bonusCost?: BalanceMutation;
      };
    }) => {
      const pos = dbState.positions.find((p) => p.id === where.id);
      if (!pos) throw new Error("Position not found");
      if (data.qty !== undefined) {
        pos.qty = applyBalanceMutation(pos.qty, data.qty);
      }
      if (data.bonusCost !== undefined) {
        pos.bonusCost = applyBalanceMutation(pos.bonusCost, data.bonusCost);
      }
      return pos;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        id?: string;
        userId?: string;
        marketId?: string;
        type?: "Yes" | "No";
        qty?: { gte: number } | number;
      };
      data: {
        qty?: BalanceMutation;
        bonusCost?: BalanceMutation;
      };
    }) => {
      const matches = dbState.positions.filter((p) => {
        if (where.id !== undefined && p.id !== where.id) return false;
        if (where.userId !== undefined && p.userId !== where.userId) return false;
        if (where.marketId !== undefined && p.marketId !== where.marketId) return false;
        if (where.type !== undefined && p.type !== where.type) return false;
        if (typeof where.qty === "number" && p.qty !== where.qty) return false;
        if (
          typeof where.qty === "object" &&
          where.qty.gte !== undefined &&
          p.qty < where.qty.gte
        ) {
          return false;
        }
        return true;
      });
      for (const pos of matches) {
        if (data.qty !== undefined) {
          pos.qty = applyBalanceMutation(pos.qty, data.qty);
        }
        if (data.bonusCost !== undefined) {
          pos.bonusCost = applyBalanceMutation(pos.bonusCost, data.bonusCost);
        }
      }
      return { count: matches.length };
    },
    findMany: async ({
      where,
      include,
    }: {
      where: { userId: string; marketId?: string; qty?: { gt: number } };
      include?: MarketIncludeOption;
    }) => {
      lastPositionInclude = include;
      return dbState.positions
        .filter((p) => {
          if (p.userId !== where.userId) return false;
          if (where.marketId && p.marketId !== where.marketId) return false;
          if (where.qty?.gt !== undefined && p.qty <= where.qty.gt) return false;
          return true;
        })
        .map((p) => ({
          ...p,
          market: pickMarketInclude(
            dbState.markets.find((m) => m.id === p.marketId) ?? null,
            include,
          ),
        }));
    },
  },
  orderHistory: {
    create: async ({
      data,
    }: {
      data: Omit<MockOrder, "id" | "createdAt" | "updatedAt"> & { id?: string };
    }) => {
      const now = nextTimestamp();
      const order: MockOrder = {
        id: data.id ?? `ord-${idCounter++}`,
        orderType: data.orderType,
        positionType: data.positionType,
        status: data.status,
        qty: data.qty,
        filledQty: data.filledQty,
        price: data.price,
        userId: data.userId,
        marketId: data.marketId,
        createdAt: now,
        updatedAt: now,
      };
      dbState.orders.push(order);
      return order;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { id: string | { in: string[] } };
      data: {
        filledQty?: { increment: number };
        status?: MockOrder["status"];
      };
    }) => {
      const ids = typeof where.id === "string" ? [where.id] : where.id.in;
      const matches = dbState.orders.filter((o) => ids.includes(o.id));
      for (const order of matches) {
        if (data.filledQty?.increment !== undefined) {
          order.filledQty += data.filledQty.increment;
        }
        if (data.status !== undefined) {
          order.status = data.status;
        }
        order.updatedAt = new Date();
      }
      return { count: matches.length };
    },
    findMany: async ({
      where,
      include,
      take,
      skip,
    }: {
      where: {
        userId: string;
        marketId?: string;
        orderType?: MockOrder["orderType"];
        status?:
          | MockOrder["status"]
          | { in?: MockOrder["status"][]; equals?: MockOrder["status"] };
      };
      include?: MarketIncludeOption;
      take?: number;
      skip?: number;
    }) => {
      lastOrderHistoryInclude = include;
      const filtered = dbState.orders
        .filter((o) => {
          if (o.userId !== where.userId) return false;
          if (where.marketId && o.marketId !== where.marketId) return false;
          if (where.orderType && o.orderType !== where.orderType) return false;
          if (where.status) {
            if (typeof where.status === "string") {
              if (o.status !== where.status) return false;
            } else if (where.status.in) {
              if (!where.status.in.includes(o.status)) return false;
            } else if (
              where.status.equals &&
              o.status !== where.status.equals
            ) {
              return false;
            }
          }
          return true;
        })
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(skip ?? 0, (skip ?? 0) + (take ?? 50));

      return filtered.map((o) => ({
        ...o,
        market: pickMarketInclude(
          dbState.markets.find((m) => m.id === o.marketId) ?? null,
          include,
        ),
      }));
    },
  },
};

const mockPrisma = {
  ...mockPrismaTables,
  $transaction: async <T>(
    fn: (tx: typeof mockPrismaTables) => Promise<T>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<T> => {
    lastTransactionOptions = options;
    const run = txQueue.then(async () => {
      const snapshot = cloneState(dbState);
      try {
        return await fn(mockPrismaTables);
      } catch (err) {
        dbState = snapshot;
        throw err;
      }
    });
    txQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  },
};

void mock.module("db", () => ({
  prisma: mockPrisma,
  TransferDirection: {
    DepositFromWallet: "DepositFromWallet",
    WithdrawToWallet: "WithdrawToWallet",
  },
  PositionType: { Yes: "Yes", No: "No" },
  OrderType: { Buy: "Buy", Sell: "Sell", Split: "Split", Merge: "Merge" },
  OrderStatus: {
    Open: "Open",
    Partial: "Partial",
    Filled: "Filled",
    Cancelled: "Cancelled",
  },
}));

void mock.module("@supabase/supabase-js", () => ({
  createClient: (url: string, key: string) => {
    lastSupabaseCreateClientArgs = [url, key];
    return {
      auth: {
        getUser: async (token?: string) => {
          supabaseGetUserCalls += 1;
          const entry = token ? authState.tokens[token] : undefined;
          if (entry?.delayMs && entry.delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, entry.delayMs));
          }
          if (!entry) {
            return { data: { user: null }, error: new Error("Invalid token") };
          }
          return { data: { user: entry.user }, error: entry.error };
        },
      },
    };
  },
}));

const { app, default: defaultApp, isCorsOriginAllowed } = await import("./index");
const { clearMiddlewareCaches } = await import("./middleware");
const {
  acquireOrderbookLock,
  getActiveOrderbookLockCount,
  isTransientTransactionError,
  withMarketOrderbookLock,
} = await import("./market-service");

function createFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.test-signature`;
}

describe("Backend API", () => {
  let server: Server;
  let baseUrl: string;
  const testAdminStatePath = path.join(
    os.tmpdir(),
    `pm-admin-state-${process.pid}-${Date.now()}.json`,
  );

  beforeAll(async () => {
    setAdminStateFilePath(testAdminStatePath);
    resetAdminState({ deleteFile: true });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address();
        if (addr && typeof addr === "object") {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    resetAdminState({ deleteFile: true });
    process.env.NODE_ENV = ORIGINAL_NODE_ENV;
    process.env.SUPABASE_SECRET_KEY = "test-secret-key";
    process.env.DATABASE_URL = "postgresql://user:pass@localhost:5432/test";
    delete process.env.SUPABASE_URL;
    delete process.env.CORS_ORIGIN;
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_URL;
    delete process.env.VERCEL_BRANCH_URL;
    delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
    delete process.env.ADMIN_SECRET;
    delete process.env.ALLOW_ADMIN_BOOTSTRAP;
    process.env.ADMIN_ADDRESSES = DEFAULT_TEST_ADMIN_ADDRESS;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  beforeEach(() => {
    process.env.NODE_ENV = "test";
    process.env.SUPABASE_SECRET_KEY = "test-secret-key";
    process.env.DATABASE_URL = "postgresql://user:pass@localhost:5432/test";
    delete process.env.SUPABASE_URL;
    delete process.env.CORS_ORIGIN;
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_URL;
    delete process.env.VERCEL_BRANCH_URL;
    delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
    process.env.ADMIN_ADDRESSES = DEFAULT_TEST_ADMIN_ADDRESS;
    delete process.env.ADMIN_SECRET;
    delete process.env.ALLOW_ADMIN_BOOTSTRAP;
    resetAdminState({ deleteFile: true });
    clearMiddlewareCaches();

    const now = new Date();
    idCounter = 10;
    rawQueries = [];
    supabaseGetUserCalls = 0;
    lastSupabaseCreateClientArgs = null;
    nextDbError = null;
    nextMarketUpdateManyOverride = null;
    userFindFirstCalls = 0;
    userFindUniqueCalls = 0;
    lastPositionInclude = undefined;
    lastOrderHistoryInclude = undefined;
    lastTransactionOptions = undefined;
    dbState = {
      users: [
        {
          id: "user-alice",
          address: "AliceWa11et1111111111111111111111111111111",
          username: null,
          tradeTokenBalance: 10000,
          bonusBalance: 10000,
          bonusGranted: true,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "user-bob",
          address: "BobWa11et111111111111111111111111111111111",
          username: null,
          tradeTokenBalance: 10000,
          bonusBalance: 10000,
          bonusGranted: true,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "user-admin",
          address: DEFAULT_TEST_ADMIN_ADDRESS,
          username: null,
          tradeTokenBalance: 50000,
          bonusBalance: 10000,
          bonusGranted: true,
          createdAt: now,
          updatedAt: now,
        },
      ],
      walletTransfers: [],
      markets: [
        {
          id: "market-open",
          title: "BTC > $100k?",
          description: "Bitcoin price check",
          resolutionDescription: "Coinbase spot",
          yesOrderbook: { bids: [], asks: [] },
          noOrderbook: { bids: [], asks: [] },
          totalQty: 0,
          resolution: null,
          creatorId: "user-alice",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "market-closed",
          title: "Resolved market",
          description: "Already settled",
          resolutionDescription: "Settled",
          yesOrderbook: { bids: [], asks: [] },
          noOrderbook: { bids: [], asks: [] },
          totalQty: 10,
          resolution: "Yes",
          creatorId: "user-alice",
          createdAt: now,
          updatedAt: now,
        },
      ],
      positions: [],
      orders: [],
    };

    authState.tokens = {
      "token-alice": {
        user: {
          id: "user-alice",
          user_metadata: {
            custom_claims: {
              address: "AliceWa11et1111111111111111111111111111111",
            },
          },
        },
        error: null,
      },
      "token-bob": {
        user: {
          id: "user-bob",
          identities: [
            {
              identity_data: {
                address: "BobWa11et111111111111111111111111111111111",
              },
            },
          ],
        },
        error: null,
      },
      "token-admin": {
        user: {
          id: "user-admin",
          user_metadata: {
            custom_claims: {
              address: DEFAULT_TEST_ADMIN_ADDRESS,
            },
          },
        },
        error: null,
      },
    };
  });

  async function api(
    endpointPath: string,
    options: {
      method?: string;
      token?: string;
      adminKey?: string;
      body?: unknown;
      rawBody?: string;
    } = {},
  ) {
    const headers: Record<string, string> = {};
    if (options.token) headers.Authorization = options.token;
    if (options.adminKey !== undefined) {
      headers["x-admin-key"] = options.adminKey;
    }
    if (options.body !== undefined || options.rawBody !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(`${baseUrl}${endpointPath}`, {
      method: options.method ?? "GET",
      headers,
      body:
        options.rawBody !== undefined
          ? options.rawBody
          : options.body !== undefined
            ? JSON.stringify(options.body)
            : undefined,
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json };
  }

  it("handles health, market listing/filtering, detail, orderbook, and removed routes as 404", async () => {
    const health = await api("/health");
    expect(health.status).toBe(200);
    expect(health.json).toEqual({ status: "ok" });

    const allMarkets = await api("/markets");
    expect(allMarkets.status).toBe(200);
    const listedMarkets = allMarkets.json.markets as Array<{
      id: string;
      orderCount: number;
    }>;
    expect(listedMarkets.length).toBe(2);
    expect(listedMarkets.map((m) => m.orderCount)).toEqual([0, 0]);

    const openOnly = await api("/markets?status=open");
    expect(openOnly.status).toBe(200);
    expect((openOnly.json.markets as Array<{ id: string }>).map((m) => m.id)).toEqual(["market-open"]);

    const resolvedOnly = await api("/markets?status=resolved");
    expect(resolvedOnly.status).toBe(200);
    expect((resolvedOnly.json.markets as Array<{ id: string }>).map((m) => m.id)).toEqual(["market-closed"]);

    expect((await api("/markets?status=pending")).status).toBe(400);

    const detail = await api("/markets/market-open");
    expect(detail.status).toBe(200);
    expect((detail.json.market as { id: string }).id).toBe("market-open");

    const book = await api("/markets/market-open/orderbook");
    expect(book.status).toBe(200);
    expect(book.json.yes).toEqual({ bids: [], asks: [], bestBid: null, bestAsk: null });

    expect((await api("/markets/does-not-exist")).status).toBe(404);
    expect((await api("/unknown-endpoint")).status).toBe(404);

    // Removed conversion & web admin routes are 404
    expect((await api("/convert", { method: "POST", token: "Bearer token-alice", body: { amount: 100 } })).status).toBe(404);
    expect((await api("/convert/to-tokens", { method: "POST", token: "Bearer token-alice", body: { amount: 100 } })).status).toBe(404);
    expect((await api("/convert/to-usdt", { method: "POST", token: "Bearer token-alice", body: { amount: 100 } })).status).toBe(404);
    expect((await api("/conversions", { token: "Bearer token-alice" })).status).toBe(404);
    expect((await api("/admin/state", { token: "Bearer token-admin" })).status).toBe(404);
    expect((await api("/admin/credit", { method: "POST", token: "Bearer token-admin", body: { amount: 1000 } })).status).toBe(404);
  });

  it("includes accurate per-market orderCount on GET /markets", async () => {
    const now = new Date();
    dbState.orders.push(
      {
        id: "ord-count-1",
        orderType: "Buy",
        positionType: "Yes",
        status: "Open",
        qty: 5,
        filledQty: 0,
        price: 55,
        userId: "user-alice",
        marketId: "market-open",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "ord-count-2",
        orderType: "Split",
        positionType: null,
        status: "Filled",
        qty: 3,
        filledQty: 3,
        price: 100,
        userId: "user-bob",
        marketId: "market-open",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "ord-count-3",
        orderType: "Sell",
        positionType: "No",
        status: "Filled",
        qty: 2,
        filledQty: 2,
        price: 40,
        userId: "user-bob",
        marketId: "market-closed",
        createdAt: now,
        updatedAt: now,
      },
    );

    const allMarkets = await api("/markets");
    expect(allMarkets.status).toBe(200);
    const byId = new Map(
      (allMarkets.json.markets as Array<{ id: string; orderCount: number }>).map(
        (m) => [m.id, m.orderCount],
      ),
    );
    expect(byId.get("market-open")).toBe(2);
    expect(byId.get("market-closed")).toBe(1);

    const openOnly = await api("/markets?status=open");
    expect(openOnly.status).toBe(200);
    expect(
      (openOnly.json.markets as Array<{ id: string; orderCount: number }>)[0]
        ?.orderCount,
    ).toBe(2);

    const resolvedOnly = await api("/markets?status=resolved");
    expect(resolvedOnly.status).toBe(200);
    expect(
      (resolvedOnly.json.markets as Array<{ id: string; orderCount: number }>)[0]
        ?.orderCount,
    ).toBe(1);
  });

  it("grants 100-token bonus once on first connect (new & existing users), never on disconnect/reconnect", async () => {
    expect((await api("/me")).status).toBe(401);
    expect((await api("/balance")).status).toBe(401);
    expect((await api("/balance", { token: "Bearer   " })).status).toBe(401);
    expect((await api("/balance", { token: "Bearer unknown-jwt" })).status).toBe(401);

    authState.tokens["no-wallet"] = {
      user: { id: "user-nowallet", user_metadata: {} },
      error: null,
    };
    expect((await api("/balance", { token: "Bearer no-wallet" })).status).toBe(403);

    // Pre-seeded user returns new UserProfile shape without usdtBalance
    const aliceMe = await api("/me", { token: "Bearer token-alice" });
    expect(aliceMe.status).toBe(200);
    expect(aliceMe.json).toEqual({
      id: "user-alice",
      address: "AliceWa11et1111111111111111111111111111111",
      username: null,
      tradeTokenBalance: 10000,
      bonusBalance: 10000,
      withdrawableBalance: 0,
      bonusGranted: true,
    });
    expect("usdtBalance" in aliceMe.json).toBe(false);

    // New user connects -> gets 10000 bonus once
    authState.tokens["new-charlie"] = {
      user: {
        id: "user-charlie",
        user_metadata: { custom_claims: { address: "CharlieWallet123" } },
      },
      error: null,
    };
    const charlieFirst = await api("/balance", { token: "Bearer new-charlie" });
    expect(charlieFirst.status).toBe(200);
    expect(charlieFirst.json).toEqual({
      id: "user-charlie",
      address: "CharlieWallet123",
      username: null,
      tradeTokenBalance: 10000,
      bonusBalance: 10000,
      withdrawableBalance: 0,
      bonusGranted: true,
    });

    // Disconnect & reconnect (same user or new Supabase session with same wallet address) NEVER grants a second bonus
    const charlieSecond = await api("/me", { token: "Bearer new-charlie" });
    expect(charlieSecond.status).toBe(200);
    expect(charlieSecond.json).toEqual(charlieFirst.json);

    authState.tokens["charlie-reconnected"] = {
      user: {
        id: "user-charlie-session-2",
        user_metadata: { custom_claims: { address: "CharlieWallet123" } },
      },
      error: null,
    };
    const charlieReconnect = await api("/me", {
      token: "Bearer charlie-reconnected",
    });
    expect(charlieReconnect.status).toBe(200);
    expect(charlieReconnect.json).toEqual(charlieFirst.json);

    // Existing pre-migration user with bonusGranted=false receives +10000 atomically once even under concurrent connects
    const now = new Date();
    dbState.users.push({
      id: "user-legacy",
      address: "LegacyWallet999",
      username: null,
      tradeTokenBalance: 500,
      bonusBalance: 0,
      bonusGranted: false,
      createdAt: now,
      updatedAt: now,
    });
    authState.tokens["token-legacy"] = {
      user: {
        id: "user-legacy",
        user_metadata: { custom_claims: { address: "LegacyWallet999" } },
      },
      error: null,
    };
    const [legacyA, legacyB] = await Promise.all([
      api("/me", { token: "Bearer token-legacy" }),
      api("/balance", { token: "Bearer token-legacy" }),
    ]);
    expect(legacyA.status).toBe(200);
    expect(legacyB.status).toBe(200);
    expect(legacyA.json).toEqual({
      id: "user-legacy",
      address: "LegacyWallet999",
      username: null,
      tradeTokenBalance: 10500,
      bonusBalance: 10000,
      withdrawableBalance: 500,
      bonusGranted: true,
    });
    expect(legacyB.json).toEqual(legacyA.json);

    const badJson = await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      rawBody: "{not-valid-json",
    });
    expect(badJson.status).toBe(400);
  });

  it("allows CORS preflight OPTIONS /me for PATCH with Authorization and Content-Type headers", async () => {
    const preflight = await fetch(`${baseUrl}/me`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5173",
        "Access-Control-Request-Method": "PATCH",
        "Access-Control-Request-Headers": "authorization,content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:5173",
    );
    const allowedMethods = (
      preflight.headers.get("access-control-allow-methods") ?? ""
    )
      .split(",")
      .map((m) => m.trim().toUpperCase());
    expect(allowedMethods).toContain("PATCH");

    const allowedHeaders = (
      preflight.headers.get("access-control-allow-headers") ?? ""
    )
      .split(",")
      .map((h) => h.trim().toLowerCase());
    expect(allowedHeaders).toContain("authorization");
    expect(allowedHeaders).toContain("content-type");

    const corsPatch = await fetch(`${baseUrl}/me`, {
      method: "PATCH",
      headers: {
        Origin: "http://localhost:5173",
        Authorization: "Bearer token-alice",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ username: "cors_alice" }),
    });
    expect(corsPatch.status).toBe(200);
    expect(corsPatch.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:5173",
    );
    expect(((await corsPatch.json()) as { username: string | null }).username).toBe(
      "cors_alice",
    );

    const corsBadJson = await fetch(`${baseUrl}/me`, {
      method: "PATCH",
      headers: {
        Origin: "http://localhost:5173",
        Authorization: "Bearer token-alice",
        "Content-Type": "application/json",
      },
      body: "{bad-json",
    });
    expect(corsBadJson.status).toBe(400);
    expect(corsBadJson.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:5173",
    );
  });

  it("supports PATCH /me username setting, trimming, unicode, clearing, validation, auth checks, and GET /me persistence", async () => {
    expect(
      (await api("/me", { method: "PATCH", body: { username: "alice" } })).status,
    ).toBe(401);
    expect(
      (
        await api("/me", {
          method: "PATCH",
          token: "Bearer unknown-jwt",
          body: { username: "alice" },
        })
      ).status,
    ).toBe(401);

    // Reject missing JSON body cleanly as 400
    expect(
      (
        await api("/me", {
          method: "PATCH",
          token: "Bearer token-alice",
        })
      ).status,
    ).toBe(400);

    // Set and trim username
    const setRes = await api("/me", {
      method: "PATCH",
      token: "Bearer token-alice",
      body: { username: "  alice_trader  " },
    });
    expect(setRes.status).toBe(200);
    expect(setRes.json).toEqual({
      id: "user-alice",
      address: "AliceWa11et1111111111111111111111111111111",
      username: "alice_trader",
      tradeTokenBalance: 10000,
      bonusBalance: 10000,
      withdrawableBalance: 0,
      bonusGranted: true,
    });

    // GET /me, GET /balance, and wallet reconnect (new Supabase session for same address) preserve username
    const getMe = await api("/me", { token: "Bearer token-alice" });
    expect(getMe.status).toBe(200);
    expect(getMe.json.username).toBe("alice_trader");

    const getBalance = await api("/balance", { token: "Bearer token-alice" });
    expect(getBalance.status).toBe(200);
    expect(getBalance.json.username).toBe("alice_trader");

    authState.tokens["token-alice-reconnect"] = {
      user: {
        id: "user-alice-session-2",
        user_metadata: {
          custom_claims: {
            address: "AliceWa11et1111111111111111111111111111111",
          },
        },
      },
      error: null,
    };
    const reconnectMe = await api("/me", {
      token: "Bearer token-alice-reconnect",
    });
    expect(reconnectMe.status).toBe(200);
    expect(reconnectMe.json.username).toBe("alice_trader");

    // Reject invalid payloads while preserving existing username
    const invalidBodies: unknown[] = [
      {},
      [],
      { username: 123 },
      { username: true },
      { username: {} },
      { username: "a".repeat(33) },
      { username: "é".repeat(33) },
      { username: "alice\nbob" },
      { username: "alice\r" },
      { username: "alice\t" },
      { username: "\n" },
      { username: "alice\u0000" },
      { username: "alice\u007F" },
    ];
    for (const body of invalidBodies) {
      const bad = await api("/me", {
        method: "PATCH",
        token: "Bearer token-alice",
        body,
      });
      expect(bad.status).toBe(400);
    }

    const stillSet = await api("/me", { token: "Bearer token-alice" });
    expect(stillSet.status).toBe(200);
    expect(stillSet.json.username).toBe("alice_trader");

    // Unicode and exactly 32 trimmed characters are accepted and persisted
    const unicodeName = "alice_αβγ_🚀";
    const unicodeRes = await api("/me", {
      method: "PATCH",
      token: "Bearer token-alice",
      body: { username: `  ${unicodeName}  ` },
    });
    expect(unicodeRes.status).toBe(200);
    expect(unicodeRes.json.username).toBe(unicodeName);
    expect((await api("/me", { token: "Bearer token-alice" })).json.username).toBe(
      unicodeName,
    );

    const unicodeMax = "é".repeat(32);
    const unicodeMaxRes = await api("/me", {
      method: "PATCH",
      token: "Bearer token-alice",
      body: { username: unicodeMax },
    });
    expect(unicodeMaxRes.status).toBe(200);
    expect(unicodeMaxRes.json.username).toBe(unicodeMax);

    // Exactly 32 trimmed ASCII characters is accepted
    const maxLen = "x".repeat(32);
    const maxRes = await api("/me", {
      method: "PATCH",
      token: "Bearer token-alice",
      body: { username: `  ${maxLen}  ` },
    });
    expect(maxRes.status).toBe(200);
    expect(maxRes.json.username).toBe(maxLen);

    // Clear with empty string "" and whitespace-only string
    const clearEmpty = await api("/me", {
      method: "PATCH",
      token: "Bearer token-alice",
      body: { username: "" },
    });
    expect(clearEmpty.status).toBe(200);
    expect(clearEmpty.json.username).toBeNull();
    expect((await api("/me", { token: "Bearer token-alice" })).json.username).toBeNull();

    await api("/me", {
      method: "PATCH",
      token: "Bearer token-alice",
      body: { username: "temp_name" },
    });
    const clearSpaces = await api("/me", {
      method: "PATCH",
      token: "Bearer token-alice",
      body: { username: "   " },
    });
    expect(clearSpaces.status).toBe(200);
    expect(clearSpaces.json.username).toBeNull();

    // Clear with explicit null
    await api("/me", {
      method: "PATCH",
      token: "Bearer token-alice",
      body: { username: "temp_name_2" },
    });
    const clearNull = await api("/me", {
      method: "PATCH",
      token: "Bearer token-alice",
      body: { username: null },
    });
    expect(clearNull.status).toBe(200);
    expect(clearNull.json.username).toBeNull();
    expect((await api("/me", { token: "Bearer token-alice" })).json.username).toBeNull();
  });

  it("supports strictly USDT-only /wallet/add, /wallet/send anytime, /wallet/transfers filtering, and blocks bonus withdrawal", async () => {
    // Attempting to withdraw 10000 bonus immediately fails
    const withdrawBonus = await api("/wallet/send", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 100 },
    });
    expect(withdrawBonus.status).toBe(400);
    expect(String(withdrawBonus.json.error)).toBe(
      "Insufficient withdrawable balance; bonus trading tokens cannot be transferred to wallet (only profits and added USDT)",
    );

    // Non-USDT assets rejected strictly on /wallet/add and /wallet/send
    for (const badAsset of ["USDC", "SOL", "ETH", "usdt", "", null, 123]) {
      const addBad = await api("/wallet/add", {
        method: "POST",
        token: "Bearer token-alice",
        body: { amount: 1000, asset: badAsset },
      });
      expect(addBad.status).toBe(400);
      expect(String(addBad.json.error)).toBe(
        "Only USDT is supported; other assets cannot be added as trading tokens",
      );

      const sendBad = await api("/wallet/send", {
        method: "POST",
        token: "Bearer token-alice",
        body: { amount: 100, asset: badAsset },
      });
      expect(sendBad.status).toBe(400);
      expect(String(sendBad.json.error)).toBe(
        "Only USDT is supported; other assets cannot be added as trading tokens",
      );
    }

    // Invalid amounts rejected
    for (const amount of [0, -100, 12.5, "100", null, MAX_POSTGRES_INT32 + 1]) {
      expect(
        (await api("/wallet/add", {
          method: "POST",
          token: "Bearer token-alice",
          body: { amount, asset: "USDT" },
        })).status,
      ).toBe(400);
    }

    // Add 4000 USDT (explicit asset: "USDT") -> 1:1 tradeTokenBalance, bonusBalance unchanged, 100% withdrawable
    const add1 = await api("/wallet/add", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 4000, asset: "USDT" },
    });
    expect(add1.status).toBe(200);
    expect(add1.json.direction).toBe("DepositFromWallet");
    expect(add1.json.asset).toBe("USDT");
    expect(add1.json.amount).toBe(4000);
    expect(add1.json.transfer).toMatchObject({
      userId: "user-alice",
      direction: "DepositFromWallet",
      asset: "USDT",
      amount: 4000,
      walletAddress: "AliceWa11et1111111111111111111111111111111",
    });
    expect(add1.json.updatedUser).toEqual({
      id: "user-alice",
      address: "AliceWa11et1111111111111111111111111111111",
      username: null,
      tradeTokenBalance: 14000,
      bonusBalance: 10000,
      withdrawableBalance: 4000,
      bonusGranted: true,
    });

    // Add 2500 USDT with omitted asset (defaults to "USDT")
    const add2 = await api("/wallet/add", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 2500 },
    });
    expect(add2.status).toBe(200);
    expect(add2.json.updatedUser).toMatchObject({
      tradeTokenBalance: 16500,
      bonusBalance: 10000,
      withdrawableBalance: 6500,
    });

    // Open a bet on an open market (bonusBalance is spent first!)
    const splitRes = await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 10 }, // 1000 cents -> bonusBalance becomes 9000
    });
    expect(splitRes.status).toBe(200);
    expect(splitRes.json.updatedUser).toMatchObject({
      tradeTokenBalance: 15500,
      bonusBalance: 9000,
      withdrawableBalance: 6500,
    });

    // Send 1500 USDT back to connected wallet DURING an open market (toAddress omitted -> defaults to req.user.address)
    const send1 = await api("/wallet/send", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 1500, asset: "USDT" },
    });
    expect(send1.status).toBe(200);
    expect(send1.json.direction).toBe("WithdrawToWallet");
    expect(send1.json.asset).toBe("USDT");
    expect(send1.json.amount).toBe(1500);
    expect(send1.json.transfer).toMatchObject({
      userId: "user-alice",
      direction: "WithdrawToWallet",
      asset: "USDT",
      amount: 1500,
      walletAddress: "AliceWa11et1111111111111111111111111111111",
    });
    expect(send1.json.updatedUser).toMatchObject({
      tradeTokenBalance: 14000,
      bonusBalance: 9000,
      withdrawableBalance: 5000,
    });
    // Verify FOR UPDATE lock query was executed
    expect(
      rawQueries.some((q) => q.includes('"User"') && q.includes("FOR UPDATE")),
    ).toBe(true);

    // Send remaining 5000 to custom destination Solana address
    const send2 = await api("/wallet/send", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 5000, toAddress: "ExternalDestWallet111" },
    });
    expect(send2.status).toBe(200);
    expect(send2.json.transfer).toMatchObject({
      walletAddress: "ExternalDestWallet111",
    });
    expect(send2.json.updatedUser).toMatchObject({
      tradeTokenBalance: 9000,
      bonusBalance: 9000,
      withdrawableBalance: 0,
    });

    // Any further withdrawal fails
    expect(
      (await api("/wallet/send", {
        method: "POST",
        token: "Bearer token-alice",
        body: { amount: 1 },
      })).status,
    ).toBe(400);

    // Bob adds USDT to verify per-user transfer isolation
    await api("/wallet/add", {
      method: "POST",
      token: "Bearer token-bob",
      body: { amount: 1000 },
    });

    // GET /wallet/transfers
    const allTransfers = await api("/wallet/transfers", {
      token: "Bearer token-alice",
    });
    expect(allTransfers.status).toBe(200);
    const aliceList = allTransfers.json.transfers as MockWalletTransfer[];
    expect(aliceList).toHaveLength(4);
    expect(aliceList.every((t) => t.userId === "user-alice")).toBe(true);
    expect(aliceList.map((t) => t.amount)).toEqual([5000, 1500, 2500, 4000]);
    expect(allTransfers.json.pagination).toEqual({ limit: 50, offset: 0 });

    const depositsOnly = await api(
      "/wallet/transfers?direction=DepositFromWallet&limit=1&offset=1",
      { token: "Bearer token-alice" },
    );
    expect(depositsOnly.status).toBe(200);
    expect(
      (depositsOnly.json.transfers as MockWalletTransfer[]).map((t) => t.amount),
    ).toEqual([4000]);

    const withdrawalsOnly = await api(
      "/wallet/transfers?direction=WithdrawToWallet",
      { token: "Bearer token-alice" },
    );
    expect(withdrawalsOnly.status).toBe(200);
    expect(
      (withdrawalsOnly.json.transfers as MockWalletTransfer[]).map((t) => t.amount),
    ).toEqual([5000, 1500]);

    // Invalid query params rejected
    expect((await api("/wallet/transfers?direction=bogus", { token: "Bearer token-alice" })).status).toBe(400);
    expect((await api("/wallet/transfers?limit=0", { token: "Bearer token-alice" })).status).toBe(400);
    expect((await api("/wallet/transfers?limit=101", { token: "Bearer token-alice" })).status).toBe(400);
    expect((await api("/wallet/transfers?offset=-1", { token: "Bearer token-alice" })).status).toBe(400);

    // Int32 overflow check on /wallet/add
    dbState.users[0]!.tradeTokenBalance = MAX_POSTGRES_INT32;
    const overflowAdd = await api("/wallet/add", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 1 },
    });
    expect(overflowAdd.status).toBe(400);
    expect(String(overflowAdd.json.error)).toContain("maximum integer limit");
  });

  it("prevents concurrent withdrawal race condition on POST /wallet/send", async () => {
    await api("/wallet/add", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 3000 },
    });

    const [w1, w2] = await Promise.all([
      api("/wallet/send", {
        method: "POST",
        token: "Bearer token-alice",
        body: { amount: 2000 },
      }),
      api("/wallet/send", {
        method: "POST",
        token: "Bearer token-alice",
        body: { amount: 2000 },
      }),
    ]);

    expect([w1.status, w2.status].sort()).toEqual([200, 400]);
    expect(dbState.users[0]?.tradeTokenBalance).toBe(11000);
    expect(dbState.users[0]?.bonusBalance).toBe(10000);
    expect(
      dbState.walletTransfers.filter(
        (t) => t.userId === "user-alice" && t.direction === "WithdrawToWallet",
      ),
    ).toHaveLength(1);
  });

  it("blocks bonus laundering via buy+cancel, split+merge, split+redeem, and break-even buy+sell", async () => {
    // 1. Buy + Cancel (full resting bid) -> restores bonusBalance, withdrawableBalance stays 0
    const restingBuy = await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 50, price: 60, type: "Yes" },
    });
    expect(restingBuy.status).toBe(200);
    expect(restingBuy.json.updatedUser).toMatchObject({
      tradeTokenBalance: 7000,
      bonusBalance: 7000,
      withdrawableBalance: 0,
    });
    const bidOrderId = (restingBuy.json.orderHistory as MockOrder).id;

    const cancelBid = await api("/cancel", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", orderId: bidOrderId },
    });
    expect(cancelBid.status).toBe(200);
    expect(cancelBid.json.refundedTokens).toBe(3000);
    expect(cancelBid.json.updatedUser).toMatchObject({
      tradeTokenBalance: 10000,
      bonusBalance: 10000,
      withdrawableBalance: 0,
    });

    // 2. Split + Merge -> restores bonusBalance (5000 + 5000 = 10000), withdrawableBalance stays 0
    const splitRes = await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 100 }, // 10000 cents
    });
    expect(splitRes.status).toBe(200);
    expect(splitRes.json.yesPosition).toMatchObject({ qty: 100, bonusCost: 5000 });
    expect(splitRes.json.noPosition).toMatchObject({ qty: 100, bonusCost: 5000 });
    expect(splitRes.json.updatedUser).toMatchObject({
      tradeTokenBalance: 0,
      bonusBalance: 0,
      withdrawableBalance: 0,
    });

    const mergeRes = await api("/merge", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 100 },
    });
    expect(mergeRes.status).toBe(200);
    expect(mergeRes.json.updatedUser).toMatchObject({
      tradeTokenBalance: 10000,
      bonusBalance: 10000,
      withdrawableBalance: 0,
    });

    // 3. Break-even Buy + Sell (both taker sell into resting bid AND maker resting ask filled by buyer)
    // Bob splits 50 pairs (Yes.bonusCost=2500, No.bonusCost=2500), sells 50 Yes @ 50 (rests as ask with bonusCost=2500)
    await api("/split", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 50 },
    });
    const bobAsk = await api("/sell", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 50, price: 50, type: "Yes" },
    });
    expect(bobAsk.status).toBe(200);

    // Alice places Buy 50 Yes @ 70 -> fills Bob's ask @ 50 (actualCost 2500, price improvement refund 1000 -> bonusBalance!)
    const aliceBuy = await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 50, price: 70, type: "Yes" },
    });
    expect(aliceBuy.status).toBe(200);
    expect(aliceBuy.json.actualCost).toBe(2500);
    expect(aliceBuy.json.refund).toBe(1000);
    expect(aliceBuy.json.position).toMatchObject({ qty: 50, bonusCost: 2500 });
    expect(aliceBuy.json.updatedUser).toMatchObject({
      tradeTokenBalance: 7500,
      bonusBalance: 7500,
      withdrawableBalance: 0,
    });
    // Bob's resting ask was break-even (2500 proceeds == 2500 bonusCost), so Bob's withdrawableBalance stays 0!
    expect(dbState.users[1]).toMatchObject({
      tradeTokenBalance: 7500,
      bonusBalance: 7500,
    });

    // Now Bob places a bid for 50 Yes @ 50, and Alice sells her 50 Yes @ 50 (break-even taker sell)
    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 50, price: 50, type: "Yes" },
    });
    const aliceBreakEvenSell = await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 50, price: 50, type: "Yes" },
    });
    expect(aliceBreakEvenSell.status).toBe(200);
    expect(aliceBreakEvenSell.json.updatedUser).toMatchObject({
      tradeTokenBalance: 10000,
      bonusBalance: 10000,
      withdrawableBalance: 0,
    });

    // Still cannot withdraw anything
    expect(
      (await api("/wallet/send", {
        method: "POST",
        token: "Bearer token-alice",
        body: { amount: 1 },
      })).status,
    ).toBe(400);

    // 4. Split + hold both sides + Resolve + Redeem -> CANNOT launder 50% of bonus!
    const split2 = await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 100 },
    });
    expect(split2.status).toBe(200);

    await api(`/markets/market-open/resolve`, {
      method: "POST",
      token: "Bearer token-admin",
      body: { resolution: "Yes" },
    });

    const redeemPaired = await api("/redeem", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open" },
    });
    expect(redeemPaired.status).toBe(200);
    expect(redeemPaired.json.payout).toBe(10000);
    expect(redeemPaired.json.updatedUser).toEqual({
      id: "user-alice",
      address: "AliceWa11et1111111111111111111111111111111",
      username: null,
      tradeTokenBalance: 10000,
      bonusBalance: 10000,
      withdrawableBalance: 0,
      bonusGranted: true,
    });
  });

  it("allows withdrawing exact profit after winning /redeem and profitable /sell, and preserves added USDT if bonus bet loses", async () => {
    // Part A: Profitable /sell (taker sell AND maker resting ask filled)
    const m1 = (
      await api("/markets", {
        method: "POST",
        token: "Bearer token-admin",
        body: { name: "Profit Sell Market", description: "Test sell profit" },
      })
    ).json.market as MockMarket;

    // Bob deposits 10000 extra USDT so he has liquidity to trade against Alice
    await api("/wallet/add", {
      method: "POST",
      token: "Bearer token-bob",
      body: { amount: 10000 },
    });
    await api("/split", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m1.id, amount: 100 },
    });
    // Bob sells 100 Yes @ 40 (Bob's bonusCost was 5000, sells for 4000 -> no profit for Bob)
    await api("/sell", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m1.id, amount: 100, price: 40, type: "Yes" },
    });

    // Alice buys 100 Yes @ 40 using 4000 bonus (T=6000, B=6000, W=0; Yes.bonusCost=4000)
    await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m1.id, amount: 100, price: 40, type: "Yes" },
    });
    expect(dbState.users[0]).toMatchObject({
      tradeTokenBalance: 6000,
      bonusBalance: 6000,
    });

    // Bob bids 50 Yes @ 65, Alice sells 50 Yes @ 65 -> proceeds 3250, bonusCost 2000 -> profit 1250!
    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m1.id, amount: 50, price: 65, type: "Yes" },
    });
    const aliceSellProfit = await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m1.id, amount: 50, price: 65, type: "Yes" },
    });
    expect(aliceSellProfit.status).toBe(200);
    expect(aliceSellProfit.json.updatedUser).toMatchObject({
      tradeTokenBalance: 9250,
      bonusBalance: 8000,
      withdrawableBalance: 1250,
    });

    // Alice withdraws her exact 1250 profit via /wallet/send
    const withdrawSellProfit = await api("/wallet/send", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 1250 },
    });
    expect(withdrawSellProfit.status).toBe(200);
    expect(withdrawSellProfit.json.updatedUser).toMatchObject({
      tradeTokenBalance: 8000,
      bonusBalance: 8000,
      withdrawableBalance: 0,
    });

    // Part B: Alice holds remaining 50 Yes (bonusCost 2000) -> market resolves Yes -> /redeem gives 5000 payout (profit 3000!)
    await api(`/markets/${m1.id}/resolve`, {
      method: "POST",
      token: "Bearer token-admin",
      body: { resolution: "Yes" },
    });
    const aliceRedeem = await api("/redeem", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m1.id },
    });
    expect(aliceRedeem.status).toBe(200);
    expect(aliceRedeem.json.payout).toBe(5000);
    expect(aliceRedeem.json.updatedUser).toMatchObject({
      tradeTokenBalance: 13000,
      bonusBalance: 10000,
      withdrawableBalance: 3000,
    });

    // Withdraw exact 3000 profit; trying 3001 fails
    expect(
      (await api("/wallet/send", {
        method: "POST",
        token: "Bearer token-alice",
        body: { amount: 3001 },
      })).status,
    ).toBe(400);
    const withdrawRedeemProfit = await api("/wallet/send", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 3000 },
    });
    expect(withdrawRedeemProfit.status).toBe(200);
    expect(withdrawRedeemProfit.json.updatedUser).toMatchObject({
      tradeTokenBalance: 10000,
      bonusBalance: 10000,
      withdrawableBalance: 0,
    });

    // Part C: Losing a bonus bet does NOT consume separately added user USDT!
    const m2 = (
      await api("/markets", {
        method: "POST",
        token: "Bearer token-admin",
        body: { name: "Loss Isolation Market", description: "Test losing bonus" },
      })
    ).json.market as MockMarket;

    // Alice adds 5000 USDT -> T=15000, B=10000, W=5000
    await api("/wallet/add", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 5000 },
    });

    // Bob splits 200 pairs and sells 200 Yes @ 50 (10000 cents)
    await api("/wallet/add", {
      method: "POST",
      token: "Bearer token-bob",
      body: { amount: 20000 },
    });
    await api("/split", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m2.id, amount: 200 },
    });
    await api("/sell", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m2.id, amount: 200, price: 50, type: "Yes" },
    });

    // Alice buys 200 Yes @ 50 (10000 cents) -> bonusBalance spent FIRST (T=5000, B=0, W=5000!)
    const aliceLosingBuy = await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m2.id, amount: 200, price: 50, type: "Yes" },
    });
    expect(aliceLosingBuy.status).toBe(200);
    expect(aliceLosingBuy.json.updatedUser).toMatchObject({
      tradeTokenBalance: 5000,
      bonusBalance: 0,
      withdrawableBalance: 5000,
    });

    // Market resolves No -> Alice's Yes bet loses completely
    await api(`/markets/${m2.id}/resolve`, {
      method: "POST",
      token: "Bearer token-admin",
      body: { resolution: "No" },
    });

    // Alice can STILL withdraw all 5000 of her added USDT!
    const withdrawAddedUsdt = await api("/wallet/send", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 5000 },
    });
    expect(withdrawAddedUsdt.status).toBe(200);
    expect(withdrawAddedUsdt.json.updatedUser).toEqual({
      id: "user-alice",
      address: "AliceWa11et1111111111111111111111111111111",
      username: null,
      tradeTokenBalance: 0,
      bonusBalance: 0,
      withdrawableBalance: 0,
      bonusGranted: true,
    });
  });

  it("validates split/merge bounds, buy/sell price bounds (1..99), self-trade rollback, and resolve bonus restoration", async () => {
    const initialTokens = totalUserTradeTokens();

    // Invalid split/merge inputs
    expect(
      (await api("/split", {
        method: "POST",
        token: "Bearer token-alice",
        body: { marketId: "market-open", amount: -3 },
      })).status,
    ).toBe(400);
    expect(
      (await api("/split", {
        method: "POST",
        token: "Bearer token-alice",
        body: { marketId: "market-open", amount: 1.5 },
      })).status,
    ).toBe(400);
    expect(
      (await api("/split", {
        method: "POST",
        token: "Bearer token-alice",
        body: { marketId: "market-open", amount: 30_000_000 },
      })).status,
    ).toBe(400);
    expect(
      (await api("/split", {
        method: "POST",
        token: "Bearer token-alice",
        body: { marketId: "market-closed", amount: 5 },
      })).status,
    ).toBe(400);
    expect(
      (await api("/split", {
        method: "POST",
        token: "Bearer token-alice",
        body: { marketId: "market-open", amount: 101 },
      })).status,
    ).toBe(400);

    // Price boundary checks
    expect(
      (await api("/buy", {
        method: "POST",
        token: "Bearer token-bob",
        body: { marketId: "market-open", amount: 5, price: 0 },
      })).status,
    ).toBe(400);
    expect(
      (await api("/buy", {
        method: "POST",
        token: "Bearer token-bob",
        body: { marketId: "market-open", amount: 5, price: 100 },
      })).status,
    ).toBe(400);
    expect(
      (await api("/buy", {
        method: "POST",
        token: "Bearer token-bob",
        body: { marketId: "market-open", amount: 50_000_000, price: 50 },
      })).status,
    ).toBe(400);

    // Alice splits 10 pairs -> 10 Yes (bonusCost 500), 10 No (bonusCost 500)
    await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 10 },
    });

    // Alice places resting Sell 6 Yes @ 60 (bonusCost = 300 on ask, 200 left on 4 Yes)
    const sellAsk = await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 6, price: 60, type: "Yes" },
    });
    expect(sellAsk.status).toBe(200);
    expect(sellAsk.json.updatedPosition).toMatchObject({
      qty: 4,
      bonusCost: 200,
    });
    const aliceAskId = (sellAsk.json.orderHistory as MockOrder).id;

    // Self-trade rejected and rolls back balances cleanly
    const selfTrade = await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 2, price: 65, type: "Yes" },
    });
    expect(selfTrade.status).toBe(400);
    expect(dbState.users[0]?.tradeTokenBalance).toBe(9000);
    expect(dbState.users[0]?.bonusBalance).toBe(9000);

    // Cancel and re-check ask restoration: Alice cancels 6 Yes @ 60 -> restores 6 Yes + bonusCost 300 (= 500 total)
    const cancelAliceAsk = await api("/cancel", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", orderId: aliceAskId },
    });
    expect(cancelAliceAsk.status).toBe(200);
    expect(cancelAliceAsk.json.restoredShares).toBe(6);
    expect(
      dbState.positions.find(
        (p) => p.userId === "user-alice" && p.marketId === "market-open" && p.type === "Yes",
      ),
    ).toMatchObject({ qty: 10, bonusCost: 500 });

    // Re-place resting Sell 6 Yes @ 60 for resolve test
    await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 6, price: 60, type: "Yes" },
    });

    // Bob places resting Bid 5 No @ 30 (150 bonusEscrowed)
    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 5, price: 30, type: "No" },
    });

    // Non-admin Bob cannot create market
    expect(
      (await api("/markets", {
        method: "POST",
        token: "Bearer token-bob",
        body: { name: "Denied", description: "Denied" },
      })).status,
    ).toBe(403);

    // Non-creator, non-admin Bob cannot resolve market-open
    expect(
      (await api("/markets/market-open/resolve", {
        method: "POST",
        token: "Bearer token-bob",
        body: { resolution: "Yes" },
      })).status,
    ).toBe(403);

    // Admin resolves market-open -> restores Alice's 6 Yes (bonusCost +300 -> 500) & Bob's 150 tokens + bonusBalance!
    const resolveRes = await api("/markets/market-open/resolve", {
      method: "POST",
      token: "Bearer token-admin",
      body: { resolution: "Yes" },
    });
    expect(resolveRes.status).toBe(200);
    expect(resolveRes.json.cancelledOrdersCount).toBe(2);
    expect(dbState.users[1]).toMatchObject({
      tradeTokenBalance: 10000,
      bonusBalance: 10000,
    });

    // Alice redeems her 10 Yes (bonusCost 500 + No bonusCost 500 = 1000 -> payout 1000, bonusRecovered 1000!)
    const aliceRedeem = await api("/redeem", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open" },
    });
    expect(aliceRedeem.status).toBe(200);
    expect(aliceRedeem.json.updatedUser).toMatchObject({
      tradeTokenBalance: 10000,
      bonusBalance: 10000,
      withdrawableBalance: 0,
    });
    expect(totalUserTradeTokens()).toBe(initialTokens);
  });

  it("prevents concurrent double-spend and double-fill race conditions", async () => {
    await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 5 },
    });
    await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 5, price: 50, type: "Yes" },
    });

    // Give Bob only 300 trade tokens (300 bonus) so he can afford at most one 5-share order (250 cents)
    dbState.users[1]!.tradeTokenBalance = 300;
    dbState.users[1]!.bonusBalance = 300;

    const [r1, r2] = await Promise.all([
      api("/buy", {
        method: "POST",
        token: "Bearer token-bob",
        body: { marketId: "market-open", amount: 5, price: 50, type: "Yes" },
      }),
      api("/buy", {
        method: "POST",
        token: "Bearer token-bob",
        body: { marketId: "market-open", amount: 5, price: 50, type: "Yes" },
      }),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([200, 400]);
    expect(dbState.users[1]?.tradeTokenBalance).toBe(50);
    expect(dbState.users[1]?.bonusBalance).toBe(50);

    // Check positions and history endpoints
    const posRes = await api("/position?marketId=market-open", {
      token: "Bearer token-bob",
    });
    expect(posRes.status).toBe(200);
    expect((posRes.json.positions as MockPosition[])[0]).toMatchObject({
      qty: 5,
      bonusCost: 250,
    });

    const histGet = await api("/history?limit=10&offset=0", {
      token: "Bearer token-bob",
    });
    expect(histGet.status).toBe(200);
    expect((histGet.json.orders as MockOrder[]).length).toBe(1);

    const histPost = await api("/history", {
      method: "POST",
      token: "Bearer token-alice",
      body: { orderType: "Split" },
    });
    expect(histPost.status).toBe(200);
    expect((histPost.json.orders as MockOrder[]).length).toBe(1);
  });

  it("tracks bonus across partial resting bid fills, profitable resting maker asks, and losing sells", async () => {
    // Market A: Bob splits 20 pairs (Yes(20, 1000), No(20, 1000)), sells 6 Yes @ 40 (ask bonusCost=300)
    await api("/split", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 20 },
    });
    await api("/sell", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 6, price: 40, type: "Yes" },
    });

    // Alice buys 10 Yes @ 70 -> 6 fill @ 40 (240 actual, 180 price-improvement refund), 4 rest @ 70 (280 bonusEscrowed)
    const partialBuy = await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 10, price: 70, type: "Yes" },
    });
    expect(partialBuy.status).toBe(200);
    expect(partialBuy.json.filledQty).toBe(6);
    expect(partialBuy.json.remainingQty).toBe(4);
    expect(partialBuy.json.refund).toBe(180);
    expect(partialBuy.json.position).toMatchObject({ qty: 6, bonusCost: 240 });
    expect(partialBuy.json.updatedUser).toMatchObject({
      tradeTokenBalance: 9480,
      bonusBalance: 9480,
      withdrawableBalance: 0,
    });
    const aliceBidId = (partialBuy.json.orderHistory as MockOrder).id;

    // Bob sells 2 Yes into Alice's resting bid @ 70; Bob still holds 20 No (bonusCost 1060) in this market,
    // so the +40 excess reclaims 40 from No.bonusCost (1060 -> 1020) and Bob gains 0 withdrawable while hedged
    const bobPartialSell = await api("/sell", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 2, price: 70, type: "Yes" },
    });
    expect(bobPartialSell.status).toBe(200);
    expect(bobPartialSell.json.proceeds).toBe(140);
    expect(bobPartialSell.json.updatedUser).toMatchObject({
      withdrawableBalance: 0,
    });
    // Alice's Position(Yes) now has 6 + 2 = 8 shares with 240 + 140 = 380 bonusCost
    const alicePos = dbState.positions.find(
      (p) => p.userId === "user-alice" && p.marketId === "market-open" && p.type === "Yes",
    );
    expect(alicePos).toMatchObject({ qty: 8, bonusCost: 380 });

    // Alice cancels the remaining 2 shares on her resting bid @ 70 -> restores 140 tokens & 140 bonusBalance
    const cancelRest = await api("/cancel", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", orderId: aliceBidId },
    });
    expect(cancelRest.status).toBe(200);
    expect(cancelRest.json.refundedTokens).toBe(140);
    expect(cancelRest.json.updatedUser).toMatchObject({
      tradeTokenBalance: 9620,
      bonusBalance: 9620,
      withdrawableBalance: 0,
    });

    // Alice places a resting ask: Sell 4 Yes @ 80 (basis on 4 of 8 = 190, remaining 4 Yes have 190 bonusCost)
    const aliceRestAsk = await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 4, price: 80, type: "Yes" },
    });
    expect(aliceRestAsk.status).toBe(200);

    // Bob buys 4 Yes @ 80 from Alice's resting ask -> Alice gets 320 proceeds, 190 bonus recovered, +130 withdrawable profit!
    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 4, price: 80, type: "Yes" },
    });
    expect(dbState.users[0]).toMatchObject({
      tradeTokenBalance: 9940,
      bonusBalance: 9810,
    });

    // Alice sells her remaining 4 Yes (bonusCost 190) at a LOSS @ 20 (proceeds 80) -> recovers 80 into bonusBalance, withdrawable stays 130
    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 4, price: 20, type: "Yes" },
    });
    const lossSell = await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 4, price: 20, type: "Yes" },
    });
    expect(lossSell.status).toBe(200);
    expect(lossSell.json.updatedUser).toMatchObject({
      tradeTokenBalance: 10020,
      bonusBalance: 9890,
      withdrawableBalance: 130,
    });
  });

  it("blocks asymmetric split->sell, reverse sell/redeem, resting-ask, maker-fill, and partial split->sell->merge bonus laundering", async () => {
    // Give Bob plenty of liquidity to act as counterparty across all markets
    await api("/wallet/add", {
      method: "POST",
      token: "Bearer token-bob",
      body: { amount: 100000 },
    });

    // 1. Split 100 -> Sell 100 Yes @ 90 -> Sell 100 No @ 10 => W must stay 0!
    const m1 = (
      await api("/markets", {
        method: "POST",
        token: "Bearer token-admin",
        body: { name: "Asymmetric Yes-First", description: "Case 1" },
      })
    ).json.market as MockMarket;

    await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m1.id, amount: 100 },
    });
    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m1.id, amount: 100, price: 90, type: "Yes" },
    });
    const sellYes90 = await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m1.id, amount: 100, price: 90, type: "Yes" },
    });
    expect(sellYes90.status).toBe(200);
    expect(sellYes90.json.updatedUser).toMatchObject({
      tradeTokenBalance: 9000,
      bonusBalance: 9000,
      withdrawableBalance: 0,
    });

    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m1.id, amount: 100, price: 10, type: "No" },
    });
    const sellNo10 = await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m1.id, amount: 100, price: 10, type: "No" },
    });
    expect(sellNo10.status).toBe(200);
    expect(sellNo10.json.updatedUser).toMatchObject({
      tradeTokenBalance: 10000,
      bonusBalance: 10000,
      withdrawableBalance: 0,
    });

    // 2a. Reverse order: Split 100 -> Sell 100 No @ 10 -> Sell 100 Yes @ 90 => W stays 0!
    const m2 = (
      await api("/markets", {
        method: "POST",
        token: "Bearer token-admin",
        body: { name: "Asymmetric No-First", description: "Case 2a" },
      })
    ).json.market as MockMarket;

    await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m2.id, amount: 100 },
    });
    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m2.id, amount: 100, price: 10, type: "No" },
    });
    const revSellNo10 = await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m2.id, amount: 100, price: 10, type: "No" },
    });
    expect(revSellNo10.status).toBe(200);
    expect(revSellNo10.json.updatedUser).toMatchObject({
      tradeTokenBalance: 1000,
      bonusBalance: 1000,
      withdrawableBalance: 0,
    });

    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m2.id, amount: 100, price: 90, type: "Yes" },
    });
    const revSellYes90 = await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m2.id, amount: 100, price: 90, type: "Yes" },
    });
    expect(revSellYes90.status).toBe(200);
    expect(revSellYes90.json.updatedUser).toMatchObject({
      tradeTokenBalance: 10000,
      bonusBalance: 10000,
      withdrawableBalance: 0,
    });

    // 2b. Reverse order + Redeem: Split 100 -> Sell 100 No @ 10 -> Resolve Yes -> Redeem 100 Yes => exact net profit 1000 (not 5000)!
    const m2b = (
      await api("/markets", {
        method: "POST",
        token: "Bearer token-admin",
        body: { name: "Asymmetric No-Sell + Redeem", description: "Case 2b" },
      })
    ).json.market as MockMarket;

    await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m2b.id, amount: 100 },
    });
    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m2b.id, amount: 100, price: 10, type: "No" },
    });
    await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m2b.id, amount: 100, price: 10, type: "No" },
    });
    await api(`/markets/${m2b.id}/resolve`, {
      method: "POST",
      token: "Bearer token-admin",
      body: { resolution: "Yes" },
    });
    const redeemYes = await api("/redeem", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m2b.id },
    });
    expect(redeemYes.status).toBe(200);
    expect(redeemYes.json.updatedUser).toMatchObject({
      tradeTokenBalance: 11000,
      bonusBalance: 10000,
      withdrawableBalance: 1000,
    });

    // Withdraw that 1000 profit so Alice is cleanly back at T=10000, B=10000, W=0 for Case 2c & 3
    await api("/wallet/send", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 1000 },
    });

    // 2c. Resting ask bypass attempt (both taker sell AND maker ask fill):
    // Split 100 -> place resting Sell 100 No @ 95 -> place resting Sell 100 Yes @ 90 -> Bob fills Yes @ 90 -> Cancel No ask -> Sell 100 No @ 10 => W stays 0!
    const m2c = (
      await api("/markets", {
        method: "POST",
        token: "Bearer token-admin",
        body: { name: "Resting Ask Opposite Side", description: "Case 2c" },
      })
    ).json.market as MockMarket;

    await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m2c.id, amount: 100 },
    });
    const restNoAsk = await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m2c.id, amount: 100, price: 95, type: "No" },
    });
    const noAskId = (restNoAsk.json.orderHistory as MockOrder).id;

    await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m2c.id, amount: 100, price: 90, type: "Yes" },
    });
    // Bob fills Alice's resting Yes ask @ 90 -> must reclaim 4000 from Alice's resting No ask in noOrderbook.asks!
    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m2c.id, amount: 100, price: 90, type: "Yes" },
    });
    expect(dbState.users[0]).toMatchObject({
      tradeTokenBalance: 9000,
      bonusBalance: 9000,
    });

    // Alice cancels her resting No ask -> restores 100 No with bonusCost 1000 (not 5000!)
    await api("/cancel", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m2c.id, orderId: noAskId },
    });
    const aliceNoAfterCancel = dbState.positions.find(
      (p) => p.userId === "user-alice" && p.marketId === m2c.id && p.type === "No",
    );
    expect(aliceNoAfterCancel).toMatchObject({ qty: 100, bonusCost: 1000 });

    // Alice sells 100 No @ 10 -> T=10000, B=10000, W=0!
    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m2c.id, amount: 100, price: 10, type: "No" },
    });
    const sellRestoredNo = await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m2c.id, amount: 100, price: 10, type: "No" },
    });
    expect(sellRestoredNo.json.updatedUser).toMatchObject({
      tradeTokenBalance: 10000,
      bonusBalance: 10000,
      withdrawableBalance: 0,
    });

    // 3a. Partial Split-Sell-Merge: Split 100 -> Sell 50 Yes @ 90 -> Merge 50 -> Sell 50 No @ 10 => W stays 0 at every step!
    const m3 = (
      await api("/markets", {
        method: "POST",
        token: "Bearer token-admin",
        body: { name: "Partial Split-Sell-Merge", description: "Case 3a" },
      })
    ).json.market as MockMarket;

    await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m3.id, amount: 100 },
    });
    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m3.id, amount: 50, price: 90, type: "Yes" },
    });
    const partialYesSell = await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m3.id, amount: 50, price: 90, type: "Yes" },
    });
    expect(partialYesSell.json.updatedUser).toMatchObject({
      tradeTokenBalance: 4500,
      bonusBalance: 4500,
      withdrawableBalance: 0,
    });

    const partialMerge = await api("/merge", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m3.id, amount: 50 },
    });
    expect(partialMerge.status).toBe(200);
    expect(partialMerge.json.noPosition).toMatchObject({ qty: 50, bonusCost: 500 });
    expect(partialMerge.json.updatedUser).toMatchObject({
      tradeTokenBalance: 9500,
      bonusBalance: 9500,
      withdrawableBalance: 0,
    });

    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m3.id, amount: 50, price: 10, type: "No" },
    });
    const finalNoSell = await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m3.id, amount: 50, price: 10, type: "No" },
    });
    expect(finalNoSell.json.updatedUser).toMatchObject({
      tradeTokenBalance: 10000,
      bonusBalance: 10000,
      withdrawableBalance: 0,
    });

    // 3b. Partial Split -> Sell 50 Yes @ 10 (shortfall) -> Merge 50 -> Sell 50 No @ 90 => W stays 0 at every step!
    const m3b = (
      await api("/markets", {
        method: "POST",
        token: "Bearer token-admin",
        body: { name: "Partial Split-Loss-Merge", description: "Case 3b" },
      })
    ).json.market as MockMarket;

    await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m3b.id, amount: 100 },
    });
    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m3b.id, amount: 50, price: 10, type: "Yes" },
    });
    await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m3b.id, amount: 50, price: 10, type: "Yes" },
    });
    const mergeShortfall = await api("/merge", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m3b.id, amount: 50 },
    });
    expect(mergeShortfall.status).toBe(200);
    expect(mergeShortfall.json.noPosition).toMatchObject({ qty: 50, bonusCost: 4500 });
    expect(mergeShortfall.json.updatedUser).toMatchObject({
      tradeTokenBalance: 5500,
      bonusBalance: 5500,
      withdrawableBalance: 0,
    });

    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: m3b.id, amount: 50, price: 90, type: "No" },
    });
    const finalHighNoSell = await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: m3b.id, amount: 50, price: 90, type: "No" },
    });
    expect(finalHighNoSell.json.updatedUser).toMatchObject({
      tradeTokenBalance: 10000,
      bonusBalance: 10000,
      withdrawableBalance: 0,
    });
  });

  it("coalesces concurrent auth via inFlightAuth, caches valid JWTs, skips duplicate DB fetch on cold GET /me, and resets on clearMiddlewareCaches()", async () => {
    const validJwt = createFakeJwt({
      sub: "user-alice",
      exp: Math.floor(Date.now() / 1000) + 120,
    });
    authState.tokens[validJwt] = {
      user: {
        id: "user-alice",
        user_metadata: {
          custom_claims: {
            address: "AliceWa11et1111111111111111111111111111111",
          },
        },
      },
      error: null,
      delayMs: 40,
    };

    // 1. Cold cache miss with 5 concurrent requests: shares ONE Supabase getUser + ONE syncDatabaseUser,
    //    and GET /me + GET /balance reuse req.freshUserProfile with zero duplicate user.findUnique calls!
    const [meRes1, balRes1, posRes1, histRes1, meRes2] = await Promise.all([
      api("/me", { token: `Bearer ${validJwt}` }),
      api("/balance", { token: `Bearer ${validJwt}` }),
      api("/position", { token: `Bearer ${validJwt}` }),
      api("/history", { token: `Bearer ${validJwt}` }),
      api("/me", { token: `Bearer ${validJwt}` }),
    ]);

    expect(meRes1.status).toBe(200);
    expect(balRes1.status).toBe(200);
    expect(posRes1.status).toBe(200);
    expect(histRes1.status).toBe(200);
    expect(meRes2.status).toBe(200);
    expect(meRes1.json.id).toBe("user-alice");
    expect(balRes1.json).toEqual(meRes1.json);
    expect(supabaseGetUserCalls).toBe(1);
    expect(userFindFirstCalls).toBe(1);
    expect(userFindUniqueCalls).toBe(0);

    // 2. While cached, PATCH /me updates DB, then GET /me skips Supabase & findFirst
    //    but queries prisma.user.findUnique once for up-to-date profile/balances.
    const patchRes = await api("/me", {
      method: "PATCH",
      token: `Bearer ${validJwt}`,
      body: { username: "cached_alice" },
    });
    expect(patchRes.status).toBe(200);
    expect(supabaseGetUserCalls).toBe(1);
    expect(userFindFirstCalls).toBe(1);

    const cachedMe = await api("/me", { token: `Bearer ${validJwt}` });
    expect(cachedMe.status).toBe(200);
    expect(cachedMe.json.username).toBe("cached_alice");
    expect(supabaseGetUserCalls).toBe(1);
    expect(userFindFirstCalls).toBe(1);
    expect(userFindUniqueCalls).toBe(1);

    // 3. clearMiddlewareCaches() clears cached entry so next GET /me re-verifies and reuses freshUserProfile
    clearMiddlewareCaches();
    const afterClearMe = await api("/me", { token: `Bearer ${validJwt}` });
    expect(afterClearMe.status).toBe(200);
    expect(afterClearMe.json.username).toBe("cached_alice");
    expect(supabaseGetUserCalls).toBe(2);
    expect(userFindFirstCalls).toBe(2);
    expect(userFindUniqueCalls).toBe(1);
  });

  it("never caches failed auth, opaque tokens missing exp, or expired/near-expiry JWTs while still coalescing concurrent calls", async () => {
    // 1. Opaque token missing exp: concurrent calls coalesce, sequential calls do NOT cache
    authState.tokens["opaque-delayed"] = {
      user: {
        id: "user-alice",
        user_metadata: {
          custom_claims: {
            address: "AliceWa11et1111111111111111111111111111111",
          },
        },
      },
      error: null,
      delayMs: 40,
    };

    const [c1, c2] = await Promise.all([
      api("/me", { token: "Bearer opaque-delayed" }),
      api("/balance", { token: "Bearer opaque-delayed" }),
    ]);
    expect(c1.status).toBe(200);
    expect(c2.status).toBe(200);
    expect(supabaseGetUserCalls).toBe(1);
    expect(userFindFirstCalls).toBe(1);
    expect(userFindUniqueCalls).toBe(0);

    const seq = await api("/me", { token: "Bearer opaque-delayed" });
    expect(seq.status).toBe(200);
    expect(supabaseGetUserCalls).toBe(2);
    expect(userFindFirstCalls).toBe(2);

    // 2. JWT missing exp claim -> never cached
    const jwtNoExp = createFakeJwt({ sub: "user-alice" });
    authState.tokens[jwtNoExp] = authState.tokens["opaque-delayed"]!;
    expect((await api("/me", { token: `Bearer ${jwtNoExp}` })).status).toBe(200);
    expect((await api("/me", { token: `Bearer ${jwtNoExp}` })).status).toBe(200);
    expect(supabaseGetUserCalls).toBe(4);

    // 3. Expired JWT and JWT inside 1000ms expiry safety buffer -> never cached
    const expiredJwt = createFakeJwt({
      sub: "user-alice",
      exp: Math.floor(Date.now() / 1000) - 5,
    });
    authState.tokens[expiredJwt] = authState.tokens["opaque-delayed"]!;
    expect((await api("/me", { token: `Bearer ${expiredJwt}` })).status).toBe(
      200,
    );
    expect((await api("/me", { token: `Bearer ${expiredJwt}` })).status).toBe(
      200,
    );
    expect(supabaseGetUserCalls).toBe(6);

    const nearExpiryJwt = createFakeJwt({
      sub: "user-alice",
      exp: Math.floor(Date.now() / 1000) + 1,
    });
    authState.tokens[nearExpiryJwt] = authState.tokens["opaque-delayed"]!;
    expect((await api("/me", { token: `Bearer ${nearExpiryJwt}` })).status).toBe(
      200,
    );
    expect((await api("/me", { token: `Bearer ${nearExpiryJwt}` })).status).toBe(
      200,
    );
    expect(supabaseGetUserCalls).toBe(8);

    // 4. Failed auth (401 and 403, even concurrent) is never cached and does not poison subsequent valid retry
    authState.tokens["unknown-jwt-concurrent"] = {
      user: null,
      error: new Error("Invalid token"),
      delayMs: 40,
    };
    const [f1, f2] = await Promise.all([
      api("/me", { token: "Bearer unknown-jwt-concurrent" }),
      api("/me", { token: "Bearer unknown-jwt-concurrent" }),
    ]);
    expect(f1.status).toBe(401);
    expect(f2.status).toBe(401);
    expect(supabaseGetUserCalls).toBe(9);

    authState.tokens["unknown-jwt-concurrent"] = {
      user: {
        id: "user-bob",
        identities: [
          {
            identity_data: {
              address: "BobWa11et111111111111111111111111111111111",
            },
          },
        ],
      },
      error: null,
    };
    const retryOk = await api("/me", { token: "Bearer unknown-jwt-concurrent" });
    expect(retryOk.status).toBe(200);
    expect(retryOk.json.id).toBe("user-bob");
    expect(supabaseGetUserCalls).toBe(10);

    const noWalletJwt = createFakeJwt({
      sub: "user-nowallet",
      exp: Math.floor(Date.now() / 1000) + 120,
    });
    authState.tokens[noWalletJwt] = {
      user: { id: "user-nowallet", user_metadata: {} },
      error: null,
    };
    expect((await api("/me", { token: `Bearer ${noWalletJwt}` })).status).toBe(
      403,
    );
    expect((await api("/me", { token: `Bearer ${noWalletJwt}` })).status).toBe(
      403,
    );
    expect(supabaseGetUserCalls).toBe(12);
  });

  it("supports comma-separated status filters in GET/POST /history and selects lean Market fields in GET /position and GET /history", async () => {
    const now = new Date();
    // Seed market with non-empty orderbooks to ensure they are NOT returned in lean market selects
    dbState.markets[0]!.yesOrderbook = {
      bids: [
        {
          id: "b1",
          userId: "user-bob",
          price: 45,
          qty: 10,
          originalQty: 10,
          createdAt: now.toISOString(),
        },
      ],
      asks: [],
    };
    dbState.positions.push({
      id: "pos-lean-1",
      userId: "user-alice",
      marketId: "market-open",
      type: "Yes",
      qty: 12,
      bonusCost: 0,
    });
    dbState.orders.push(
      {
        id: "ord-open",
        orderType: "Buy",
        positionType: "Yes",
        status: "Open",
        qty: 10,
        filledQty: 0,
        price: 50,
        userId: "user-alice",
        marketId: "market-open",
        createdAt: new Date(now.getTime() + 1),
        updatedAt: now,
      },
      {
        id: "ord-partial",
        orderType: "Buy",
        positionType: "Yes",
        status: "Partial",
        qty: 10,
        filledQty: 4,
        price: 55,
        userId: "user-alice",
        marketId: "market-open",
        createdAt: new Date(now.getTime() + 2),
        updatedAt: now,
      },
      {
        id: "ord-filled",
        orderType: "Split",
        positionType: null,
        status: "Filled",
        qty: 5,
        filledQty: 5,
        price: 100,
        userId: "user-alice",
        marketId: "market-open",
        createdAt: new Date(now.getTime() + 3),
        updatedAt: now,
      },
      {
        id: "ord-cancelled",
        orderType: "Sell",
        positionType: "Yes",
        status: "Cancelled",
        qty: 3,
        filledQty: 0,
        price: 70,
        userId: "user-alice",
        marketId: "market-open",
        createdAt: new Date(now.getTime() + 4),
        updatedAt: now,
      },
    );

    const expectedLeanMarketSelect = {
      id: true,
      title: true,
      description: true,
      resolutionDescription: true,
      totalQty: true,
      resolution: true,
      creatorId: true,
      createdAt: true,
      updatedAt: true,
    };

    // GET /position selects lean market fields without orderbooks
    const posRes = await api("/position", { token: "Bearer token-alice" });
    expect(posRes.status).toBe(200);
    expect(lastPositionInclude).toEqual({
      market: { select: expectedLeanMarketSelect },
    });
    const posMarket = (
      posRes.json.positions as Array<{ market?: Record<string, unknown> }>
    )[0]?.market;
    expect(posMarket).toBeDefined();
    expect(posMarket).toMatchObject({
      id: "market-open",
      title: "BTC > $100k?",
      description: "Bitcoin price check",
      resolutionDescription: "Coinbase spot",
      totalQty: 0,
      resolution: null,
      creatorId: "user-alice",
    });
    expect("yesOrderbook" in posMarket!).toBe(false);
    expect("noOrderbook" in posMarket!).toBe(false);

    // GET /history?status=Open,Partial returns both Open and Partial orders + lean market
    const multiGet = await api("/history?status=Open,Partial", {
      token: "Bearer token-alice",
    });
    expect(multiGet.status).toBe(200);
    expect(lastOrderHistoryInclude).toEqual({
      market: { select: expectedLeanMarketSelect },
    });
    expect(
      (multiGet.json.orders as Array<{ id: string }>).map((o) => o.id),
    ).toEqual(["ord-partial", "ord-open"]);
    const orderMarket = (
      multiGet.json.orders as Array<{ market?: Record<string, unknown> }>
    )[0]?.market;
    expect(orderMarket).toBeDefined();
    expect(orderMarket).toMatchObject({
      id: "market-open",
      title: "BTC > $100k?",
    });
    expect("yesOrderbook" in orderMarket!).toBe(false);
    expect("noOrderbook" in orderMarket!).toBe(false);

    // Trimmed spaces and POST /history multi-status compatibility
    const spacedGet = await api(
      `/history?status=${encodeURIComponent("Open, Partial")}`,
      { token: "Bearer token-alice" },
    );
    expect(spacedGet.status).toBe(200);
    expect(
      (spacedGet.json.orders as Array<{ id: string }>).map((o) => o.id),
    ).toEqual(["ord-partial", "ord-open"]);

    const multiPost = await api("/history", {
      method: "POST",
      token: "Bearer token-alice",
      body: { status: "Filled,Cancelled" },
    });
    expect(multiPost.status).toBe(200);
    expect(
      (multiPost.json.orders as Array<{ id: string }>).map((o) => o.id),
    ).toEqual(["ord-cancelled", "ord-filled"]);

    // Single status filter remains 100% compatible
    const singleGet = await api("/history?status=Filled", {
      token: "Bearer token-alice",
    });
    expect(singleGet.status).toBe(200);
    expect(
      (singleGet.json.orders as Array<{ id: string }>).map((o) => o.id),
    ).toEqual(["ord-filled"]);

    // Invalid status values rejected with 400
    for (const badStatus of [
      "pending",
      "Open,Invalid",
      "Open,",
      ",Open",
      "   ",
    ]) {
      const badRes = await api(
        `/history?status=${encodeURIComponent(badStatus)}`,
        { token: "Bearer token-alice" },
      );
      expect(badRes.status).toBe(400);
    }
  });

  it("supports withdrawal confirmation, refund when unconfirmed, concurrency idempotency, and stale pending auto-refund", async () => {
    await api("/wallet/add", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 4000, asset: "USDT" },
    });

    // 1. Initiate withdrawal -> creates Pending transfer and debits balance immediately
    const send1 = await api("/wallet/send", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 1500, asset: "USDT" },
    });
    expect(send1.status).toBe(200);
    const pendingTransfer = send1.json.transfer as MockWalletTransfer;
    expect(pendingTransfer.status).toBe("Pending");
    expect(send1.json.updatedUser).toMatchObject({
      tradeTokenBalance: 12500,
      bonusBalance: 10000,
      withdrawableBalance: 2500,
    });

    // 2. Unconfirmed wallet transaction triggers refund -> credits exact amount back to withdrawable balance (never bonus)
    const [refund1, refund2] = await Promise.all([
      api("/wallet/send/refund", {
        method: "POST",
        token: "Bearer token-alice",
        body: {
          transferId: pendingTransfer.id,
          reason: "User rejected wallet confirmation",
        },
      }),
      api("/wallet/send/refund", {
        method: "POST",
        token: "Bearer token-alice",
        body: {
          transferId: pendingTransfer.id,
          reason: "Duplicate refund attempt",
        },
      }),
    ]);
    expect(refund1.status).toBe(200);
    expect(refund2.status).toBe(200);
    expect(
      [refund1.json.refunded, refund2.json.refunded].filter(Boolean),
    ).toHaveLength(1);
    expect(refund1.json.updatedUser).toMatchObject({
      tradeTokenBalance: 14000,
      bonusBalance: 10000,
      withdrawableBalance: 4000,
    });
    expect((refund1.json.transfer as MockWalletTransfer).status).toBe(
      "Refunded",
    );

    // Cannot confirm an already-refunded withdrawal
    const confirmAfterRefund = await api("/wallet/send/confirm", {
      method: "POST",
      token: "Bearer token-alice",
      body: { transferId: pendingTransfer.id },
    });
    expect(confirmAfterRefund.status).toBe(409);

    // 3. Confirmed withdrawal keeps debit and blocks subsequent refund
    const send2 = await api("/wallet/send", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 2000, asset: "USDT" },
    });
    expect(send2.status).toBe(200);
    const confirmedId = (send2.json.transfer as MockWalletTransfer).id;

    const confirmOk = await api("/wallet/send/confirm", {
      method: "POST",
      token: "Bearer token-alice",
      body: { transferId: confirmedId, signature: "5igConfirm123" },
    });
    expect(confirmOk.status).toBe(200);
    expect((confirmOk.json.transfer as MockWalletTransfer).status).toBe(
      "Confirmed",
    );

    const refundConfirmed = await api("/wallet/send/refund", {
      method: "POST",
      token: "Bearer token-alice",
      body: { transferId: confirmedId },
    });
    expect(refundConfirmed.status).toBe(409);

    // Cross-user and DepositFromWallet refund attempts rejected with 404
    const depositId = dbState.walletTransfers.find(
      (t) => t.userId === "user-alice" && t.direction === "DepositFromWallet",
    )!.id;
    expect(
      (
        await api("/wallet/send/refund", {
          method: "POST",
          token: "Bearer token-alice",
          body: { transferId: depositId },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api("/wallet/send/refund", {
          method: "POST",
          token: "Bearer token-bob",
          body: { transferId: pendingTransfer.id },
        })
      ).status,
    ).toBe(404);

    // 4. Stale pending withdrawal older than timeout auto-refunds when listing transfers
    const send3 = await api("/wallet/send", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 1200, asset: "USDT" },
    });
    expect(send3.status).toBe(200);
    const staleTransfer = dbState.walletTransfers.find(
      (t) => t.id === (send3.json.transfer as MockWalletTransfer).id,
    )!;
    staleTransfer.createdAt = new Date(Date.now() - 5 * 60 * 1000);

    const transfersAfterExpiry = await api("/wallet/transfers", {
      token: "Bearer token-alice",
    });
    expect(transfersAfterExpiry.status).toBe(200);
    const reloadedStale = (
      transfersAfterExpiry.json.transfers as MockWalletTransfer[]
    ).find((t) => t.id === staleTransfer.id);
    expect(reloadedStale?.status).toBe("Refunded");
    expect(dbState.users[0]?.tradeTokenBalance).toBe(12000);
    expect(dbState.users[0]?.bonusBalance).toBe(10000);
  });

  it("mounts all API routes under /api for Vercel Services routing and exports default app", async () => {
    expect(defaultApp).toBe(app);

    const healthApi = await api("/api/health");
    expect(healthApi.status).toBe(200);
    expect(healthApi.json).toEqual({ status: "ok" });

    const marketsApi = await api("/api/markets");
    expect(marketsApi.status).toBe(200);
    expect((marketsApi.json.markets as unknown[]).length).toBe(2);

    const orderbookApi = await api("/api/markets/market-open/orderbook");
    expect(orderbookApi.status).toBe(200);
    expect(orderbookApi.json.marketId).toBe("market-open");

    const meApi = await api("/api/me", { token: "Bearer token-alice" });
    expect(meApi.status).toBe(200);
    expect(meApi.json).toMatchObject({
      id: "user-alice",
      tradeTokenBalance: 10000,
    });

    const patchMeApi = await api("/api/me", {
      method: "PATCH",
      token: "Bearer token-alice",
      body: { username: "vercel_user" },
    });
    expect(patchMeApi.status).toBe(200);
    expect(patchMeApi.json).toMatchObject({ username: "vercel_user" });

    const missingApi = await api("/api/not-a-real-route");
    expect(missingApi.status).toBe(404);
    expect(missingApi.json).toEqual({ error: "Route not found" });
  });

  it("keeps /health and /api/health returning 200 without DB, supports non-secret ?details=1 diagnostics, and maps DB unavailability to 503", async () => {
    delete process.env.DATABASE_URL;
    process.env.SUPABASE_SECRET_KEY = '""';

    const healthUnconfigured = await api("/api/health");
    expect(healthUnconfigured.status).toBe(200);
    expect(healthUnconfigured.json).toEqual({ status: "ok" });

    const detailsUnconfigured = await api("/api/health?details=1");
    expect(detailsUnconfigured.status).toBe(200);
    expect(detailsUnconfigured.json).toEqual({
      status: "ok",
      dbConfigured: false,
      supabaseConfigured: false,
    });

    process.env.DATABASE_URL =
      '"postgresql://secretuser:secretpass@db.example.com:5432/prod"';
    process.env.SUPABASE_SECRET_KEY = '"sb_secret_live_example"';

    const detailsConfigured = await api("/health?details=1");
    expect(detailsConfigured.status).toBe(200);
    expect(detailsConfigured.json).toEqual({
      status: "ok",
      dbConfigured: true,
      supabaseConfigured: true,
    });
    expect(JSON.stringify(detailsConfigured.json)).not.toContain("secret");

    // Database init / connection errors on GET /api/markets return 503 without crashing or leaking connection details
    const dbErrors: Error[] = [
      new Error(
        "Missing DATABASE_URL (and no fallback POSTGRES_PRISMA_URL, POSTGRES_URL, or NEON_DATABASE_URL found). Expected a postgres:// or postgresql:// connection string.",
      ),
      new Error(
        "Invalid DATABASE_URL: prisma+postgres:// (Prisma Accelerate) connection strings are not supported by @prisma/adapter-pg. Provide a direct postgres:// or postgresql:// connection string.",
      ),
      new Error(
        "Missing or invalid DATABASE_URL. Expected a postgres:// or postgresql:// connection string.",
      ),
      Object.assign(new Error("Can't reach database server"), {
        name: "PrismaClientInitializationError",
        code: "P1001",
      }),
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
        code: "ECONNREFUSED",
      }),
      new Error("Connection terminated unexpectedly"),
    ];

    for (const err of dbErrors) {
      nextDbError = err;
      const res = await api("/api/markets");
      expect(res.status).toBe(503);
      expect(res.json).toEqual({ error: "Database service unavailable" });
    }

    // DB unavailability during auth user sync in middleware returns 503
    nextDbError = Object.assign(new Error("Pool timeout"), { code: "P2024" });
    const meDbDown = await api("/api/me", { token: "Bearer token-alice" });
    expect(meDbDown.status).toBe(503);
    expect(meDbDown.json).toEqual({ error: "Database service unavailable" });

    // Non-connection unexpected error still returns 500 Internal server error
    nextDbError = new Error("Unexpected query bug");
    const unexpectedErr = await api("/api/markets");
    expect(unexpectedErr.status).toBe(500);
    expect(unexpectedErr.json).toEqual({ error: "Internal server error" });

    expect(
      sanitizeLogMessage(
        "Failed connecting to postgresql://admin:supersecret@db.internal:5432/app with Bearer tok_123",
      ),
    ).toBe(
      "Failed connecting to postgresql://***@db.internal:5432/app with Bearer ***",
    );
  });

  it("sanitizes quoted or empty SUPABASE_URL, SUPABASE_SECRET_KEY, and ADMIN_* env vars cleanly", async () => {
    // Empty/quoted SUPABASE_SECRET_KEY fails cleanly with 503 without calling Supabase with literal quotes
    process.env.SUPABASE_SECRET_KEY = '""';
    clearMiddlewareCaches();
    const missingKeyRes = await api("/api/me", { token: "Bearer token-alice" });
    expect(missingKeyRes.status).toBe(503);
    expect(missingKeyRes.json).toEqual({
      error: "Authentication service unavailable",
    });
    expect(lastSupabaseCreateClientArgs).toBeNull();

    // Invalid SUPABASE_URL fails cleanly with 503
    process.env.SUPABASE_SECRET_KEY = "valid-secret";
    process.env.SUPABASE_URL = "not-a-valid-url";
    clearMiddlewareCaches();
    const badUrlRes = await api("/api/me", { token: "Bearer token-alice" });
    expect(badUrlRes.status).toBe(503);
    expect(badUrlRes.json).toEqual({
      error: "Authentication service unavailable",
    });
    expect(lastSupabaseCreateClientArgs).toBeNull();

    // Quoted SUPABASE_URL and SUPABASE_SECRET_KEY are unwrapped before createClient()
    process.env.SUPABASE_URL = ' "https://custom.supabase.co/" ';
    process.env.SUPABASE_SECRET_KEY = ' "sb_secret_unwrapped" ';
    clearMiddlewareCaches();
    const okRes = await api("/api/me", { token: "Bearer token-alice" });
    expect(okRes.status).toBe(200);
    expect(lastSupabaseCreateClientArgs).toEqual([
      "https://custom.supabase.co",
      "sb_secret_unwrapped",
    ]);

    // Empty-quoted ADMIN_SECRET must never accept empty admin keys, while quoted ADMIN_ADDRESSES unwraps cleanly
    process.env.ADMIN_SECRET = '""';
    process.env.ADMIN_ADDRESSES = '"WalletOne, WalletTwo"';
    expect(isValidAdminKey("")).toBe(false);
    expect(isValidAdminKey('""')).toBe(false);
    expect(Array.from(getAdminAddresses())).toEqual(["WalletOne", "WalletTwo"]);
  });

  it("enforces CORS_ORIGIN quote stripping, allowlists, and Vercel deployment/same-host CORS rules", async () => {
    // 1. Empty-quoted CORS_ORIGIN locally behaves like unset (allows localhost)
    process.env.CORS_ORIGIN = '""';
    const localPreflight = await fetch(`${baseUrl}/api/me`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5173",
        "Access-Control-Request-Method": "GET",
      },
    });
    expect(localPreflight.status).toBe(204);
    expect(localPreflight.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:5173",
    );

    // 2. Quoted comma-separated CORS_ORIGIN allows listed origins and omits CORS headers for disallowed origins without 500
    process.env.CORS_ORIGIN =
      '"https://app.example.com/, https://admin.example.com"';
    const allowedReq = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: "https://app.example.com" },
    });
    expect(allowedReq.status).toBe(200);
    expect(allowedReq.headers.get("access-control-allow-origin")).toBe(
      "https://app.example.com",
    );

    const disallowedReq = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(disallowedReq.status).toBe(200);
    expect(disallowedReq.headers.get("access-control-allow-origin")).toBeNull();

    // 3. On Vercel with CORS_ORIGIN unset: allows VERCEL_* URLs & same-host origins, rejects arbitrary third-party origins
    delete process.env.CORS_ORIGIN;
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "production";
    process.env.VERCEL_URL = "mody-abc123-team.vercel.app";
    process.env.VERCEL_BRANCH_URL = "mody-git-main-team.vercel.app";
    process.env.VERCEL_PROJECT_PRODUCTION_URL = "mody-kkrissshnaa.vercel.app";

    const vercelProdAllowed = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: "https://mody-kkrissshnaa.vercel.app" },
    });
    expect(vercelProdAllowed.status).toBe(200);
    expect(vercelProdAllowed.headers.get("access-control-allow-origin")).toBe(
      "https://mody-kkrissshnaa.vercel.app",
    );

    const vercelBranchAllowed = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: "https://mody-git-main-team.vercel.app" },
    });
    expect(vercelBranchAllowed.status).toBe(200);
    expect(vercelBranchAllowed.headers.get("access-control-allow-origin")).toBe(
      "https://mody-git-main-team.vercel.app",
    );

    // Custom domain hitting Vercel via x-forwarded-host is allowed as same-host
    expect(
      isCorsOriginAllowed("https://trade.mody.app", {
        headers: { "x-forwarded-host": "trade.mody.app:443" },
      }),
    ).toBe(true);

    // Unrelated domains and localhost in production are rejected without throwing
    expect(isCorsOriginAllowed("https://evil.example.com")).toBe(false);
    expect(isCorsOriginAllowed("https://unrelated.vercel.app")).toBe(false);
    expect(isCorsOriginAllowed("http://localhost:5173")).toBe(false);

    // Preview deployments still allow localhost dev origins when CORS_ORIGIN is unset
    process.env.VERCEL_ENV = "preview";
    expect(isCorsOriginAllowed("http://localhost:5173")).toBe(true);
    expect(isCorsOriginAllowed("https://evil.example.com")).toBe(false);
  });

  it("serializes same-market orderbook locks in FIFO order while allowing cross-market concurrency and releasing cleanly", async () => {
    const events: string[] = [];

    const m1Task1 = withMarketOrderbookLock("m-lock-1", async () => {
      events.push("m1-1:start");
      await new Promise((resolve) => setTimeout(resolve, 35));
      events.push("m1-1:end");
      return "t1";
    });
    const m1Task2 = withMarketOrderbookLock("m-lock-1", async () => {
      events.push("m1-2:start");
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push("m1-2:end");
      throw new Error("boom");
    });
    const m1Task3 = withMarketOrderbookLock("m-lock-1", async () => {
      events.push("m1-3:start");
      events.push("m1-3:end");
      return "t3";
    });
    const m2Task = withMarketOrderbookLock("m-lock-2", async () => {
      events.push("m2:start");
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push("m2:end");
      return "m2";
    });

    const settled = await Promise.allSettled([m1Task1, m1Task2, m1Task3, m2Task]);
    expect(settled[0]).toEqual({ status: "fulfilled", value: "t1" });
    expect(settled[1]?.status).toBe("rejected");
    expect(settled[2]).toEqual({ status: "fulfilled", value: "t3" });
    expect(settled[3]).toEqual({ status: "fulfilled", value: "m2" });

    // m-lock-2 must finish BEFORE m1-1 finishes, proving zero cross-market blocking
    expect(events.indexOf("m2:end")).toBeLessThan(events.indexOf("m1-1:end"));
    // m-lock-1 tasks must execute in strict non-overlapping FIFO order
    expect(events.filter((e) => e.startsWith("m1-"))).toEqual([
      "m1-1:start",
      "m1-1:end",
      "m1-2:start",
      "m1-2:end",
      "m1-3:start",
      "m1-3:end",
    ]);
    expect(getActiveOrderbookLockCount()).toBe(0);

    // HTTP level: holding lock on market-open blocks /buy on market-open without blocking /buy on market-other
    const now = new Date();
    dbState.markets.push({
      id: "market-other",
      title: "ETH > $5k?",
      description: "Ethereum target",
      resolutionDescription: "Coinbase ETH-USD",
      yesOrderbook: { bids: [], asks: [] },
      noOrderbook: { bids: [], asks: [] },
      totalQty: 0,
      resolution: null,
      creatorId: "user-alice",
      createdAt: now,
      updatedAt: now,
    });

    const releaseOpen = await acquireOrderbookLock("market-open");
    let openBuyFinished = false;
    const openBuyPromise = api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 5, price: 45, type: "Yes" },
    }).then((res) => {
      openBuyFinished = true;
      return res;
    });

    const otherBuyRes = await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-other", amount: 5, price: 55, type: "No" },
    });
    expect(otherBuyRes.status).toBe(200);
    // market-open request is still serialized behind the held orderbook lock
    expect(openBuyFinished).toBe(false);

    releaseOpen();
    const openBuyRes = await openBuyPromise;
    expect(openBuyRes.status).toBe(200);
    expect(openBuyFinished).toBe(true);
    expect(getActiveOrderbookLockCount()).toBe(0);
  });

  it("enforces canonical lock order, batched maker updates, and atomic rollback on /buy and /sell orderbook persistence failures", async () => {
    // 1. Seed Bob with 20 pairs and place two small resting asks at 50 (same qty=4) to exercise batched updateMakerOrderStatuses
    await api("/split", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 20 },
    });
    const ask1 = await api("/sell", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 4, price: 50, type: "Yes" },
    });
    const ask2 = await api("/sell", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 4, price: 50, type: "Yes" },
    });
    expect(ask1.status).toBe(200);
    expect(ask2.status).toBe(200);
    expect(ask2.json.orderbook).toEqual({
      marketId: "market-open",
      resolution: null,
      totalQty: 20,
      yes: {
        bids: [],
        asks: [{ price: 50, qty: 8, orderCount: 2 }],
        bestBid: null,
        bestAsk: 50,
      },
      no: { bids: [], asks: [], bestBid: null, bestAsk: null },
    });

    // 2. Fault-injection on POST /buy: CAS conflict (updateMany returns { count: 0 }) -> 409 and 100% rollback
    const snapshotBeforeBuyFail = cloneState(dbState);
    nextMarketUpdateManyOverride = () => ({ count: 0 });
    const buyCasFail = await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 10, price: 60, type: "Yes" },
    });
    expect(buyCasFail.status).toBe(409);
    expect(dbState.users[0]?.tradeTokenBalance).toBe(
      snapshotBeforeBuyFail.users[0]?.tradeTokenBalance,
    );
    expect(dbState.users[0]?.bonusBalance).toBe(
      snapshotBeforeBuyFail.users[0]?.bonusBalance,
    );
    expect(dbState.users[1]?.tradeTokenBalance).toBe(
      snapshotBeforeBuyFail.users[1]?.tradeTokenBalance,
    );
    expect(dbState.positions).toEqual(snapshotBeforeBuyFail.positions);
    expect(dbState.orders).toEqual(snapshotBeforeBuyFail.orders);
    expect(dbState.markets[0]?.yesOrderbook).toEqual(
      snapshotBeforeBuyFail.markets[0]?.yesOrderbook,
    );

    // 3. Fault-injection on POST /buy: simulated DB error thrown by market.updateMany -> 500 and 100% rollback
    nextMarketUpdateManyOverride = () => {
      throw new Error("Simulated orderbook write failure");
    };
    const buyThrowFail = await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 10, price: 60, type: "Yes" },
    });
    expect(buyThrowFail.status).toBe(500);
    expect(dbState.users[0]?.tradeTokenBalance).toBe(
      snapshotBeforeBuyFail.users[0]?.tradeTokenBalance,
    );
    expect(dbState.users[0]?.bonusBalance).toBe(
      snapshotBeforeBuyFail.users[0]?.bonusBalance,
    );
    expect(dbState.positions).toEqual(snapshotBeforeBuyFail.positions);
    expect(dbState.orders).toEqual(snapshotBeforeBuyFail.orders);
    expect(dbState.markets[0]?.yesOrderbook).toEqual(
      snapshotBeforeBuyFail.markets[0]?.yesOrderbook,
    );

    // 4. Successful /buy fills both resting asks (batched updateMakerOrderStatuses) and rests 2 @ 60; verify lock order & additive orderbook
    rawQueries = [];
    const buyOk = await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 10, price: 60, type: "Yes" },
    });
    expect(buyOk.status).toBe(200);
    expect(buyOk.json.filledQty).toBe(8);
    expect(buyOk.json.remainingQty).toBe(2);
    expect(lastTransactionOptions).toEqual({ maxWait: 10_000, timeout: 15_000 });

    const askOrder1 = dbState.orders.find(
      (o) => o.id === (ask1.json.orderHistory as MockOrder).id,
    );
    const askOrder2 = dbState.orders.find(
      (o) => o.id === (ask2.json.orderHistory as MockOrder).id,
    );
    expect(askOrder1).toMatchObject({ status: "Filled", filledQty: 4 });
    expect(askOrder2).toMatchObject({ status: "Filled", filledQty: 4 });

    const marketLockIdx = rawQueries.findIndex(
      (q) =>
        q.includes("pg_advisory_xact_lock") &&
        q.includes('"Market"') &&
        q.includes("FOR UPDATE"),
    );
    const userLockIdx = rawQueries.findIndex(
      (q) => q.includes('"User"') && q.includes("FOR UPDATE"),
    );
    const positionLockIdx = rawQueries.findIndex(
      (q) => q.includes('"Position"') && q.includes("FOR UPDATE"),
    );
    expect(marketLockIdx).toBeGreaterThanOrEqual(0);
    expect(userLockIdx).toBeGreaterThan(marketLockIdx);
    expect(positionLockIdx).toBeGreaterThan(userLockIdx);

    const bookAfterBuy = await api("/markets/market-open/orderbook");
    expect(buyOk.json.orderbook).toEqual(bookAfterBuy.json);

    // 5. Fault-injection on POST /sell: Bob sells 5 @ 60 (crosses Alice's resting 2 @ 60 bid + rests 3 @ 60 ask).
    //    CAS count=0 and thrown error must roll back Bob's Position.qty & tokens, Alice's position/bid/orders, and orderbook 100%.
    const snapshotBeforeSellFail = cloneState(dbState);
    nextMarketUpdateManyOverride = () => ({ count: 0 });
    const sellCasFail = await api("/sell", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 5, price: 60, type: "Yes" },
    });
    expect(sellCasFail.status).toBe(409);
    expect(dbState.users).toEqual(snapshotBeforeSellFail.users);
    expect(dbState.positions).toEqual(snapshotBeforeSellFail.positions);
    expect(dbState.orders).toEqual(snapshotBeforeSellFail.orders);
    expect(dbState.markets[0]?.yesOrderbook).toEqual(
      snapshotBeforeSellFail.markets[0]?.yesOrderbook,
    );

    nextMarketUpdateManyOverride = () => {
      throw new Error("Simulated sell orderbook error");
    };
    const sellThrowFail = await api("/sell", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 5, price: 60, type: "Yes" },
    });
    expect(sellThrowFail.status).toBe(500);
    expect(dbState.users).toEqual(snapshotBeforeSellFail.users);
    expect(dbState.positions).toEqual(snapshotBeforeSellFail.positions);
    expect(dbState.orders).toEqual(snapshotBeforeSellFail.orders);
    expect(dbState.markets[0]?.yesOrderbook).toEqual(
      snapshotBeforeSellFail.markets[0]?.yesOrderbook,
    );

    // 6. Verify additive orderbook on /cancel, /split, /merge and transient retry on Postgres 40P01
    const cancelBuyBid = await api("/cancel", {
      method: "POST",
      token: "Bearer token-alice",
      body: {
        marketId: "market-open",
        orderId: (buyOk.json.orderHistory as MockOrder).id,
      },
    });
    expect(cancelBuyBid.status).toBe(200);
    expect(cancelBuyBid.json.orderbook).toEqual(
      (await api("/markets/market-open/orderbook")).json,
    );

    // Transient 40P01 deadlock error triggers bounded retry and succeeds cleanly
    nextMarketUpdateManyOverride = () => {
      throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
    };
    const retryBuyOk = await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 3, price: 40, type: "Yes" },
    });
    expect(retryBuyOk.status).toBe(200);
    expect(retryBuyOk.json.orderbook).toEqual(
      (await api("/markets/market-open/orderbook")).json,
    );

    const splitRes = await api("/split", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 4 },
    });
    expect(splitRes.status).toBe(200);
    expect(splitRes.json.orderbook).toEqual(
      (await api("/markets/market-open/orderbook")).json,
    );

    const mergeRes = await api("/merge", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 4 },
    });
    expect(mergeRes.status).toBe(200);
    expect(mergeRes.json.orderbook).toEqual(
      (await api("/markets/market-open/orderbook")).json,
    );

    // 7. Concurrent same-market /buy and /sell burst preserves exact share conservation under per-market lock
    const [bBurst1, bBurst2, sBurst1] = await Promise.all([
      api("/buy", {
        method: "POST",
        token: "Bearer token-alice",
        body: { marketId: "market-open", amount: 3, price: 60, type: "Yes" },
      }),
      api("/buy", {
        method: "POST",
        token: "Bearer token-admin",
        body: { marketId: "market-open", amount: 4, price: 62, type: "Yes" },
      }),
      api("/sell", {
        method: "POST",
        token: "Bearer token-bob",
        body: { marketId: "market-open", amount: 5, price: 60, type: "Yes" },
      }),
    ]);
    expect([bBurst1.status, bBurst2.status, sBurst1.status]).toEqual([
      200, 200, 200,
    ]);
    const yesPosSum = dbState.positions
      .filter((p) => p.marketId === "market-open" && p.type === "Yes")
      .reduce((sum, p) => sum + p.qty, 0);
    const restingYesAsks = (
      (dbState.markets[0]?.yesOrderbook.asks as Array<{ qty: number }>) ?? []
    ).reduce((sum, a) => sum + a.qty, 0);
    expect(yesPosSum + restingYesAsks).toBe(dbState.markets[0]!.totalQty);

    expect(isTransientTransactionError({ code: "40P01" })).toBe(true);
    expect(isTransientTransactionError({ originalCode: "40001" })).toBe(true);
    expect(
      isTransientTransactionError({ cause: { code: "P2034" } }),
    ).toBe(true);
    expect(isTransientTransactionError(new Error("Constraint violation"))).toBe(
      false,
    );
    expect(getActiveOrderbookLockCount()).toBe(0);
  });
});
