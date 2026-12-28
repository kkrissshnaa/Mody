import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "db";
import type { CliIo } from "./admin-cli";

process.env.DATABASE_URL ??= "postgresql://user:pass@localhost:5432/test";

const { getCliHelpText, parseCliArgs, runAdminCli } = await import(
  "./admin-cli"
);

interface MockUser {
  id: string;
  address: string;
  usdtBalance: number;
  tradeTokenBalance: number;
  createdAt: Date;
  updatedAt: Date;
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
  status: "Open" | "Partial" | "Filled" | "Cancelled";
}

interface MockCliState {
  users: MockUser[];
  markets: MockMarket[];
  positions: MockPosition[];
  orders: MockOrder[];
}

function createMockCliDb(initial?: Partial<MockCliState>) {
  let idSeq = 1;
  let state: MockCliState = {
    users: (initial?.users ?? []).map((u) => ({ ...u })),
    markets: (initial?.markets ?? []).map((m) => ({
      ...m,
      yesOrderbook: structuredClone(m.yesOrderbook),
      noOrderbook: structuredClone(m.noOrderbook),
    })),
    positions: (initial?.positions ?? []).map((p) => ({ ...p })),
    orders: (initial?.orders ?? []).map((o) => ({ ...o })),
  };

  function cloneState(src: MockCliState): MockCliState {
    return {
      users: src.users.map((u) => ({ ...u })),
      markets: src.markets.map((m) => ({
        ...m,
        yesOrderbook: structuredClone(m.yesOrderbook),
        noOrderbook: structuredClone(m.noOrderbook),
      })),
      positions: src.positions.map((p) => ({ ...p })),
      orders: src.orders.map((o) => ({ ...o })),
    };
  }

  const tables = {
    $queryRaw: async () => [],
    user: {
      findUnique: async ({
        where,
      }: {
        where: { id?: string; address?: string };
      }) =>
        state.users.find(
          (u) =>
            (where.id !== undefined && u.id === where.id) ||
            (where.address !== undefined && u.address === where.address),
        ) ?? null,
      create: async ({
        data,
      }: {
        data: {
          address: string;
          usdtBalance: number;
          tradeTokenBalance: number;
        };
      }) => {
        const now = new Date();
        const user: MockUser = {
          id: `user-${idSeq++}`,
          address: data.address,
          usdtBalance: data.usdtBalance,
          tradeTokenBalance: data.tradeTokenBalance,
          createdAt: now,
          updatedAt: now,
        };
        state.users.push(user);
        return user;
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: {
          usdtBalance?: { increment?: number };
          tradeTokenBalance?: { increment?: number };
        };
      }) => {
        const user = state.users.find((u) => u.id === where.id);
        if (!user) throw new Error("User not found");
        if (data.usdtBalance?.increment !== undefined) {
          user.usdtBalance += data.usdtBalance.increment;
        }
        if (data.tradeTokenBalance?.increment !== undefined) {
          user.tradeTokenBalance += data.tradeTokenBalance.increment;
        }
        user.updatedAt = new Date();
        return user;
      },
    },
    market: {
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
        const now = new Date(Date.now() + idSeq);
        const market: MockMarket = {
          id: `market-${idSeq++}`,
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
        state.markets.push(market);
        return market;
      },
      findMany: async ({
        where,
      }: {
        where?: { resolution?: null | { not: null } };
      } = {}) => {
        return state.markets
          .filter((m) => {
            if (!where || where.resolution === undefined) return true;
            if (where.resolution === null) return m.resolution === null;
            return m.resolution !== null;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      },
      findUnique: async ({ where }: { where: { id: string } }) =>
        state.markets.find((m) => m.id === where.id) ?? null,
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: {
          resolution?: "Yes" | "No" | null;
          yesOrderbook?: Record<string, unknown>;
          noOrderbook?: Record<string, unknown>;
        };
      }) => {
        const market = state.markets.find((m) => m.id === where.id);
        if (!market) throw new Error("Market not found");
        if (data.resolution !== undefined) {
          market.resolution = data.resolution;
        }
        if (data.yesOrderbook !== undefined) {
          market.yesOrderbook = structuredClone(data.yesOrderbook);
        }
        if (data.noOrderbook !== undefined) {
          market.noOrderbook = structuredClone(data.noOrderbook);
        }
        market.updatedAt = new Date();
        return market;
      },
    },
    position: {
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
        };
        update: { qty: { increment: number } };
      }) => {
        const key = where.userId_marketId_type;
        let pos = state.positions.find(
          (p) =>
            p.userId === key.userId &&
            p.marketId === key.marketId &&
            p.type === key.type,
        );
        if (!pos) {
          pos = { id: `pos-${idSeq++}`, ...create };
          state.positions.push(pos);
        } else {
          pos.qty += update.qty.increment;
        }
        return pos;
      },
    },
    orderHistory: {
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: { in: string[] } };
        data: { status: MockOrder["status"] };
      }) => {
        let count = 0;
        for (const ord of state.orders) {
          if (where.id.in.includes(ord.id)) {
            ord.status = data.status;
            count += 1;
          }
        }
        return { count };
      },
    },
  };

  const db = {
    ...tables,
    $transaction: async <T>(
      fn: (tx: typeof tables) => Promise<T>,
    ): Promise<T> => {
      const snapshot = cloneState(state);
      try {
        return await fn(tables);
      } catch (err) {
        state = snapshot;
        throw err;
      }
    },
  };

  return {
    db: db as unknown as PrismaClient,
    getState: () => state,
  };
}

function createScriptedIo(answers: string[] = []) {
  const queue = [...answers];
  const prompts: string[] = [];
  const logs: string[] = [];
  const errors: string[] = [];

  const io: CliIo = {
    ask: async (prompt: string) => {
      prompts.push(prompt);
      if (queue.length === 0) {
        throw new Error(`Unexpected prompt without scripted answer: ${prompt}`);
      }
      return queue.shift()!;
    },
    log: (line: string) => logs.push(line),
    error: (line: string) => errors.push(line),
  };

  return { io, prompts, logs, errors };
}

describe("parseCliArgs", () => {
  it("parses empty argv, commands, space-separated flags, = flags, -h/--help, and -- separator", () => {
    expect(parseCliArgs([])).toEqual({
      command: null,
      flags: {},
      positionals: [],
    });

    expect(
      parseCliArgs([
        "POST",
        "--name",
        "BTC > $100k?",
        "--description",
        "Spot price above 100k",
      ]),
    ).toEqual({
      command: "post",
      flags: {
        name: "BTC > $100k?",
        description: "Spot price above 100k",
      },
      positionals: [],
    });

    expect(
      parseCliArgs([
        "post",
        "--title=ETH=5k",
        "--description=Year end target",
        "--resolution=Coinbase",
      ]),
    ).toEqual({
      command: "post",
      flags: {
        title: "ETH=5k",
        description: "Year end target",
        resolution: "Coinbase",
      },
      positionals: [],
    });

    expect(parseCliArgs(["-h"])).toEqual({
      command: null,
      flags: { help: true },
      positionals: [],
    });

    expect(parseCliArgs(["--", "list", "--status", "open"])).toEqual({
      command: "list",
      flags: { status: "open" },
      positionals: [],
    });

    expect(
      parseCliArgs(["credit", "--address", "Wallet1", "--amount", "-50"]),
    ).toEqual({
      command: "credit",
      flags: { address: "Wallet1", amount: "-50" },
      positionals: [],
    });

    expect(
      parseCliArgs(["post", "--name", "--description", "My desc", "extra"]),
    ).toEqual({
      command: "post",
      flags: { name: true, description: "My desc" },
      positionals: ["extra"],
    });
  });
});

describe("runAdminCli", () => {
  it("prints help text for --help, -h, and help command", async () => {
    const { db } = createMockCliDb();
    for (const argv of [["--help"], ["-h"], ["help"]]) {
      const { io, logs, errors } = createScriptedIo();
      const code = await runAdminCli(argv, { db, io });
      expect(code).toBe(0);
      expect(errors).toHaveLength(0);
      expect(logs).toEqual([getCliHelpText()]);
    }
  });

  it("handles post command with --name + --description, --title, and optional --resolution", async () => {
    const { db, getState } = createMockCliDb();

    // --name + --description (resolutionDescription defaults to description)
    const io1 = createScriptedIo();
    const code1 = await runAdminCli(
      [
        "post",
        "--name",
        "BTC > $120k?",
        "--description",
        "Bitcoin above 120k by Dec 31",
      ],
      { db, io: io1.io },
    );
    expect(code1).toBe(0);
    expect(io1.errors).toHaveLength(0);
    expect(getState().markets[0]).toMatchObject({
      title: "BTC > $120k?",
      description: "Bitcoin above 120k by Dec 31",
      resolutionDescription: "Bitcoin above 120k by Dec 31",
    });

    // --title + --description + --resolution (and create alias)
    const io2 = createScriptedIo();
    const code2 = await runAdminCli(
      [
        "create",
        "--title",
        "SOL > $300?",
        "--description",
        "Solana price target",
        "--resolution",
        "Pyth SOL/USD daily close",
      ],
      { db, io: io2.io },
    );
    expect(code2).toBe(0);
    expect(io2.errors).toHaveLength(0);
    expect(getState().markets[1]).toMatchObject({
      title: "SOL > $300?",
      description: "Solana price target",
      resolutionDescription: "Pyth SOL/USD daily close",
    });
    expect(io2.logs.join("\n")).toContain("Pyth SOL/USD daily close");
  });

  it("handles list command for empty, all, --status open, and --status resolved", async () => {
    // Empty DB
    const emptyCtx = createMockCliDb();
    const emptyIo = createScriptedIo();
    expect(await runAdminCli(["list"], { db: emptyCtx.db, io: emptyIo.io })).toBe(
      0,
    );
    expect(emptyIo.logs).toEqual(["No predictions found."]);

    const now = new Date();
    const populated = createMockCliDb({
      markets: [
        {
          id: "m-open",
          title: "Open Prediction",
          description: "Open desc",
          resolutionDescription: "Open res",
          yesOrderbook: { bids: [], asks: [] },
          noOrderbook: { bids: [], asks: [] },
          totalQty: 5,
          resolution: null,
          creatorId: null,
          createdAt: new Date(now.getTime() + 10),
          updatedAt: now,
        },
        {
          id: "m-resolved",
          title: "Resolved Prediction",
          description: "Resolved desc",
          resolutionDescription: "Resolved res",
          yesOrderbook: { bids: [], asks: [] },
          noOrderbook: { bids: [], asks: [] },
          totalQty: 12,
          resolution: "Yes",
          creatorId: null,
          createdAt: new Date(now.getTime() + 20),
          updatedAt: now,
        },
      ],
    });

    // All markets
    const allIo = createScriptedIo();
    expect(await runAdminCli(["list"], { db: populated.db, io: allIo.io })).toBe(
      0,
    );
    const allOutput = allIo.logs.join("\n");
    expect(allOutput).toContain("[RESOLVED (Yes)] Resolved Prediction (m-resolved)");
    expect(allOutput).toContain("[OPEN] Open Prediction (m-open)");

    // --status open
    const openIo = createScriptedIo();
    expect(
      await runAdminCli(["list", "--status", "open"], {
        db: populated.db,
        io: openIo.io,
      }),
    ).toBe(0);
    const openOutput = openIo.logs.join("\n");
    expect(openOutput).toContain("Open Prediction");
    expect(openOutput).not.toContain("Resolved Prediction");

    // --status resolved
    const resolvedIo = createScriptedIo();
    expect(
      await runAdminCli(["list", "--status", "resolved"], {
        db: populated.db,
        io: resolvedIo.io,
      }),
    ).toBe(0);
    const resolvedOutput = resolvedIo.logs.join("\n");
    expect(resolvedOutput).toContain("Resolved Prediction");
    expect(resolvedOutput).not.toContain("Open Prediction");
  });

  it("handles resolve command (--id + --outcome Yes|No) and refunds resting orders", async () => {
    const now = new Date();
    const { db, getState } = createMockCliDb({
      users: [
        {
          id: "u-bidder",
          address: "BidderWallet111",
          usdtBalance: 0,
          tradeTokenBalance: 500,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "u-asker",
          address: "AskerWallet222",
          usdtBalance: 0,
          tradeTokenBalance: 100,
          createdAt: now,
          updatedAt: now,
        },
      ],
      markets: [
        {
          id: "m-1",
          title: "Market 1",
          description: "Desc 1",
          resolutionDescription: "Res 1",
          yesOrderbook: {
            bids: [
              {
                id: "ord-bid",
                userId: "u-bidder",
                price: 60,
                qty: 4,
                originalQty: 4,
                createdAt: now.toISOString(),
              },
            ],
            asks: [
              {
                id: "ord-ask",
                userId: "u-asker",
                price: 75,
                qty: 3,
                originalQty: 3,
                createdAt: now.toISOString(),
              },
            ],
          },
          noOrderbook: { bids: [], asks: [] },
          totalQty: 3,
          resolution: null,
          creatorId: null,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "m-2",
          title: "Market 2",
          description: "Desc 2",
          resolutionDescription: "Res 2",
          yesOrderbook: { bids: [], asks: [] },
          noOrderbook: { bids: [], asks: [] },
          totalQty: 0,
          resolution: null,
          creatorId: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
      orders: [
        { id: "ord-bid", status: "Open" },
        { id: "ord-ask", status: "Open" },
      ],
    });

    const ioYes = createScriptedIo();
    expect(
      await runAdminCli(["resolve", "--id", "m-1", "--outcome", "Yes"], {
        db,
        io: ioYes.io,
      }),
    ).toBe(0);
    expect(getState().markets[0]?.resolution).toBe("Yes");
    expect(getState().users[0]?.tradeTokenBalance).toBe(500 + 240);
    expect(getState().positions[0]).toMatchObject({
      userId: "u-asker",
      marketId: "m-1",
      type: "Yes",
      qty: 3,
    });
    expect(getState().orders.every((o) => o.status === "Cancelled")).toBe(true);
    expect(ioYes.logs[0]).toContain("Cancelled 2 resting order(s).");

    const ioNo = createScriptedIo();
    expect(
      await runAdminCli(["resolve", "--id", "m-2", "--outcome", "no"], {
        db,
        io: ioNo.io,
      }),
    ).toBe(0);
    expect(getState().markets[1]?.resolution).toBe("No");
  });

  it("handles credit command with --amount cents and --usd dollars", async () => {
    const { db, getState } = createMockCliDb();

    // Creates user with cents via --amount
    const io1 = createScriptedIo();
    expect(
      await runAdminCli(
        ["credit", "--address", "WalletAlice111", "--amount", "2550"],
        { db, io: io1.io },
      ),
    ).toBe(0);
    expect(getState().users[0]).toMatchObject({
      address: "WalletAlice111",
      usdtBalance: 2550,
      tradeTokenBalance: 0,
    });
    expect(io1.logs.join("\n")).toContain("Credited 2550 cents ($25.50 USDT)");

    // Increments existing user via --usd (including decimal precision check like 19.99)
    const io2 = createScriptedIo();
    expect(
      await runAdminCli(
        ["credit", "--address", "WalletAlice111", "--usd", "19.99"],
        { db, io: io2.io },
      ),
    ).toBe(0);
    expect(getState().users[0]?.usdtBalance).toBe(4549);
    expect(getState().users[0]?.tradeTokenBalance).toBe(0);
  });

  it("supports interactive menu mode (options 1..5)", async () => {
    const { db, getState } = createMockCliDb();

    // Option 1: post (with Enter for optional resolution criteria -> defaults to description)
    const io1 = createScriptedIo(["1", "Interactive Market", "Market details", ""]);
    expect(await runAdminCli([], { db, io: io1.io })).toBe(0);
    expect(getState().markets).toHaveLength(1);
    const createdId = getState().markets[0]!.id;
    expect(getState().markets[0]?.resolutionDescription).toBe("Market details");

    // Option 2: list
    const io2 = createScriptedIo(["2"]);
    expect(await runAdminCli([], { db, io: io2.io })).toBe(0);
    expect(io2.logs.join("\n")).toContain("Interactive Market");

    // Option 4: credit
    const io4 = createScriptedIo(["4", "InteractiveWallet1", "1500"]);
    expect(await runAdminCli([], { db, io: io4.io })).toBe(0);
    expect(getState().users[0]).toMatchObject({
      address: "InteractiveWallet1",
      usdtBalance: 1500,
      tradeTokenBalance: 0,
    });

    // Option 3: resolve
    const io3 = createScriptedIo(["3", createdId, "No"]);
    expect(await runAdminCli([], { db, io: io3.io })).toBe(0);
    expect(getState().markets[0]?.resolution).toBe("No");

    // Option 5: exit
    const io5 = createScriptedIo(["5"]);
    expect(await runAdminCli(["interactive"], { db, io: io5.io })).toBe(0);
    expect(io5.logs).toContain("Exiting.");
  });

  it("returns exit code 1 and logs errors on invalid flags, missing args, and unknown commands/options", async () => {
    const { db } = createMockCliDb();

    const errorCases: Array<{ argv: string[]; answers?: string[]; match: string }> = [
      {
        argv: ["unknown-cmd"],
        match: 'Unknown command "unknown-cmd"',
      },
      {
        argv: ["--bogus"],
        match: 'Unknown flag "--bogus"',
      },
      {
        argv: ["list", "--bogus"],
        match: 'Unknown flag "--bogus"',
      },
      {
        argv: ["list", "open"],
        match: 'Unexpected argument "open"',
      },
      {
        argv: ["list", "--status", "pending"],
        match: "--status must be 'open' or 'resolved'",
      },
      {
        argv: ["list", "--status"],
        match: "--status must be 'open' or 'resolved'",
      },
      {
        argv: ["post", "--description", "Missing name"],
        match: "Missing required --name",
      },
      {
        argv: ["post", "--name", "Missing desc"],
        match: "Missing required --description",
      },
      {
        argv: ["resolve", "--outcome", "Yes"],
        match: "Missing required --id",
      },
      {
        argv: ["resolve", "--id", "m-1"],
        match: "Missing required --outcome",
      },
      {
        argv: ["resolve", "--id", "m-1", "--outcome", "Maybe"],
        match: "Resolution outcome must be 'Yes' or 'No'",
      },
      {
        argv: ["resolve", "--id", "nonexistent", "--outcome", "Yes"],
        match: "Market not found",
      },
      {
        argv: ["credit", "--amount", "100"],
        match: "Missing required --address",
      },
      {
        argv: ["credit", "--address", "Wallet1"],
        match: "Provide --amount <cents> or --usd <dollars>",
      },
      {
        argv: ["credit", "--address", "Wallet1", "--amount", "100", "--usd", "1"],
        match: "Provide either --amount <cents> or --usd <dollars>, not both",
      },
      {
        argv: ["credit", "--address", "Wallet1", "--amount", "0"],
        match: "positive whole integer",
      },
      {
        argv: ["credit", "--address", "Wallet1", "--amount", "-25"],
        match: "positive whole integer",
      },
      {
        argv: ["credit", "--address", "Wallet1", "--amount", "12.5"],
        match: "positive whole integer",
      },
      {
        argv: ["credit", "--address", "Wallet1", "--usd", "0.001"],
        match: "positive cent amount",
      },
      {
        argv: ["credit", "--address", "Wallet1", "--usd", "-3"],
        match: "--usd must be a positive number",
      },
      {
        argv: ["credit", "--address", "Wallet1", "--amount", "2147483648"],
        match: "maximum integer limit",
      },
      {
        argv: [],
        answers: ["9"],
        match: 'Unknown menu option "9"',
      },
    ];

    for (const testCase of errorCases) {
      const { io, errors } = createScriptedIo(testCase.answers ?? []);
      const code = await runAdminCli(testCase.argv, { db, io });
      expect(code).toBe(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(testCase.match);
    }
  });
});
