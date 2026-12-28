import "dotenv/config";
import crypto from "node:crypto";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import cors from "cors";
import {
  ConversionDirection,
  OrderStatus,
  OrderType,
  PositionType,
  type Prisma,
  prisma,
} from "db";
import { extractAdminKey, isRequestAdmin } from "./admin-state";
import {
  addShares,
  createPredictionMarket,
  creditTradeTokens,
  debitTradeTokens,
  deductShares,
  formatMarketSummary,
  lockMarket,
  lockOpenMarket,
  resolvePredictionMarket,
  type TxClient,
} from "./market-service";
import { middleware } from "./middleware";
import {
  COLLATERAL_PER_SHARE_PAIR,
  matchBuyOrder,
  matchSellOrder,
  parseOrderbook,
  removeOrderFromBooks,
  SelfTradeError,
  summarizeOrderbook,
  type MatchFill,
} from "./orderbook";
import {
  HttpError,
  MAX_POSTGRES_INT32,
  parseCancelPayload,
  parseConversionsQuery,
  parseConvertPayload,
  parseCreateMarketPayload,
  parseHistoryQuery,
  parseNonEmptyString,
  parseOrderPayload,
  parseRedeemPayload,
  parseResolvePayload,
  parseSplitOrMergePayload,
} from "./validators";

const USER_BALANCE_SELECT = {
  id: true,
  address: true,
  usdtBalance: true,
  tradeTokenBalance: true,
} as const;

function handleRouteError(res: Response, error: unknown, label: string): void {
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  if (error instanceof SelfTradeError) {
    res.status(400).json({ error: error.message });
    return;
  }
  console.error(`Error in ${label}:`, error);
  res.status(500).json({ error: "Internal server error" });
}

function getAdminKey(req: Request): string | undefined {
  return extractAdminKey(req.headers["x-admin-key"]);
}

function requireAdmin(req: Request) {
  if (!req.user) {
    throw new HttpError(401, "Unauthorized");
  }
  if (!isRequestAdmin(req.user.address, getAdminKey(req))) {
    throw new HttpError(403, "Admin privileges required");
  }
  return req.user;
}

async function updateMakerOrderStatuses(tx: TxClient, fills: MatchFill[]) {
  for (const fill of fills) {
    await tx.orderHistory.updateMany({
      where: { id: fill.makerOrderId },
      data: {
        filledQty: { increment: fill.qty },
        status:
          fill.makerRemainingQty === 0
            ? OrderStatus.Filled
            : OrderStatus.Partial,
      },
    });
  }
}

function resolveOrderStatus(filledQty: number, remainingQty: number): OrderStatus {
  if (remainingQty === 0) return OrderStatus.Filled;
  if (filledQty > 0) return OrderStatus.Partial;
  return OrderStatus.Open;
}

function getCorsOriginOption(): boolean | string[] {
  const raw = process.env.CORS_ORIGIN?.trim();
  if (!raw) return true;
  const origins = raw
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  return origins.length > 0 ? origins : true;
}

export const app = express();

app.use(express.json());
app.use(cors({ origin: getCorsOriginOption() }));

app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (err instanceof SyntaxError && "body" in err) {
    res.status(400).json({ error: "Invalid JSON request body" });
    return;
  }
  next(err);
});

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.get("/markets", async (req, res) => {
  try {
    const statusParam = req.query.status;
    let where: Prisma.MarketWhereInput | undefined;

    if (statusParam !== undefined) {
      if (statusParam === "open") {
        where = { resolution: null };
      } else if (statusParam === "resolved") {
        where = { resolution: { not: null } };
      } else {
        throw new HttpError(
          400,
          "Invalid status filter; expected 'open' or 'resolved'",
        );
      }
    }

    const markets = await prisma.market.findMany({
      where,
      orderBy: { createdAt: "desc" },
    });

    res.json({ markets: markets.map(formatMarketSummary) });
  } catch (error) {
    handleRouteError(res, error, "GET /markets");
  }
});

app.get("/markets/:id", async (req, res) => {
  try {
    const marketId = parseNonEmptyString(req.params.id, "marketId");
    const market = await prisma.market.findUnique({ where: { id: marketId } });
    if (!market) {
      throw new HttpError(404, "Market not found");
    }
    res.json({ market: formatMarketSummary(market) });
  } catch (error) {
    handleRouteError(res, error, "GET /markets/:id");
  }
});

app.get("/markets/:id/orderbook", async (req, res) => {
  try {
    const marketId = parseNonEmptyString(req.params.id, "marketId");
    const market = await prisma.market.findUnique({ where: { id: marketId } });
    if (!market) {
      throw new HttpError(404, "Market not found");
    }

    res.json({
      marketId: market.id,
      resolution: market.resolution,
      totalQty: market.totalQty,
      yes: summarizeOrderbook(market.yesOrderbook),
      no: summarizeOrderbook(market.noOrderbook),
    });
  } catch (error) {
    handleRouteError(res, error, "GET /markets/:id/orderbook");
  }
});

app.post("/markets", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    const user = requireAdmin(req);
    const { title, description, resolutionDescription } =
      parseCreateMarketPayload(req.body);

    const market = await createPredictionMarket(prisma, {
      title,
      description,
      resolutionDescription,
      creatorId: user.id,
    });

    res.status(201).json({ market });
  } catch (error) {
    handleRouteError(res, error, "POST /markets");
  }
});

app.post("/markets/:id/resolve", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    const marketId = parseNonEmptyString(req.params.id, "marketId");
    const { resolution } = parseResolvePayload(req.body);
    const isAdmin = isRequestAdmin(req.user.address, getAdminKey(req));

    const result = await resolvePredictionMarket(prisma, {
      marketId,
      resolution,
      actor: { userId: req.user.id, isAdmin },
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /markets/:id/resolve");
  }
});

async function handleConvert(
  req: Request,
  res: Response,
  forcedDirection?: ConversionDirection,
) {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;

  try {
    const { direction, amount } = parseConvertPayload(
      req.body,
      forcedDirection,
    );

    const toTokens = direction === ConversionDirection.UsdtToTradeToken;
    const sourceField = toTokens ? "usdtBalance" : "tradeTokenBalance";
    const targetField = toTokens ? "tradeTokenBalance" : "usdtBalance";
    const insufficientMsg = toTokens
      ? "Insufficient USDT balance"
      : "Insufficient trade token balance";
    const overflowMsg = toTokens
      ? "Resulting trade token balance exceeds maximum integer limit"
      : "Resulting USDT balance exceeds maximum integer limit";

    const result = await prisma.$transaction(async (tx) => {
      const debited = await tx.user.updateMany({
        where: {
          id: userId,
          [sourceField]: { gte: amount },
        },
        data: {
          [sourceField]: { decrement: amount },
        },
      });

      if (debited.count === 0) {
        throw new HttpError(400, insufficientMsg);
      }

      const current = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: USER_BALANCE_SELECT,
      });

      if (current[targetField] + amount > MAX_POSTGRES_INT32) {
        throw new HttpError(400, overflowMsg);
      }

      const updatedUser = await tx.user.update({
        where: { id: userId },
        data: {
          [targetField]: { increment: amount },
        },
        select: USER_BALANCE_SELECT,
      });

      const conversion = await tx.tokenConversion.create({
        data: {
          userId,
          direction,
          amount,
        },
      });

      return {
        direction,
        amount,
        conversion,
        updatedUser,
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /convert");
  }
}

app.post("/convert", middleware, (req, res) => handleConvert(req, res));
app.post("/convert/to-tokens", middleware, (req, res) =>
  handleConvert(req, res, ConversionDirection.UsdtToTradeToken),
);
app.post("/convert/to-usdt", middleware, (req, res) =>
  handleConvert(req, res, ConversionDirection.TradeTokenToUsdt),
);

app.get("/conversions", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    const { direction, limit, offset } = parseConversionsQuery(
      req.query as Record<string, unknown>,
    );

    const conversions = await prisma.tokenConversion.findMany({
      where: {
        userId: req.user.id,
        ...(direction ? { direction } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
    });

    res.json({
      conversions,
      pagination: { limit, offset },
    });
  } catch (error) {
    handleRouteError(res, error, "GET /conversions");
  }
});

app.post("/buy", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;

  try {
    const { marketId, amount, price, totalCost, positionType } =
      parseOrderPayload(req.body, false);

    const orderId = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    const result = await prisma.$transaction(async (tx) => {
      const market = await lockOpenMarket(tx, marketId);
      await debitTradeTokens(tx, userId, totalCost);

      const rawBook =
        positionType === PositionType.Yes
          ? market.yesOrderbook
          : market.noOrderbook;
      const currentBook = parseOrderbook(rawBook);

      const matchResult = matchBuyOrder(currentBook, {
        id: orderId,
        userId,
        price,
        qty: amount,
        originalQty: amount,
        createdAt,
      });

      const makerCredits = new Map<string, number>();
      for (const fill of matchResult.fills) {
        makerCredits.set(
          fill.makerUserId,
          (makerCredits.get(fill.makerUserId) ?? 0) + fill.qty * fill.price,
        );
      }
      for (const makerId of Array.from(makerCredits.keys()).sort()) {
        await creditTradeTokens(tx, makerId, makerCredits.get(makerId)!);
      }

      await updateMakerOrderStatuses(tx, matchResult.fills);

      if (matchResult.refund > 0) {
        await creditTradeTokens(tx, userId, matchResult.refund);
      }

      const position =
        matchResult.filledQty > 0
          ? await addShares(
              tx,
              userId,
              marketId,
              positionType,
              matchResult.filledQty,
            )
          : await tx.position.findUnique({
              where: {
                userId_marketId_type: { userId, marketId, type: positionType },
              },
            });

      await tx.market.update({
        where: { id: marketId },
        data:
          positionType === PositionType.Yes
            ? {
                yesOrderbook:
                  matchResult.nextBook as unknown as Prisma.InputJsonValue,
              }
            : {
                noOrderbook:
                  matchResult.nextBook as unknown as Prisma.InputJsonValue,
              },
      });

      const status = resolveOrderStatus(
        matchResult.filledQty,
        matchResult.remainingQty,
      );

      const orderHistory = await tx.orderHistory.create({
        data: {
          id: orderId,
          orderType: OrderType.Buy,
          positionType,
          status,
          qty: amount,
          filledQty: matchResult.filledQty,
          price,
          userId,
          marketId,
        },
      });

      const updatedUser = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: USER_BALANCE_SELECT,
      });

      return {
        status,
        orderHistory,
        fills: matchResult.fills.map((f) => ({
          makerOrderId: f.makerOrderId,
          qty: f.qty,
          price: f.price,
        })),
        filledQty: matchResult.filledQty,
        remainingQty: matchResult.remainingQty,
        actualCost: matchResult.actualCost,
        refund: matchResult.refund,
        position,
        updatedUser,
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /buy");
  }
});

app.post("/sell", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;

  try {
    const { marketId, amount, price, positionType } = parseOrderPayload(
      req.body,
      true,
    );

    const orderId = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    const result = await prisma.$transaction(async (tx) => {
      const market = await lockOpenMarket(tx, marketId);

      const updatedPosition = await deductShares(
        tx,
        userId,
        marketId,
        positionType,
        amount,
        `Insufficient ${positionType} shares to sell`,
      );

      const rawBook =
        positionType === PositionType.Yes
          ? market.yesOrderbook
          : market.noOrderbook;
      const currentBook = parseOrderbook(rawBook);

      const matchResult = matchSellOrder(currentBook, {
        id: orderId,
        userId,
        price,
        qty: amount,
        originalQty: amount,
        createdAt,
      });

      const buyerShares = new Map<string, number>();
      for (const fill of matchResult.fills) {
        buyerShares.set(
          fill.makerUserId,
          (buyerShares.get(fill.makerUserId) ?? 0) + fill.qty,
        );
      }
      for (const buyerId of Array.from(buyerShares.keys()).sort()) {
        await addShares(
          tx,
          buyerId,
          marketId,
          positionType,
          buyerShares.get(buyerId)!,
        );
      }

      await updateMakerOrderStatuses(tx, matchResult.fills);

      if (matchResult.proceeds > 0) {
        await creditTradeTokens(tx, userId, matchResult.proceeds);
      }

      await tx.market.update({
        where: { id: marketId },
        data:
          positionType === PositionType.Yes
            ? {
                yesOrderbook:
                  matchResult.nextBook as unknown as Prisma.InputJsonValue,
              }
            : {
                noOrderbook:
                  matchResult.nextBook as unknown as Prisma.InputJsonValue,
              },
      });

      const status = resolveOrderStatus(
        matchResult.filledQty,
        matchResult.remainingQty,
      );

      const orderHistory = await tx.orderHistory.create({
        data: {
          id: orderId,
          orderType: OrderType.Sell,
          positionType,
          status,
          qty: amount,
          filledQty: matchResult.filledQty,
          price,
          userId,
          marketId,
        },
      });

      const updatedUser = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: USER_BALANCE_SELECT,
      });

      return {
        status,
        orderHistory,
        fills: matchResult.fills.map((f) => ({
          makerOrderId: f.makerOrderId,
          qty: f.qty,
          price: f.price,
        })),
        filledQty: matchResult.filledQty,
        remainingQty: matchResult.remainingQty,
        proceeds: matchResult.proceeds,
        updatedPosition,
        updatedUser,
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /sell");
  }
});

app.post("/split", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;

  try {
    const { marketId, amount, collateral } = parseSplitOrMergePayload(req.body);

    const result = await prisma.$transaction(async (tx) => {
      await lockOpenMarket(tx, marketId);
      await debitTradeTokens(tx, userId, collateral);

      const yesPosition = await addShares(
        tx,
        userId,
        marketId,
        PositionType.Yes,
        amount,
      );
      const noPosition = await addShares(
        tx,
        userId,
        marketId,
        PositionType.No,
        amount,
      );

      const market = await tx.market.update({
        where: { id: marketId },
        data: { totalQty: { increment: amount } },
      });

      const orderHistory = await tx.orderHistory.create({
        data: {
          orderType: OrderType.Split,
          positionType: null,
          status: OrderStatus.Filled,
          qty: amount,
          filledQty: amount,
          price: COLLATERAL_PER_SHARE_PAIR,
          userId,
          marketId,
        },
      });

      const updatedUser = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: USER_BALANCE_SELECT,
      });

      return {
        updatedUser,
        yesPosition,
        noPosition,
        market: formatMarketSummary(market),
        orderHistory,
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /split");
  }
});

app.post("/merge", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;

  try {
    const { marketId, amount, collateral } = parseSplitOrMergePayload(req.body);

    const result = await prisma.$transaction(async (tx) => {
      await lockOpenMarket(tx, marketId);

      const yesPosition = await deductShares(
        tx,
        userId,
        marketId,
        PositionType.Yes,
        amount,
        "Insufficient Yes shares to merge",
      );
      const noPosition = await deductShares(
        tx,
        userId,
        marketId,
        PositionType.No,
        amount,
        "Insufficient No shares to merge",
      );

      const marketUpdated = await tx.market.updateMany({
        where: {
          id: marketId,
          totalQty: { gte: amount },
        },
        data: {
          totalQty: { decrement: amount },
        },
      });

      if (marketUpdated.count === 0) {
        throw new HttpError(400, "Market liquidity invariant exceeded");
      }

      await creditTradeTokens(tx, userId, collateral);

      const market = await tx.market.findUniqueOrThrow({
        where: { id: marketId },
      });

      const orderHistory = await tx.orderHistory.create({
        data: {
          orderType: OrderType.Merge,
          positionType: null,
          status: OrderStatus.Filled,
          qty: amount,
          filledQty: amount,
          price: COLLATERAL_PER_SHARE_PAIR,
          userId,
          marketId,
        },
      });

      const updatedUser = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: USER_BALANCE_SELECT,
      });

      return {
        updatedUser,
        yesPosition,
        noPosition,
        market: formatMarketSummary(market),
        orderHistory,
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /merge");
  }
});

app.post("/cancel", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;

  try {
    const { marketId, orderId } = parseCancelPayload(req.body);

    const result = await prisma.$transaction(async (tx) => {
      const market = await lockMarket(tx, marketId);
      const yesBook = parseOrderbook(market.yesOrderbook);
      const noBook = parseOrderbook(market.noOrderbook);

      const located = removeOrderFromBooks(yesBook, noBook, orderId);
      if (!located) {
        throw new HttpError(404, "Open order not found");
      }

      if (located.entry.userId !== userId) {
        throw new HttpError(403, "You do not own this order");
      }

      await tx.market.update({
        where: { id: marketId },
        data: {
          yesOrderbook: located.nextYesBook as unknown as Prisma.InputJsonValue,
          noOrderbook: located.nextNoBook as unknown as Prisma.InputJsonValue,
        },
      });

      let refundedTokens = 0;
      let restoredShares = 0;

      if (located.side === "bid") {
        refundedTokens = located.entry.qty * located.entry.price;
        await creditTradeTokens(tx, userId, refundedTokens);
      } else {
        restoredShares = located.entry.qty;
        await addShares(
          tx,
          userId,
          marketId,
          located.positionType,
          restoredShares,
        );
      }

      await tx.orderHistory.updateMany({
        where: { id: orderId },
        data: { status: OrderStatus.Cancelled },
      });

      const updatedUser = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: USER_BALANCE_SELECT,
      });

      return {
        cancelledOrderId: orderId,
        positionType: located.positionType,
        side: located.side,
        refundedTokens,
        restoredShares,
        updatedUser,
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /cancel");
  }
});

app.post("/redeem", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;

  try {
    const { marketId } = parseRedeemPayload(req.body);

    const result = await prisma.$transaction(async (tx) => {
      const market = await lockMarket(tx, marketId);
      if (market.resolution === null) {
        throw new HttpError(400, "Market is not resolved yet");
      }

      const winningPosition = await tx.position.findUnique({
        where: {
          userId_marketId_type: {
            userId,
            marketId,
            type: market.resolution,
          },
        },
      });

      if (!winningPosition || winningPosition.qty <= 0) {
        throw new HttpError(400, "No winning shares to redeem");
      }

      const redeemedQty = winningPosition.qty;
      const payout = redeemedQty * COLLATERAL_PER_SHARE_PAIR;
      if (!Number.isSafeInteger(payout)) {
        throw new HttpError(400, "Payout exceeds safe integer limits");
      }

      const cleared = await tx.position.updateMany({
        where: {
          id: winningPosition.id,
          qty: redeemedQty,
        },
        data: { qty: 0 },
      });

      if (cleared.count === 0) {
        throw new HttpError(409, "Position was modified concurrently");
      }

      await creditTradeTokens(tx, userId, payout);

      const updatedUser = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: USER_BALANCE_SELECT,
      });

      return {
        marketId,
        resolution: market.resolution,
        redeemedQty,
        payout,
        updatedUser,
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /redeem");
  }
});

async function handleGetCurrentUser(
  req: Request,
  res: Response,
  label: string,
) {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: USER_BALANCE_SELECT,
    });

    if (!user) {
      throw new HttpError(404, "User not found");
    }

    res.json(user);
  } catch (error) {
    handleRouteError(res, error, label);
  }
}

app.get("/me", middleware, (req, res) =>
  handleGetCurrentUser(req, res, "GET /me"),
);
app.get("/balance", middleware, (req, res) =>
  handleGetCurrentUser(req, res, "GET /balance"),
);

app.get("/position", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    const marketId =
      typeof req.query.marketId === "string" && req.query.marketId.trim()
        ? req.query.marketId.trim()
        : undefined;
    const includeZero = req.query.includeZero === "true";

    const positions = await prisma.position.findMany({
      where: {
        userId: req.user.id,
        ...(marketId ? { marketId } : {}),
        ...(includeZero ? {} : { qty: { gt: 0 } }),
      },
      include: { market: true },
    });

    res.json({
      positions: positions.map((pos) => ({
        ...pos,
        market: pos.market ? formatMarketSummary(pos.market) : undefined,
      })),
    });
  } catch (error) {
    handleRouteError(res, error, "GET /position");
  }
});

async function handleHistory(req: Request, res: Response) {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    const source: Record<string, unknown> = {
      ...(req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {}),
      ...(req.query as Record<string, unknown>),
    };

    const { marketId, orderType, status, limit, offset } =
      parseHistoryQuery(source);

    const orders = await prisma.orderHistory.findMany({
      where: {
        userId: req.user.id,
        ...(marketId ? { marketId } : {}),
        ...(orderType ? { orderType } : {}),
        ...(status ? { status } : {}),
      },
      include: { market: true },
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
    });

    res.json({
      orders: orders.map((order) => ({
        ...order,
        market: order.market ? formatMarketSummary(order.market) : undefined,
      })),
      pagination: { limit, offset },
    });
  } catch (error) {
    handleRouteError(res, error, `${req.method} /history`);
  }
}

app.get("/history", middleware, handleHistory);
app.post("/history", middleware, handleHistory);

app.use((_req, res) => {
  res.status(404).json({ error: "Route not found" });
});

app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  void next;
  console.error("Unhandled Express error:", err);
  res.status(500).json({ error: "Internal server error" });
});

if (import.meta.main) {
  const rawPort = process.env.PORT?.trim();
  const port = rawPort ? Number(rawPort) : 3000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT value: ${rawPort}`);
  }

  const server = app.listen(port, () => {
    console.log(`Backend server listening on http://localhost:${port}`);
  });

  const shutdown = () => {
    server.close(() => {
      void prisma.$disconnect().finally(() => process.exit(0));
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
