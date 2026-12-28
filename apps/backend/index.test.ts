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
  resetAdminState,
  setAdminStateFilePath,
} from "./admin-state";

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
const DEFAULT_TEST_ADMIN_ADDRESS =
  "AdminWallet11111111111111111111111111111111";
const MAX_POSTGRES_INT32 = 2_147_483_647;

process.env.SUPABASE_SECRET_KEY = "test-secret-key";
process.env.DATABASE_URL = "postgresql://user:pass@localhost:5432/test";
process.env.ADMIN_ADDRESSES = DEFAULT_TEST_ADMIN_ADDRESS;

type MockConversionDirection = "UsdtToTradeToken" | "TradeTokenToUsdt";

interface MockUser {
  id: string;
  address: string;
  usdtBalance: number;
  tradeTokenBalance: number;
  createdAt: Date;
  updatedAt: Date;
}

interface MockTokenConversion {
  id: string;
  userId: string;
  direction: MockConversionDirection;
  amount: number;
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
  tokenConversions: MockTokenConversion[];
  markets: MockMarket[];
  positions: MockPosition[];
  orders: MockOrder[];
}

interface UserSelect {
  id?: boolean;
  address?: boolean;
  usdtBalance?: boolean;
  tradeTokenBalance?: boolean;
}

type BalanceMutation = number | { increment?: number; decrement?: number };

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
    }
  >;
} = {
  tokens: {},
};

let dbState: DbState = {
  users: [],
  tokenConversions: [],
  markets: [],
  positions: [],
  orders: [],
};

let txQueue = Promise.resolve();
let idCounter = 1;

function nextTimestamp(): Date {
  return new Date(Date.now() + idCounter);
}

function cloneState(src: DbState): DbState {
  return {
    users: src.users.map((u) => ({ ...u })),
    tokenConversions: src.tokenConversions.map((c) => ({ ...c })),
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
    ...(select.usdtBalance ? { usdtBalance: user.usdtBalance } : {}),
    ...(select.tradeTokenBalance
      ? { tradeTokenBalance: user.tradeTokenBalance }
      : {}),
  };
}

function totalSystemCollateral(): number {
  return dbState.users.reduce(
    (sum, user) => sum + user.usdtBalance + user.tradeTokenBalance,
    0,
  );
}

const mockPrismaTables = {
  $queryRaw: async () => [],
  $disconnect: async () => {},
  user: {
    findFirst: async ({
      where,
    }: {
      where: { OR?: Array<{ id?: string; address?: string }> };
    }) => {
      const clauses = where.OR ?? [];
      return (
        dbState.users.find((u) =>
          clauses.some(
            (c) =>
              (c.id && u.id === c.id) || (c.address && u.address === c.address),
          ),
        ) ?? null
      );
    },
    upsert: async ({
      where,
      update,
      create,
    }: {
      where: { id: string };
      update?: { address?: string };
      create: {
        id: string;
        address: string;
        usdtBalance?: number;
        tradeTokenBalance?: number;
      };
    }) => {
      let existing = dbState.users.find((u) => u.id === where.id);
      if (!existing) {
        const now = new Date();
        existing = {
          id: create.id,
          address: create.address,
          usdtBalance: create.usdtBalance ?? 0,
          tradeTokenBalance: create.tradeTokenBalance ?? 0,
          createdAt: now,
          updatedAt: now,
        };
        dbState.users.push(existing);
      } else if (update?.address !== undefined) {
        existing.address = update.address;
        existing.updatedAt = new Date();
      }
      return existing;
    },
    update: async ({
      where,
      data,
      select,
    }: {
      where: { id: string };
      data: {
        address?: string;
        usdtBalance?: BalanceMutation;
        tradeTokenBalance?: BalanceMutation;
      };
      select?: UserSelect;
    }) => {
      const user = dbState.users.find((u) => u.id === where.id);
      if (!user) throw new Error("User not found");
      if (data.address !== undefined) user.address = data.address;
      if (data.usdtBalance !== undefined) {
        user.usdtBalance = applyBalanceMutation(
          user.usdtBalance,
          data.usdtBalance,
        );
      }
      if (data.tradeTokenBalance !== undefined) {
        user.tradeTokenBalance = applyBalanceMutation(
          user.tradeTokenBalance,
          data.tradeTokenBalance,
        );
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
        usdtBalance?: { gte: number };
        tradeTokenBalance?: { gte: number };
      };
      data: {
        usdtBalance?: BalanceMutation;
        tradeTokenBalance?: BalanceMutation;
      };
    }) => {
      const user = dbState.users.find((u) => u.id === where.id);
      if (!user) return { count: 0 };
      if (
        where.usdtBalance?.gte !== undefined &&
        user.usdtBalance < where.usdtBalance.gte
      ) {
        return { count: 0 };
      }
      if (
        where.tradeTokenBalance?.gte !== undefined &&
        user.tradeTokenBalance < where.tradeTokenBalance.gte
      ) {
        return { count: 0 };
      }
      if (data.usdtBalance !== undefined) {
        user.usdtBalance = applyBalanceMutation(
          user.usdtBalance,
          data.usdtBalance,
        );
      }
      if (data.tradeTokenBalance !== undefined) {
        user.tradeTokenBalance = applyBalanceMutation(
          user.tradeTokenBalance,
          data.tradeTokenBalance,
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
    count: async () => dbState.users.length,
  },
  tokenConversion: {
    create: async ({
      data,
    }: {
      data: {
        userId: string;
        direction: MockConversionDirection;
        amount: number;
      };
    }) => {
      const conversion: MockTokenConversion = {
        id: `conv-${idCounter++}`,
        userId: data.userId,
        direction: data.direction,
        amount: data.amount,
        createdAt: nextTimestamp(),
      };
      dbState.tokenConversions.push(conversion);
      return conversion;
    },
    findMany: async ({
      where,
      take,
      skip,
    }: {
      where: {
        userId: string;
        direction?: MockConversionDirection;
      };
      take?: number;
      skip?: number;
    }) => {
      return dbState.tokenConversions
        .filter((c) => {
          if (c.userId !== where.userId) return false;
          if (where.direction && c.direction !== where.direction) return false;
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
    }: {
      where?: { resolution?: null | { not: null } };
    } = {}) => {
      return dbState.markets
        .filter((m) => {
          if (!where || where.resolution === undefined) return true;
          if (where.resolution === null) return m.resolution === null;
          return m.resolution !== null;
        })
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    },
    findUnique: async ({ where }: { where: { id: string } }) =>
      dbState.markets.find((m) => m.id === where.id) ?? null,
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
      where: { id: string; totalQty?: { gte: number } };
      data: { totalQty: { decrement: number } };
    }) => {
      const market = dbState.markets.find((m) => m.id === where.id);
      if (!market) return { count: 0 };
      if (
        where.totalQty?.gte !== undefined &&
        market.totalQty < where.totalQty.gte
      ) {
        return { count: 0 };
      }
      market.totalQty -= data.totalQty.decrement;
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
      create: { userId: string; marketId: string; type: "Yes" | "No"; qty: number };
      update: { qty: { increment: number } };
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
          ...create,
        };
        dbState.positions.push(existing);
      } else {
        existing.qty += update.qty.increment;
      }
      return existing;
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
      data: { qty: { decrement: number } | number };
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
        if (typeof data.qty === "number") {
          pos.qty = data.qty;
        } else {
          pos.qty -= data.qty.decrement;
        }
      }
      return { count: matches.length };
    },
    findMany: async ({
      where,
    }: {
      where: { userId: string; marketId?: string; qty?: { gt: number } };
    }) =>
      dbState.positions
        .filter((p) => {
          if (p.userId !== where.userId) return false;
          if (where.marketId && p.marketId !== where.marketId) return false;
          if (where.qty?.gt !== undefined && p.qty <= where.qty.gt) return false;
          return true;
        })
        .map((p) => ({
          ...p,
          market: dbState.markets.find((m) => m.id === p.marketId) ?? null,
        })),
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
      const ids =
        typeof where.id === "string" ? [where.id] : where.id.in;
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
      take,
      skip,
    }: {
      where: {
        userId: string;
        marketId?: string;
        orderType?: MockOrder["orderType"];
        status?: MockOrder["status"];
      };
      take?: number;
      skip?: number;
    }) => {
      const filtered = dbState.orders
        .filter((o) => {
          if (o.userId !== where.userId) return false;
          if (where.marketId && o.marketId !== where.marketId) return false;
          if (where.orderType && o.orderType !== where.orderType) return false;
          if (where.status && o.status !== where.status) return false;
          return true;
        })
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(skip ?? 0, (skip ?? 0) + (take ?? 50));

      return filtered.map((o) => ({
        ...o,
        market: dbState.markets.find((m) => m.id === o.marketId) ?? null,
      }));
    },
  },
};

const mockPrisma = {
  ...mockPrismaTables,
  $transaction: async <T>(
    fn: (tx: typeof mockPrismaTables) => Promise<T>,
  ): Promise<T> => {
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
  ConversionDirection: {
    UsdtToTradeToken: "UsdtToTradeToken",
    TradeTokenToUsdt: "TradeTokenToUsdt",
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
  createClient: () => ({
    auth: {
      getUser: async (token?: string) => {
        const entry = token ? authState.tokens[token] : undefined;
        if (!entry) {
          return { data: { user: null }, error: new Error("Invalid token") };
        }
        return { data: { user: entry.user }, error: entry.error };
      },
    },
  }),
}));

const { app } = await import("./index");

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
    delete process.env.ADMIN_SECRET;
    delete process.env.ALLOW_ADMIN_BOOTSTRAP;
    process.env.ADMIN_ADDRESSES = DEFAULT_TEST_ADMIN_ADDRESS;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  beforeEach(() => {
    process.env.NODE_ENV = "test";
    process.env.ADMIN_ADDRESSES = DEFAULT_TEST_ADMIN_ADDRESS;
    delete process.env.ADMIN_SECRET;
    delete process.env.ALLOW_ADMIN_BOOTSTRAP;
    resetAdminState({ deleteFile: true });

    const now = new Date();
    idCounter = 10;
    dbState = {
      users: [
        {
          id: "user-alice",
          address: "AliceWa11et1111111111111111111111111111111",
          usdtBalance: 10000,
          tradeTokenBalance: 0,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "user-bob",
          address: "BobWa11et111111111111111111111111111111111",
          usdtBalance: 10000,
          tradeTokenBalance: 0,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "user-admin",
          address: DEFAULT_TEST_ADMIN_ADDRESS,
          usdtBalance: 50000,
          tradeTokenBalance: 0,
          createdAt: now,
          updatedAt: now,
        },
      ],
      tokenConversions: [],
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

  it("handles health, market listing/filtering, detail, orderbook, and 404 routes", async () => {
    const health = await api("/health");
    expect(health.status).toBe(200);
    expect(health.json).toEqual({ status: "ok" });

    const allMarkets = await api("/markets");
    expect(allMarkets.status).toBe(200);
    expect((allMarkets.json.markets as unknown[]).length).toBe(2);

    const openOnly = await api("/markets?status=open");
    expect(openOnly.status).toBe(200);
    expect((openOnly.json.markets as Array<{ id: string }>).map((m) => m.id)).toEqual(["market-open"]);

    const resolvedOnly = await api("/markets?status=resolved");
    expect(resolvedOnly.status).toBe(200);
    expect((resolvedOnly.json.markets as Array<{ id: string }>).map((m) => m.id)).toEqual(["market-closed"]);

    const invalidFilter = await api("/markets?status=pending");
    expect(invalidFilter.status).toBe(400);

    const detail = await api("/markets/market-open");
    expect(detail.status).toBe(200);
    expect((detail.json.market as { id: string }).id).toBe("market-open");

    const book = await api("/markets/market-open/orderbook");
    expect(book.status).toBe(200);
    expect(book.json.yes).toEqual({ bids: [], asks: [], bestBid: null, bestAsk: null });

    const missingMarket = await api("/markets/does-not-exist");
    expect(missingMarket.status).toBe(404);

    const unknownRoute = await api("/unknown-endpoint");
    expect(unknownRoute.status).toBe(404);
  });

  it("validates auth headers, /me & /balance dual-balance payloads, auto-creates users, and leaves /admin/* routes 404", async () => {
    expect((await api("/me")).status).toBe(401);
    expect((await api("/balance")).status).toBe(401);
    expect((await api("/balance", { token: "Bearer   " })).status).toBe(401);
    expect((await api("/balance", { token: "Bearer unknown-jwt" })).status).toBe(401);

    authState.tokens["no-wallet"] = {
      user: { id: "user-nowallet", user_metadata: {} },
      error: null,
    };
    expect((await api("/balance", { token: "Bearer no-wallet" })).status).toBe(403);

    const aliceMe = await api("/me", { token: "Bearer token-alice" });
    expect(aliceMe.status).toBe(200);
    expect(aliceMe.json).toEqual({
      id: "user-alice",
      address: "AliceWa11et1111111111111111111111111111111",
      usdtBalance: 10000,
      tradeTokenBalance: 0,
    });

    const aliceBal = await api("/balance", { token: "Bearer token-alice" });
    expect(aliceBal.status).toBe(200);
    expect(aliceBal.json).toEqual(aliceMe.json);

    authState.tokens["new-user"] = {
      user: {
        id: "user-charlie",
        user_metadata: { custom_claims: { address: "CharlieWallet123" } },
      },
      error: null,
    };
    const newBal = await api("/balance", { token: "Bearer new-user" });
    expect(newBal.status).toBe(200);
    expect(newBal.json).toEqual({
      id: "user-charlie",
      address: "CharlieWallet123",
      usdtBalance: 0,
      tradeTokenBalance: 0,
    });

    // Removed web admin routes are not exposed -> 404
    expect((await api("/admin/state", { token: "Bearer token-admin" })).status).toBe(404);
    expect((await api("/admin/claim", { method: "POST", token: "Bearer token-alice" })).status).toBe(404);
    expect(
      (await api("/admin/credit", {
        method: "POST",
        token: "Bearer token-admin",
        body: { amount: 1000 },
      })).status,
    ).toBe(404);
    expect(
      (await api("/admin/markets", {
        method: "POST",
        token: "Bearer token-admin",
        body: { name: "Blocked", description: "Should be 404" },
      })).status,
    ).toBe(404);

    const badJson = await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      rawBody: "{not-valid-json",
    });
    expect(badJson.status).toBe(400);

    const arrayBody = await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      body: [1, 2, 3],
    });
    expect(arrayBody.status).toBe(400);
  });

  it("rejects POST /buy and POST /split when user has usdtBalance=10000 but tradeTokenBalance=0", async () => {
    expect(dbState.users[0]?.usdtBalance).toBe(10000);
    expect(dbState.users[0]?.tradeTokenBalance).toBe(0);

    const buyAttempt = await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 5, price: 50, type: "Yes" },
    });
    expect(buyAttempt.status).toBe(400);
    expect(String(buyAttempt.json.error)).toContain("Insufficient trade token balance");

    const splitAttempt = await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 10 },
    });
    expect(splitAttempt.status).toBe(400);
    expect(String(splitAttempt.json.error)).toContain("Insufficient trade token balance");

    // Verify no balances, orders, positions, or market totalQty were mutated
    expect(dbState.users[0]?.usdtBalance).toBe(10000);
    expect(dbState.users[0]?.tradeTokenBalance).toBe(0);
    expect(dbState.orders).toHaveLength(0);
    expect(dbState.positions).toHaveLength(0);
    expect(dbState.markets[0]?.totalQty).toBe(0);
  });

  it("supports POST /convert, /convert/to-tokens, /convert/to-usdt, and GET /conversions at any time", async () => {
    const initialSystemTotal = totalSystemCollateral();

    // 1. Convert USDT -> Trade Tokens via POST /convert ("usdt_to_token")
    const conv1 = await api("/convert", {
      method: "POST",
      token: "Bearer token-alice",
      body: { direction: "usdt_to_token", amount: 4000 },
    });
    expect(conv1.status).toBe(200);
    expect(conv1.json.direction).toBe("UsdtToTradeToken");
    expect(conv1.json.amount).toBe(4000);
    expect(conv1.json.updatedUser).toEqual({
      id: "user-alice",
      address: "AliceWa11et1111111111111111111111111111111",
      usdtBalance: 6000,
      tradeTokenBalance: 4000,
    });
    expect(conv1.json.conversion).toMatchObject({
      userId: "user-alice",
      direction: "UsdtToTradeToken",
      amount: 4000,
    });

    // 2. Convert USDT -> Trade Tokens via POST /convert/to-tokens
    const conv2 = await api("/convert/to-tokens", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 2500 },
    });
    expect(conv2.status).toBe(200);
    expect(conv2.json.direction).toBe("UsdtToTradeToken");
    expect(conv2.json.updatedUser).toEqual({
      id: "user-alice",
      address: "AliceWa11et1111111111111111111111111111111",
      usdtBalance: 3500,
      tradeTokenBalance: 6500,
    });

    // 3. Open a market position (market is open & Alice holds resting order + shares)
    await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 10 },
    });
    await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 5, price: 40, type: "Yes" },
    });
    // Remaining tradeTokenBalance = 6500 - 1000 - 200 = 5300

    // 4. Convert Trade Tokens back to USDT DURING open market via POST /convert/to-usdt
    const conv3 = await api("/convert/to-usdt", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 1300 },
    });
    expect(conv3.status).toBe(200);
    expect(conv3.json.direction).toBe("TradeTokenToUsdt");
    expect(conv3.json.updatedUser).toEqual({
      id: "user-alice",
      address: "AliceWa11et1111111111111111111111111111111",
      usdtBalance: 4800,
      tradeTokenBalance: 4000,
    });

    // 5. Also convert via POST /convert with Prisma enum string "TradeTokenToUsdt" & "UsdtToTradeToken"
    const conv4 = await api("/convert", {
      method: "POST",
      token: "Bearer token-alice",
      body: { direction: "TradeTokenToUsdt", amount: 500 },
    });
    expect(conv4.status).toBe(200);
    expect((conv4.json.updatedUser as MockUser).usdtBalance).toBe(5300);
    expect((conv4.json.updatedUser as MockUser).tradeTokenBalance).toBe(3500);

    // Bob performs a conversion too to test per-user isolation in GET /conversions
    const bobConv = await api("/convert", {
      method: "POST",
      token: "Bearer token-bob",
      body: { direction: "UsdtToTradeToken", amount: 1000 },
    });
    expect(bobConv.status).toBe(200);

    // GET /conversions returns Alice's 4 conversions newest-first, isolated from Bob's
    const allAliceConversions = await api("/conversions", {
      token: "Bearer token-alice",
    });
    expect(allAliceConversions.status).toBe(200);
    const aliceList = allAliceConversions.json.conversions as MockTokenConversion[];
    expect(aliceList).toHaveLength(4);
    expect(aliceList.every((c) => c.userId === "user-alice")).toBe(true);
    expect(aliceList.map((c) => c.amount)).toEqual([500, 1300, 2500, 4000]);
    expect(allAliceConversions.json.pagination).toEqual({ limit: 50, offset: 0 });

    // Filtered & paginated GET /conversions
    const filteredToTokens = await api(
      "/conversions?direction=usdt_to_token&limit=1&offset=1",
      { token: "Bearer token-alice" },
    );
    expect(filteredToTokens.status).toBe(200);
    expect(filteredToTokens.json.pagination).toEqual({ limit: 1, offset: 1 });
    expect((filteredToTokens.json.conversions as MockTokenConversion[])[0]?.amount).toBe(
      4000,
    );

    const filteredToUsdt = await api(
      "/conversions?direction=TradeTokenToUsdt",
      { token: "Bearer token-alice" },
    );
    expect(filteredToUsdt.status).toBe(200);
    expect(
      (filteredToUsdt.json.conversions as MockTokenConversion[]).map((c) => c.amount),
    ).toEqual([500, 1300]);

    // Invalid GET /conversions query parameters rejected
    expect(
      (await api("/conversions?direction=bogus", { token: "Bearer token-alice" }))
        .status,
    ).toBe(400);
    expect(
      (await api("/conversions?limit=0", { token: "Bearer token-alice" })).status,
    ).toBe(400);
    expect(
      (await api("/conversions?limit=101", { token: "Bearer token-alice" }))
        .status,
    ).toBe(400);
    expect(
      (await api("/conversions?offset=-1", { token: "Bearer token-alice" })).status,
    ).toBe(400);

    // Cancel & merge return trade tokens into tradeTokenBalance, then convert everything back to USDT
    const bidId = dbState.orders.find((o) => o.orderType === "Buy")?.id;
    expect(bidId).toBeTruthy();
    await api("/cancel", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", orderId: bidId },
    });
    await api("/merge", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 10 },
    });
    expect(totalSystemCollateral()).toBe(initialSystemTotal);
  });

  it("enforces conversion edge cases: invalid inputs, int32 overflow rollback, insufficient funds, and double-conversion races", async () => {
    // Invalid amounts & directions
    for (const amount of [0, -100, 12.5, "100", null, MAX_POSTGRES_INT32 + 1]) {
      expect(
        (await api("/convert/to-tokens", {
          method: "POST",
          token: "Bearer token-alice",
          body: { amount },
        })).status,
      ).toBe(400);
    }

    for (const direction of [undefined, null, "", "usdt_to_eth", 123]) {
      expect(
        (await api("/convert", {
          method: "POST",
          token: "Bearer token-alice",
          body: { direction, amount: 100 },
        })).status,
      ).toBe(400);
    }

    // Insufficient USDT
    expect(
      (await api("/convert/to-tokens", {
        method: "POST",
        token: "Bearer token-alice",
        body: { amount: 10001 },
      })).status,
    ).toBe(400);

    // Insufficient trade tokens
    expect(
      (await api("/convert/to-usdt", {
        method: "POST",
        token: "Bearer token-alice",
        body: { amount: 1 },
      })).status,
    ).toBe(400);

    expect(dbState.tokenConversions).toHaveLength(0);

    // Int32 target balance overflow rolls back source debit cleanly (USDT -> Trade Tokens)
    dbState.users[0]!.usdtBalance = 500;
    dbState.users[0]!.tradeTokenBalance = MAX_POSTGRES_INT32;
    const overflowTokens = await api("/convert/to-tokens", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 1 },
    });
    expect(overflowTokens.status).toBe(400);
    expect(String(overflowTokens.json.error)).toContain("maximum integer limit");
    expect(dbState.users[0]?.usdtBalance).toBe(500);
    expect(dbState.users[0]?.tradeTokenBalance).toBe(MAX_POSTGRES_INT32);
    expect(dbState.tokenConversions).toHaveLength(0);

    // Int32 target balance overflow rolls back source debit cleanly (Trade Tokens -> USDT)
    dbState.users[0]!.usdtBalance = MAX_POSTGRES_INT32;
    dbState.users[0]!.tradeTokenBalance = 500;
    const overflowUsdt = await api("/convert/to-usdt", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 1 },
    });
    expect(overflowUsdt.status).toBe(400);
    expect(String(overflowUsdt.json.error)).toContain("maximum integer limit");
    expect(dbState.users[0]?.usdtBalance).toBe(MAX_POSTGRES_INT32);
    expect(dbState.users[0]?.tradeTokenBalance).toBe(500);
    expect(dbState.tokenConversions).toHaveLength(0);

    // Concurrent double-conversion race condition (USDT -> Trade Tokens)
    dbState.users[0]!.usdtBalance = 5000;
    dbState.users[0]!.tradeTokenBalance = 0;

    const [t1, t2] = await Promise.all([
      api("/convert/to-tokens", {
        method: "POST",
        token: "Bearer token-alice",
        body: { amount: 3000 },
      }),
      api("/convert/to-tokens", {
        method: "POST",
        token: "Bearer token-alice",
        body: { amount: 3000 },
      }),
    ]);
    expect([t1.status, t2.status].sort()).toEqual([200, 400]);
    expect(dbState.users[0]?.usdtBalance).toBe(2000);
    expect(dbState.users[0]?.tradeTokenBalance).toBe(3000);
    expect(dbState.tokenConversions).toHaveLength(1);

    // Concurrent double-conversion race condition (Trade Tokens -> USDT)
    const [u1, u2] = await Promise.all([
      api("/convert/to-usdt", {
        method: "POST",
        token: "Bearer token-alice",
        body: { amount: 2000 },
      }),
      api("/convert/to-usdt", {
        method: "POST",
        token: "Bearer token-alice",
        body: { amount: 2000 },
      }),
    ]);
    expect([u1.status, u2.status].sort()).toEqual([200, 400]);
    expect(dbState.users[0]?.usdtBalance).toBe(4000);
    expect(dbState.users[0]?.tradeTokenBalance).toBe(1000);
    expect(dbState.tokenConversions).toHaveLength(2);
  });

  it("supports split and merge using tradeTokenBalance only (leaving usdtBalance untouched) with edge-case checks", async () => {
    // Convert Alice's 10000 USDT -> 10000 Trade Tokens
    await api("/convert/to-tokens", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 10000 },
    });

    // Invalid amounts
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

    // Split on resolved market rejected
    expect(
      (await api("/split", {
        method: "POST",
        token: "Bearer token-alice",
        body: { marketId: "market-closed", amount: 5 },
      })).status,
    ).toBe(400);

    // Insufficient trade tokens for 101 pairs (10100 > 10000)
    expect(
      (await api("/split", {
        method: "POST",
        token: "Bearer token-alice",
        body: { marketId: "market-open", amount: 101 },
      })).status,
    ).toBe(400);

    // Valid split of 20 pairs (2000 trade tokens)
    const splitRes = await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 20 },
    });
    expect(splitRes.status).toBe(200);
    expect((splitRes.json.updatedUser as MockUser).usdtBalance).toBe(0);
    expect((splitRes.json.updatedUser as MockUser).tradeTokenBalance).toBe(8000);
    expect((splitRes.json.yesPosition as MockPosition).qty).toBe(20);
    expect((splitRes.json.noPosition as MockPosition).qty).toBe(20);
    expect((splitRes.json.market as MockMarket).totalQty).toBe(20);

    // Merge too many shares rejected and rolls back cleanly
    const overMerge = await api("/merge", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 25 },
    });
    expect(overMerge.status).toBe(400);
    expect(dbState.users[0]?.tradeTokenBalance).toBe(8000);

    // Valid merge of 8 pairs -> proceeds go to tradeTokenBalance (+800), NOT usdtBalance
    const mergeRes = await api("/merge", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 8 },
    });
    expect(mergeRes.status).toBe(200);
    expect((mergeRes.json.updatedUser as MockUser).usdtBalance).toBe(0);
    expect((mergeRes.json.updatedUser as MockUser).tradeTokenBalance).toBe(8800);
    expect((mergeRes.json.yesPosition as MockPosition).qty).toBe(12);
    expect((mergeRes.json.noPosition as MockPosition).qty).toBe(12);
    expect((mergeRes.json.market as MockMarket).totalQty).toBe(12);
  });

  it("validates buy/sell price bounds (1..99), matching, price improvement, self-trade rollback, and cancel into tradeTokenBalance", async () => {
    // Convert Alice & Bob USDT -> Trade Tokens
    await api("/convert/to-tokens", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 10000 },
    });
    await api("/convert/to-tokens", {
      method: "POST",
      token: "Bearer token-bob",
      body: { amount: 10000 },
    });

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

    // Sell requires explicit side and rejects insufficient shares
    expect(
      (await api("/sell", {
        method: "POST",
        token: "Bearer token-alice",
        body: { marketId: "market-open", amount: 5, price: 60 },
      })).status,
    ).toBe(400);
    expect(
      (await api("/sell", {
        method: "POST",
        token: "Bearer token-alice",
        body: { marketId: "market-open", amount: 5, price: 60, type: "Yes" },
      })).status,
    ).toBe(400);

    // Alice splits 10 pairs -> 10 Yes, 10 No, tradeTokenBalance 9000
    await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 10 },
    });

    // Alice places resting Sell 6 Yes @ 60 (4 Yes left available)
    const sellAsk = await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 6, price: 60, type: "Yes" },
    });
    expect(sellAsk.status).toBe(200);
    expect(sellAsk.json.status).toBe("Open");
    expect((sellAsk.json.updatedPosition as MockPosition).qty).toBe(4);
    const aliceAskId = (sellAsk.json.orderHistory as MockOrder).id;

    // Alice tries to cross her own ask -> 400 and rolls back tradeTokenBalance escrow!
    const selfTrade = await api("/buy", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", amount: 2, price: 65, type: "Yes" },
    });
    expect(selfTrade.status).toBe(400);
    expect(dbState.users[0]?.tradeTokenBalance).toBe(9000);
    expect(dbState.users[0]?.usdtBalance).toBe(0);

    // Bob places Buy 10 Yes @ 70 -> fills 6 against Alice @ 60 (price improvement refund 60!), rests 4 @ 70
    const bobBuy = await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", amount: 10, price: 70, type: "Yes" },
    });
    expect(bobBuy.status).toBe(200);
    expect(bobBuy.json.status).toBe("Partial");
    expect(bobBuy.json.filledQty).toBe(6);
    expect(bobBuy.json.remainingQty).toBe(4);
    expect(bobBuy.json.actualCost).toBe(360);
    expect(bobBuy.json.refund).toBe(60);
    // Bob started with 10000 trade tokens: paid 360 + 280 escrowed = 9360 tradeTokenBalance, 0 usdtBalance
    expect((bobBuy.json.updatedUser as MockUser).usdtBalance).toBe(0);
    expect((bobBuy.json.updatedUser as MockUser).tradeTokenBalance).toBe(9360);
    expect((bobBuy.json.position as MockPosition).qty).toBe(6);
    // Alice received 360 from /sell fill into tradeTokenBalance -> 9360, usdtBalance stays 0
    expect(dbState.users[0]?.tradeTokenBalance).toBe(9360);
    expect(dbState.users[0]?.usdtBalance).toBe(0);

    // Alice's ask order history should now be Filled
    const aliceHistory = await api("/history?orderType=Sell", {
      token: "Bearer token-alice",
    });
    expect((aliceHistory.json.orders as MockOrder[])[0]?.status).toBe("Filled");
    expect((aliceHistory.json.orders as MockOrder[])[0]?.filledQty).toBe(6);
    expect(aliceAskId).toBeTruthy();

    // Alice cannot cancel Bob's resting bid -> 403
    const bobBidId = (bobBuy.json.orderHistory as MockOrder).id;
    const stealCancel = await api("/cancel", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId: "market-open", orderId: bobBidId },
    });
    expect(stealCancel.status).toBe(403);

    // Bob cancels remaining 4 @ 70 -> refunds 280 trade tokens into tradeTokenBalance -> 9640
    const bobCancel = await api("/cancel", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", orderId: bobBidId },
    });
    expect(bobCancel.status).toBe(200);
    expect(bobCancel.json.refundedTokens).toBe(280);
    expect((bobCancel.json.updatedUser as MockUser).usdtBalance).toBe(0);
    expect((bobCancel.json.updatedUser as MockUser).tradeTokenBalance).toBe(9640);

    // Cancelling same order again -> 404
    const doubleCancel = await api("/cancel", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId: "market-open", orderId: bobBidId },
    });
    expect(doubleCancel.status).toBe(404);
  });

  it("handles market creation, resolution, redeem into tradeTokenBalance, post-settlement USDT conversion, and exact balance conservation", async () => {
    const initialTotalAllUsers = totalSystemCollateral();

    // Alice & Bob each convert 10000 USDT -> 10000 Trade Tokens
    await api("/convert/to-tokens", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 10000 },
    });
    await api("/convert/to-tokens", {
      method: "POST",
      token: "Bearer token-bob",
      body: { amount: 10000 },
    });

    // Non-admin Alice is rejected with 403 on market creation
    const deniedCreate = await api("/markets", {
      method: "POST",
      token: "Bearer token-alice",
      body: {
        name: "Unauthorized market",
        description: "Should fail",
      },
    });
    expect(deniedCreate.status).toBe(403);

    // Admin creates a new market using name + description (resolutionDescription defaults to description)
    const createRes = await api("/markets", {
      method: "POST",
      token: "Bearer token-admin",
      body: {
        name: "ETH > $5k?",
        description: "Ethereum price target",
      },
    });
    expect(createRes.status).toBe(201);
    const createdMarket = createRes.json.market as MockMarket;
    expect(createdMarket.title).toBe("ETH > $5k?");
    expect(createdMarket.resolutionDescription).toBe("Ethereum price target");
    const marketId = createdMarket.id;

    // Also verify ADMIN_SECRET x-admin-key and whitespace resolutionDescription fallback
    process.env.ADMIN_SECRET = "market-secret";
    const keyCreateRes = await api("/markets", {
      method: "POST",
      token: "Bearer token-bob",
      adminKey: "market-secret",
      body: {
        title: "Fed rate cut?",
        description: "FOMC Q4 decision",
        resolutionDescription: "   ",
      },
    });
    expect(keyCreateRes.status).toBe(201);
    expect((keyCreateRes.json.market as MockMarket).resolutionDescription).toBe(
      "FOMC Q4 decision",
    );

    // Alice splits 10 pairs (-1000 -> 9000 trade tokens), sells 5 Yes @ 55 (filled)
    await api("/split", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId, amount: 10 },
    });
    await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId, amount: 5, price: 55, type: "Yes" },
    });
    // Bob buys 5 Yes @ 55 (-275 -> 9725 trade tokens; Alice gets +275 -> 9275 trade tokens)
    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId, amount: 5, price: 55, type: "Yes" },
    });
    // Alice places resting Sell 5 Yes @ 80 (5 Yes escrowed), Bob places resting Buy 2 No @ 30 (60 trade tokens escrowed)
    await api("/sell", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId, amount: 5, price: 80, type: "Yes" },
    });
    await api("/buy", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId, amount: 2, price: 30, type: "No" },
    });

    // Cannot redeem before resolution
    expect(
      (await api("/redeem", {
        method: "POST",
        token: "Bearer token-bob",
        body: { marketId },
      })).status,
    ).toBe(400);

    // Non-creator, non-admin Bob cannot resolve market -> 403
    expect(
      (await api(`/markets/${marketId}/resolve`, {
        method: "POST",
        token: "Bearer token-bob",
        body: { resolution: "Yes" },
      })).status,
    ).toBe(403);

    // Admin resolves market to Yes -> auto-cancels Alice's resting ask (restores 5 Yes) and Bob's resting bid (refunds 60 trade tokens)
    const resolveRes = await api(`/markets/${marketId}/resolve`, {
      method: "POST",
      token: "Bearer token-admin",
      body: { resolution: "Yes" },
    });
    expect(resolveRes.status).toBe(200);
    expect(resolveRes.json.cancelledOrdersCount).toBe(2);
    expect(dbState.users[1]?.tradeTokenBalance).toBe(9725);
    expect(dbState.users[1]?.usdtBalance).toBe(0);

    // Cannot resolve again -> 400
    expect(
      (await api(`/markets/${marketId}/resolve`, {
        method: "POST",
        token: "Bearer token-admin",
        body: { resolution: "No" },
      })).status,
    ).toBe(400);

    // Alice redeems her 5 restored Yes shares (+500 trade tokens, usdtBalance remains 0)
    const aliceRedeem = await api("/redeem", {
      method: "POST",
      token: "Bearer token-alice",
      body: { marketId },
    });
    expect(aliceRedeem.status).toBe(200);
    expect(aliceRedeem.json.redeemedQty).toBe(5);
    expect(aliceRedeem.json.payout).toBe(500);
    expect((aliceRedeem.json.updatedUser as MockUser).usdtBalance).toBe(0);
    expect((aliceRedeem.json.updatedUser as MockUser).tradeTokenBalance).toBe(9775);

    // Bob redeems his 5 Yes shares (+500 trade tokens -> 10225, usdtBalance remains 0)
    const bobRedeem = await api("/redeem", {
      method: "POST",
      token: "Bearer token-bob",
      body: { marketId },
    });
    expect(bobRedeem.status).toBe(200);
    expect(bobRedeem.json.redeemedQty).toBe(5);
    expect(bobRedeem.json.payout).toBe(500);
    expect((bobRedeem.json.updatedUser as MockUser).usdtBalance).toBe(0);
    expect((bobRedeem.json.updatedUser as MockUser).tradeTokenBalance).toBe(10225);

    // Double redeem rejected!
    expect(
      (await api("/redeem", {
        method: "POST",
        token: "Bearer token-bob",
        body: { marketId },
      })).status,
    ).toBe(400);

    // Both Alice & Bob convert all trade tokens (including Bob's +225 profit) back to USDT after settlement
    const aliceCashOut = await api("/convert/to-usdt", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 9775 },
    });
    expect(aliceCashOut.status).toBe(200);
    expect(aliceCashOut.json.updatedUser).toMatchObject({
      usdtBalance: 9775,
      tradeTokenBalance: 0,
    });

    const bobCashOut = await api("/convert/to-usdt", {
      method: "POST",
      token: "Bearer token-bob",
      body: { amount: 10225 },
    });
    expect(bobCashOut.status).toBe(200);
    expect(bobCashOut.json.updatedUser).toMatchObject({
      usdtBalance: 10225,
      tradeTokenBalance: 0,
    });

    // Exact collateral conservation across all users: sum(usdtBalance + tradeTokenBalance) is unchanged
    expect(totalSystemCollateral()).toBe(initialTotalAllUsers);
  });

  it("prevents concurrent double-spend and double-fill race conditions", async () => {
    // Alice converts 500 -> Trade Tokens, splits 5 pairs, and sells 5 Yes @ 50
    await api("/convert/to-tokens", {
      method: "POST",
      token: "Bearer token-alice",
      body: { amount: 500 },
    });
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

    // Bob races two simultaneous Buy 5 Yes @ 50 orders; only 5 shares are in the ask book
    // Give Bob only 300 trade tokens so he can afford at most 6 shares total across both requests
    dbState.users[1]!.usdtBalance = 10000;
    dbState.users[1]!.tradeTokenBalance = 300;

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

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 400]);
    expect(dbState.users[1]?.tradeTokenBalance).toBe(50);
    expect(dbState.users[1]?.usdtBalance).toBe(10000);

    // Check positions and history endpoints
    const posRes = await api("/position?marketId=market-open", {
      token: "Bearer token-bob",
    });
    expect(posRes.status).toBe(200);
    expect((posRes.json.positions as MockPosition[])[0]?.qty).toBe(5);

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
});
