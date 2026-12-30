import "dotenv/config";
import crypto from "node:crypto";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import cors from "cors";
import {
  OrderStatus,
  OrderType,
  PositionType,
  type Prisma,
  prisma,
  TransferDirection,
  TransferStatus,
} from "db";
import { extractAdminKey, isRequestAdmin } from "./admin-state";
import {
  isDatabaseConfigured,
  isDatabaseUnavailableError,
  isSupabaseConfigured,
  parseEnvList,
  sanitizeEnvValue,
  sanitizeLogMessage,
} from "./env";
import {
  addShares,
  createPredictionMarket,
  creditLockedUser,
  debitLockedUser,
  deductLockedShares,
  formatMarketOrderbook,
  formatMarketSummary,
  formatUserBalance,
  lockMarket,
  lockOpenMarket,
  lockUser,
  lockUserMarketPositions,
  lockUsers,
  lockUsersMarketPositions,
  marketSummaryToOrderbook,
  persistMarketOrderbookCas,
  reconcileMarketBonusBasis,
  resolvePredictionMarket,
  runMarketTransaction,
  USER_BALANCE_SELECT,
  type BookBonusSide,
  type TxClient,
} from "./market-service";
import { middleware } from "./middleware";
import {
  allocateBuyBonus,
  assertOrderbookMatchApplied,
  COLLATERAL_PER_SHARE_PAIR,
  matchBuyOrder,
  matchSellOrder,
  parseOrderbook,
  proportionalBonusSlice,
  removeOrderFromBooks,
  SelfTradeError,
  type MatchFill,
  type SideOrderbook,
} from "./orderbook";
import {
  HttpError,
  MAX_POSTGRES_INT32,
  parseCancelPayload,
  parseCreateMarketPayload,
  parseHistoryQuery,
  parseNonEmptyString,
  parseOrderPayload,
  parseRedeemPayload,
  parseResolvePayload,
  parseSplitOrMergePayload,
  parseUpdateUsernamePayload,
  parseWalletAddPayload,
  parseWalletSendPayload,
  parseWalletTransferConfirmPayload,
  parseWalletTransferRefundPayload,
  parseWalletTransfersQuery,
} from "./validators";

const PENDING_WITHDRAWAL_TIMEOUT_MS = 2 * 60 * 1000;

async function reconcileExpiredPendingWithdrawals(userId: string) {
  const cutoff = new Date(Date.now() - PENDING_WITHDRAWAL_TIMEOUT_MS);
  const expiredCandidates = await prisma.walletTransfer.findMany({
    where: {
      userId,
      direction: TransferDirection.WithdrawToWallet,
      status: TransferStatus.Pending,
      createdAt: { lt: cutoff },
    },
    select: { id: true, amount: true },
  });

  if (expiredCandidates.length === 0) {
    return;
  }

  await prisma.$transaction(async (tx) => {
    const current = await lockUser(tx, userId);
    let totalRefunded = 0;

    for (const candidate of expiredCandidates) {
      const updated = await tx.walletTransfer.updateMany({
        where: {
          id: candidate.id,
          userId,
          direction: TransferDirection.WithdrawToWallet,
          status: TransferStatus.Pending,
          createdAt: { lt: cutoff },
        },
        data: {
          status: TransferStatus.Refunded,
          reason: "Wallet transaction confirmation timed out",
        },
      });

      if (updated.count === 1) {
        totalRefunded += candidate.amount;
      }
    }

    if (totalRefunded > 0) {
      await creditLockedUser(tx, current, totalRefunded, 0);
    }
  });
}

function handleRouteError(res: Response, error: unknown, label: string): void {
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  if (error instanceof SelfTradeError) {
    res.status(400).json({ error: error.message });
    return;
  }
  if (isDatabaseUnavailableError(error)) {
    const detail =
      error instanceof Error ? sanitizeLogMessage(error.message) : error;
    console.error(`Database unavailable in ${label}:`, detail);
    res.status(503).json({ error: "Database service unavailable" });
    return;
  }
  const detail =
    error instanceof Error ? sanitizeLogMessage(error.message) : error;
  console.error(`Error in ${label}:`, detail);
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
  if (fills.length === 0) {
    return;
  }

  const batches = new Map<
    string,
    { status: OrderStatus; qty: number; ids: string[] }
  >();

  for (const fill of fills) {
    const status =
      fill.makerRemainingQty === 0 ? OrderStatus.Filled : OrderStatus.Partial;
    const key = `${status}:${fill.qty}`;
    const existing = batches.get(key);
    if (existing) {
      existing.ids.push(fill.makerOrderId);
    } else {
      batches.set(key, { status, qty: fill.qty, ids: [fill.makerOrderId] });
    }
  }

  await Promise.all(
    Array.from(batches.values()).map((batch) =>
      tx.orderHistory.updateMany({
        where: { id: { in: batch.ids } },
        data: {
          filledQty: { increment: batch.qty },
          status: batch.status,
        },
      }),
    ),
  );
}

function buildOrderbookMutation(params: {
  positionType: PositionType;
  nextBook: SideOrderbook;
  oppositeSide: BookBonusSide;
  currentYesRaw: unknown;
  currentNoRaw: unknown;
}): {
  updateData: Prisma.MarketUpdateManyMutationInput;
  nextYesRaw: unknown;
  nextNoRaw: unknown;
} {
  const nextYesRaw =
    params.positionType === PositionType.Yes
      ? params.nextBook
      : params.oppositeSide.bookChanged
        ? params.oppositeSide.book
        : params.currentYesRaw;
  const nextNoRaw =
    params.positionType === PositionType.No
      ? params.nextBook
      : params.oppositeSide.bookChanged
        ? params.oppositeSide.book
        : params.currentNoRaw;

  const updateData: Prisma.MarketUpdateManyMutationInput =
    params.positionType === PositionType.Yes
      ? {
          yesOrderbook: params.nextBook as unknown as Prisma.InputJsonValue,
          ...(params.oppositeSide.bookChanged
            ? {
                noOrderbook:
                  params.oppositeSide.book as unknown as Prisma.InputJsonValue,
              }
            : {}),
        }
      : {
          noOrderbook: params.nextBook as unknown as Prisma.InputJsonValue,
          ...(params.oppositeSide.bookChanged
            ? {
                yesOrderbook:
                  params.oppositeSide.book as unknown as Prisma.InputJsonValue,
              }
            : {}),
        };

  return { updateData, nextYesRaw, nextNoRaw };
}

function resolveOrderStatus(filledQty: number, remainingQty: number): OrderStatus {
  if (remainingQty === 0) return OrderStatus.Filled;
  if (filledQty > 0) return OrderStatus.Partial;
  return OrderStatus.Open;
}

function normalizeOriginValue(value: string): string | null {
  const cleaned = value.trim().replace(/\/+$/, "");
  if (!cleaned) {
    return null;
  }
  if (cleaned === "*") {
    return "*";
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function extractHostValue(raw: string | string[] | undefined): string {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (typeof first !== "string") {
    return "";
  }
  const segment = first.split(",")[0] ?? "";
  const cleaned = sanitizeEnvValue(segment)
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
  if (!cleaned) {
    return "";
  }
  try {
    return new URL(`https://${cleaned}`).host.toLowerCase();
  } catch {
    return cleaned;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "[::1]" ||
    normalized === "::1" ||
    normalized.endsWith(".localhost")
  );
}

/** Evaluates whether a request Origin is permitted under CORS_ORIGIN and Vercel deployment defaults. */
export function isCorsOriginAllowed(
  origin: string | undefined,
  req?: Pick<Request, "headers">,
): boolean {
  const configured = parseEnvList(process.env.CORS_ORIGIN, "CORS_ORIGIN")
    .map(normalizeOriginValue)
    .filter((value): value is string => value !== null);

  if (configured.length > 0) {
    if (configured.includes("*")) {
      return true;
    }
    if (!origin) {
      return true;
    }
    const normalizedRequestOrigin = normalizeOriginValue(origin);
    return (
      normalizedRequestOrigin !== null &&
      configured.includes(normalizedRequestOrigin)
    );
  }

  if (!origin) {
    return true;
  }

  const isVercel = Boolean(
    sanitizeEnvValue(process.env.VERCEL) ||
      sanitizeEnvValue(process.env.VERCEL_ENV),
  );
  if (!isVercel) {
    return true;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }

  if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
    return false;
  }

  const originHost = parsedOrigin.host.toLowerCase();
  const forwardedProto = extractHostValue(req?.headers["x-forwarded-proto"]);
  const forwardedHost = extractHostValue(req?.headers["x-forwarded-host"]);
  const requestHost = extractHostValue(req?.headers.host);

  const sameHost =
    (forwardedHost !== "" && originHost === forwardedHost) ||
    (requestHost !== "" && originHost === requestHost);
  if (
    sameHost &&
    (parsedOrigin.protocol === "https:" ||
      (forwardedProto !== "" && parsedOrigin.protocol === `${forwardedProto}:`))
  ) {
    return true;
  }

  const vercelHosts = new Set(
    [
      extractHostValue(process.env.VERCEL_URL),
      extractHostValue(process.env.VERCEL_BRANCH_URL),
      extractHostValue(process.env.VERCEL_PROJECT_PRODUCTION_URL),
    ].filter(Boolean),
  );
  if (parsedOrigin.protocol === "https:" && vercelHosts.has(originHost)) {
    return true;
  }

  const vercelEnv = sanitizeEnvValue(process.env.VERCEL_ENV).toLowerCase();
  if (
    vercelEnv !== "production" &&
    process.env.NODE_ENV !== "production" &&
    isLoopbackHostname(parsedOrigin.hostname)
  ) {
    return true;
  }

  return false;
}

export const app = express();
const apiRouter = express.Router();

app.use(
  cors((req, callback) => {
    const origin =
      typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    callback(null, { origin: isCorsOriginAllowed(origin, req) });
  }),
);
app.use(express.json());

app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (err instanceof SyntaxError && "body" in err) {
    res.status(400).json({ error: "Invalid JSON request body" });
    return;
  }
  next(err);
});

apiRouter.get("/health", (req, res) => {
  const includeDetails =
    req.query.details === "1" || req.query.details === "true";
  if (!includeDetails) {
    res.json({ status: "ok" });
    return;
  }

  res.json({
    status: "ok",
    dbConfigured: isDatabaseConfigured(),
    supabaseConfigured: isSupabaseConfigured(),
  });
});

apiRouter.get("/markets", async (req, res) => {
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
      include: {
        _count: {
          select: { orders: true },
        },
      },
    });

    res.json({ markets: markets.map(formatMarketSummary) });
  } catch (error) {
    handleRouteError(res, error, "GET /markets");
  }
});

apiRouter.get("/markets/:id", async (req, res) => {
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

apiRouter.get("/markets/:id/orderbook", async (req, res) => {
  try {
    const marketId = parseNonEmptyString(req.params.id, "marketId");
    const market = await prisma.market.findUnique({ where: { id: marketId } });
    if (!market) {
      throw new HttpError(404, "Market not found");
    }

    res.json(formatMarketOrderbook(market));
  } catch (error) {
    handleRouteError(res, error, "GET /markets/:id/orderbook");
  }
});

apiRouter.post("/markets", middleware, async (req, res) => {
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

apiRouter.post("/markets/:id/resolve", middleware, async (req, res) => {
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

apiRouter.post("/wallet/add", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;
  const walletAddress = req.user.address;

  try {
    const { asset, amount } = parseWalletAddPayload(req.body);

    const result = await prisma.$transaction(async (tx) => {
      const current = await lockUser(tx, userId);

      if (current.tradeTokenBalance + amount > MAX_POSTGRES_INT32) {
        throw new HttpError(
          400,
          "Resulting trade token balance exceeds maximum integer limit",
        );
      }

      const updatedUser = await tx.user.update({
        where: { id: userId },
        data: {
          tradeTokenBalance: { increment: amount },
        },
        select: USER_BALANCE_SELECT,
      });

      const transfer = await tx.walletTransfer.create({
        data: {
          userId,
          direction: TransferDirection.DepositFromWallet,
          status: TransferStatus.Confirmed,
          asset,
          amount,
          walletAddress,
        },
      });

      return {
        direction: TransferDirection.DepositFromWallet,
        asset,
        amount,
        transfer,
        updatedUser: formatUserBalance(updatedUser),
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /wallet/add");
  }
});

apiRouter.post("/wallet/send", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;
  const userAddress = req.user.address;

  try {
    const { asset, amount, toAddress } = parseWalletSendPayload(
      req.body,
      userAddress,
    );

    await reconcileExpiredPendingWithdrawals(userId);

    const result = await prisma.$transaction(async (tx) => {
      const current = await lockUser(tx, userId);
      const withdrawableBalance = Math.max(
        0,
        current.tradeTokenBalance - current.bonusBalance,
      );

      if (amount > withdrawableBalance) {
        throw new HttpError(
          400,
          "Insufficient withdrawable balance; bonus trading tokens cannot be transferred to wallet (only profits and added USDT)",
        );
      }

      const updatedUser = await tx.user.update({
        where: { id: userId },
        data: {
          tradeTokenBalance: { decrement: amount },
        },
        select: USER_BALANCE_SELECT,
      });

      const transfer = await tx.walletTransfer.create({
        data: {
          userId,
          direction: TransferDirection.WithdrawToWallet,
          status: TransferStatus.Pending,
          asset,
          amount,
          walletAddress: toAddress,
        },
      });

      return {
        direction: TransferDirection.WithdrawToWallet,
        asset,
        amount,
        transfer,
        updatedUser: formatUserBalance(updatedUser),
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /wallet/send");
  }
});

apiRouter.post("/wallet/send/confirm", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;

  try {
    const { transferId } = parseWalletTransferConfirmPayload(req.body);

    const result = await prisma.$transaction(async (tx) => {
      const current = await lockUser(tx, userId);

      const transfer = await tx.walletTransfer.findFirst({
        where: {
          id: transferId,
          userId,
          direction: TransferDirection.WithdrawToWallet,
        },
      });

      if (!transfer) {
        throw new HttpError(404, "Withdrawal transfer not found");
      }

      if (transfer.status === TransferStatus.Refunded) {
        throw new HttpError(
          409,
          "Withdrawal was already refunded and cannot be confirmed",
        );
      }

      let updatedTransfer = transfer;
      if (transfer.status === TransferStatus.Pending) {
        await tx.walletTransfer.updateMany({
          where: {
            id: transferId,
            userId,
            direction: TransferDirection.WithdrawToWallet,
            status: TransferStatus.Pending,
          },
          data: {
            status: TransferStatus.Confirmed,
            reason: null,
          },
        });
        updatedTransfer = await tx.walletTransfer.findUniqueOrThrow({
          where: { id: transferId },
        });
      }

      return {
        transfer: updatedTransfer,
        updatedUser: formatUserBalance(current),
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /wallet/send/confirm");
  }
});

apiRouter.post("/wallet/send/refund", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;

  try {
    const { transferId, reason } = parseWalletTransferRefundPayload(req.body);

    const result = await prisma.$transaction(async (tx) => {
      const current = await lockUser(tx, userId);

      const transfer = await tx.walletTransfer.findFirst({
        where: {
          id: transferId,
          userId,
          direction: TransferDirection.WithdrawToWallet,
        },
      });

      if (!transfer) {
        throw new HttpError(404, "Withdrawal transfer not found");
      }

      if (transfer.status === TransferStatus.Confirmed) {
        throw new HttpError(
          409,
          "Withdrawal transaction was already confirmed and cannot be refunded",
        );
      }

      const updated = await tx.walletTransfer.updateMany({
        where: {
          id: transferId,
          userId,
          direction: TransferDirection.WithdrawToWallet,
          status: TransferStatus.Pending,
        },
        data: {
          status: TransferStatus.Refunded,
          reason,
        },
      });

      let refunded = false;
      let updatedUser = current;
      if (updated.count === 1) {
        updatedUser = await creditLockedUser(tx, current, transfer.amount, 0);
        refunded = true;
      }

      const updatedTransfer = await tx.walletTransfer.findUniqueOrThrow({
        where: { id: transferId },
      });

      return {
        refunded,
        alreadyRefunded: !refunded,
        amount: transfer.amount,
        transfer: updatedTransfer,
        updatedUser: formatUserBalance(updatedUser),
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /wallet/send/refund");
  }
});

apiRouter.get("/wallet/transfers", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    const { direction, limit, offset } = parseWalletTransfersQuery(
      req.query as Record<string, unknown>,
    );

    await reconcileExpiredPendingWithdrawals(req.user.id);

    const transfers = await prisma.walletTransfer.findMany({
      where: {
        userId: req.user.id,
        ...(direction ? { direction } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
    });

    res.json({
      transfers,
      pagination: { limit, offset },
    });
  } catch (error) {
    handleRouteError(res, error, "GET /wallet/transfers");
  }
});

apiRouter.post("/buy", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;

  try {
    const { marketId, amount, price, totalCost, positionType } =
      parseOrderPayload(req.body, false);

    const orderId = crypto.randomUUID();

    const result = await runMarketTransaction(prisma, marketId, async (tx) => {
      const market = await lockOpenMarket(tx, marketId);
      const createdAt = new Date().toISOString();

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

      const makerCredits = new Map<
        string,
        { proceeds: number; bonusBasis: number }
      >();
      for (const fill of matchResult.fills) {
        const current = makerCredits.get(fill.makerUserId);
        makerCredits.set(fill.makerUserId, {
          proceeds: (current?.proceeds ?? 0) + fill.qty * fill.price,
          bonusBasis:
            (current?.bonusBasis ?? 0) + (fill.makerBonusUsed ?? 0),
        });
      }

      // Canonical lock order: Market (locked above) -> Users (sorted) -> Positions (sorted).
      const sortedUserIds = Array.from(
        new Set([userId, ...makerCredits.keys()]),
      ).sort();
      const lockedUsers = await lockUsers(tx, sortedUserIds);
      await lockUsersMarketPositions(tx, sortedUserIds, marketId);

      const taker = lockedUsers.get(userId)!;
      if (taker.tradeTokenBalance < totalCost) {
        throw new HttpError(
          400,
          "Insufficient trade token balance; add USDT from your wallet first",
        );
      }

      const bonusUsed = Math.min(taker.bonusBalance, totalCost);
      const { filledBonusCost, restingBonusEscrowed, bonusRefund } =
        allocateBuyBonus({
          bonusUsed,
          actualCost: matchResult.actualCost,
          remainingQty: matchResult.remainingQty,
          price,
        });

      const netTokenDebit = totalCost - matchResult.refund;
      const netBonusDebit = bonusUsed - bonusRefund;

      if (matchResult.remainingQty > 0 && restingBonusEscrowed > 0) {
        for (const bid of matchResult.nextBook.bids) {
          if (bid.id === orderId) {
            bid.bonusEscrowed = restingBonusEscrowed;
            break;
          }
        }
      }

      const oppositeType =
        positionType === PositionType.Yes ? PositionType.No : PositionType.Yes;
      const oppositeSide: BookBonusSide = {
        type: oppositeType,
        book: parseOrderbook(
          positionType === PositionType.Yes
            ? market.noOrderbook
            : market.yesOrderbook,
        ),
        bookChanged: false,
      };

      const makerBonusRecovered = new Map<string, number>();
      for (const makerId of Array.from(makerCredits.keys()).sort()) {
        const credit = makerCredits.get(makerId)!;
        const { bonusRecovered } = await reconcileMarketBonusBasis(tx, {
          userId: makerId,
          marketId,
          proceeds: credit.proceeds,
          basisUsed: credit.bonusBasis,
          targetSides: [oppositeSide],
        });
        makerBonusRecovered.set(makerId, bonusRecovered);
      }

      assertOrderbookMatchApplied({
        side: "bid",
        orderId,
        nextBook: matchResult.nextBook,
        fills: matchResult.fills,
        remainingQty: matchResult.remainingQty,
      });

      const { updateData, nextYesRaw, nextNoRaw } = buildOrderbookMutation({
        positionType,
        nextBook: matchResult.nextBook,
        oppositeSide,
        currentYesRaw: market.yesOrderbook,
        currentNoRaw: market.noOrderbook,
      });

      // Persist orderbook with CAS BEFORE deducting buyer tokens so deduction can never commit without orderbook update.
      await persistMarketOrderbookCas(tx, {
        marketId,
        expectedResolution: null,
        expectedUpdatedAt: market.updatedAt,
        data: updateData,
      });

      const updatedUser =
        netTokenDebit > 0 || netBonusDebit > 0
          ? await tx.user.update({
              where: { id: userId },
              data: {
                ...(netTokenDebit > 0
                  ? { tradeTokenBalance: { decrement: netTokenDebit } }
                  : {}),
                ...(netBonusDebit > 0
                  ? { bonusBalance: { decrement: netBonusDebit } }
                  : {}),
              },
              select: USER_BALANCE_SELECT,
            })
          : taker;

      for (const makerId of Array.from(makerCredits.keys()).sort()) {
        const credit = makerCredits.get(makerId)!;
        const maker = lockedUsers.get(makerId)!;
        await creditLockedUser(
          tx,
          maker,
          credit.proceeds,
          makerBonusRecovered.get(makerId) ?? 0,
        );
      }

      await updateMakerOrderStatuses(tx, matchResult.fills);

      const position =
        matchResult.filledQty > 0
          ? await addShares(
              tx,
              userId,
              marketId,
              positionType,
              matchResult.filledQty,
              filledBonusCost,
            )
          : await tx.position.findUnique({
              where: {
                userId_marketId_type: { userId, marketId, type: positionType },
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
        updatedUser: formatUserBalance(updatedUser),
        orderbook: formatMarketOrderbook({
          id: market.id,
          resolution: market.resolution,
          totalQty: market.totalQty,
          yesOrderbook: nextYesRaw,
          noOrderbook: nextNoRaw,
        }),
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /buy");
  }
});

apiRouter.post("/sell", middleware, async (req, res) => {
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

    const result = await runMarketTransaction(prisma, marketId, async (tx) => {
      const market = await lockOpenMarket(tx, marketId);
      const createdAt = new Date().toISOString();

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

      const buyerShares = new Map<
        string,
        { qty: number; bonusCost: number }
      >();
      for (const fill of matchResult.fills) {
        const current = buyerShares.get(fill.makerUserId);
        buyerShares.set(fill.makerUserId, {
          qty: (current?.qty ?? 0) + fill.qty,
          bonusCost:
            (current?.bonusCost ?? 0) + (fill.makerBonusUsed ?? 0),
        });
      }

      // Canonical lock order: Market (locked above) -> Users (sorted) -> Positions (sorted).
      const sortedUserIds = Array.from(
        new Set([userId, ...buyerShares.keys()]),
      ).sort();
      const lockedUsers = await lockUsers(tx, sortedUserIds);
      await lockUsersMarketPositions(tx, sortedUserIds, marketId);

      const existingPosition = await tx.position.findUnique({
        where: {
          userId_marketId_type: { userId, marketId, type: positionType },
        },
      });
      if (!existingPosition || existingPosition.qty < amount) {
        throw new HttpError(400, `Insufficient ${positionType} shares to sell`);
      }

      const sellBasisUsed = proportionalBonusSlice(
        existingPosition.bonusCost,
        amount,
        existingPosition.qty,
      );
      const filledBasisUsed =
        sellBasisUsed > 0
          ? proportionalBonusSlice(
              sellBasisUsed,
              matchResult.filledQty,
              amount,
            )
          : 0;
      const restingAskBonusCost = sellBasisUsed - filledBasisUsed;

      if (matchResult.remainingQty > 0 && sellBasisUsed > 0) {
        for (const ask of matchResult.nextBook.asks) {
          if (ask.id === orderId) {
            ask.bonusCost = restingAskBonusCost;
            break;
          }
        }
      }

      const oppositeType =
        positionType === PositionType.Yes ? PositionType.No : PositionType.Yes;
      const oppositeSide: BookBonusSide = {
        type: oppositeType,
        book: parseOrderbook(
          positionType === PositionType.Yes
            ? market.noOrderbook
            : market.yesOrderbook,
        ),
        bookChanged: false,
      };

      let bonusRecovered = 0;
      if (matchResult.proceeds > 0 || filledBasisUsed > 0) {
        const reconciled = await reconcileMarketBonusBasis(tx, {
          userId,
          marketId,
          proceeds: matchResult.proceeds,
          basisUsed: filledBasisUsed,
          targetSides: [oppositeSide],
        });
        bonusRecovered = reconciled.bonusRecovered;
      }

      assertOrderbookMatchApplied({
        side: "ask",
        orderId,
        nextBook: matchResult.nextBook,
        fills: matchResult.fills,
        remainingQty: matchResult.remainingQty,
      });

      const { updateData, nextYesRaw, nextNoRaw } = buildOrderbookMutation({
        positionType,
        nextBook: matchResult.nextBook,
        oppositeSide,
        currentYesRaw: market.yesOrderbook,
        currentNoRaw: market.noOrderbook,
      });

      // Persist orderbook with CAS BEFORE deducting seller shares so deduction can never commit without orderbook update.
      await persistMarketOrderbookCas(tx, {
        marketId,
        expectedResolution: null,
        expectedUpdatedAt: market.updatedAt,
        data: updateData,
      });

      const updatedPosition = await tx.position.update({
        where: { id: existingPosition.id },
        data: {
          qty: { decrement: amount },
          ...(sellBasisUsed > 0
            ? { bonusCost: { decrement: sellBasisUsed } }
            : {}),
        },
      });

      for (const buyerId of Array.from(buyerShares.keys()).sort()) {
        const allocation = buyerShares.get(buyerId)!;
        await addShares(
          tx,
          buyerId,
          marketId,
          positionType,
          allocation.qty,
          allocation.bonusCost,
        );
      }

      await updateMakerOrderStatuses(tx, matchResult.fills);

      const seller = lockedUsers.get(userId)!;
      const updatedUser =
        matchResult.proceeds > 0 || bonusRecovered > 0
          ? await creditLockedUser(
              tx,
              seller,
              matchResult.proceeds,
              bonusRecovered,
            )
          : seller;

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
        updatedUser: formatUserBalance(updatedUser),
        orderbook: formatMarketOrderbook({
          id: market.id,
          resolution: market.resolution,
          totalQty: market.totalQty,
          yesOrderbook: nextYesRaw,
          noOrderbook: nextNoRaw,
        }),
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /sell");
  }
});

apiRouter.post("/split", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;

  try {
    const { marketId, amount, collateral } = parseSplitOrMergePayload(req.body);

    const result = await runMarketTransaction(prisma, marketId, async (tx) => {
      await lockOpenMarket(tx, marketId);
      const lockedUser = await lockUser(tx, userId);
      await lockUserMarketPositions(tx, userId, marketId);

      const { bonusUsed, updatedUser } = await debitLockedUser(
        tx,
        lockedUser,
        collateral,
      );

      const yesBonusCost = Math.ceil(bonusUsed / 2);
      const noBonusCost = Math.floor(bonusUsed / 2);

      const yesPosition = await addShares(
        tx,
        userId,
        marketId,
        PositionType.Yes,
        amount,
        yesBonusCost,
      );
      const noPosition = await addShares(
        tx,
        userId,
        marketId,
        PositionType.No,
        amount,
        noBonusCost,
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

      const formattedMarket = formatMarketSummary(market);

      return {
        updatedUser: formatUserBalance(updatedUser),
        yesPosition,
        noPosition,
        market: formattedMarket,
        orderbook: marketSummaryToOrderbook(formattedMarket),
        orderHistory,
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /split");
  }
});

apiRouter.post("/merge", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;

  try {
    const { marketId, amount, collateral } = parseSplitOrMergePayload(req.body);

    const result = await runMarketTransaction(prisma, marketId, async (tx) => {
      const openMarket = await lockOpenMarket(tx, marketId);
      const lockedUser = await lockUser(tx, userId);
      await lockUserMarketPositions(tx, userId, marketId);

      const { position: yesPosition, bonusBasisUsed: yesBasisUsed } =
        await deductLockedShares(
          tx,
          userId,
          marketId,
          PositionType.Yes,
          amount,
          "Insufficient Yes shares to merge",
        );
      const { position: noPosition, bonusBasisUsed: noBasisUsed } =
        await deductLockedShares(
          tx,
          userId,
          marketId,
          PositionType.No,
          amount,
          "Insufficient No shares to merge",
        );

      if (openMarket.totalQty < amount) {
        throw new HttpError(400, "Market liquidity invariant exceeded");
      }

      const nextTotalQty = openMarket.totalQty - amount;
      const yesSide: BookBonusSide = {
        type: PositionType.Yes,
        book: parseOrderbook(openMarket.yesOrderbook),
        bookChanged: false,
      };
      const noSide: BookBonusSide = {
        type: PositionType.No,
        book: parseOrderbook(openMarket.noOrderbook),
        bookChanged: false,
      };

      const { bonusRecovered, updatedBonusCostByType } =
        await reconcileMarketBonusBasis(tx, {
          userId,
          marketId,
          proceeds: collateral,
          basisUsed: yesBasisUsed + noBasisUsed,
          targetSides: [yesSide, noSide],
        });

      if (updatedBonusCostByType.Yes !== undefined) {
        yesPosition.bonusCost = updatedBonusCostByType.Yes;
      }
      if (updatedBonusCostByType.No !== undefined) {
        noPosition.bonusCost = updatedBonusCostByType.No;
      }

      const nextYesOrderbook = yesSide.bookChanged
        ? yesSide.book
        : openMarket.yesOrderbook;
      const nextNoOrderbook = noSide.bookChanged
        ? noSide.book
        : openMarket.noOrderbook;

      await persistMarketOrderbookCas(tx, {
        marketId,
        expectedResolution: null,
        expectedUpdatedAt: openMarket.updatedAt,
        expectedTotalQtyGte: amount,
        data: {
          totalQty: { decrement: amount },
          ...(yesSide.bookChanged
            ? {
                yesOrderbook:
                  yesSide.book as unknown as Prisma.InputJsonValue,
              }
            : {}),
          ...(noSide.bookChanged
            ? {
                noOrderbook:
                  noSide.book as unknown as Prisma.InputJsonValue,
              }
            : {}),
        },
      });

      const updatedUser = await creditLockedUser(
        tx,
        lockedUser,
        collateral,
        bonusRecovered,
      );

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

      const formattedMarket = formatMarketSummary({
        ...openMarket,
        totalQty: nextTotalQty,
        yesOrderbook: nextYesOrderbook,
        noOrderbook: nextNoOrderbook,
        updatedAt: new Date(),
      });

      return {
        updatedUser: formatUserBalance(updatedUser),
        yesPosition,
        noPosition,
        market: formattedMarket,
        orderbook: marketSummaryToOrderbook(formattedMarket),
        orderHistory,
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /merge");
  }
});

apiRouter.post("/cancel", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;

  try {
    const { marketId, orderId } = parseCancelPayload(req.body);

    const result = await runMarketTransaction(prisma, marketId, async (tx) => {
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

      const lockedUser = await lockUser(tx, userId);
      if (located.side === "ask") {
        await lockUserMarketPositions(tx, userId, marketId);
      }

      await persistMarketOrderbookCas(tx, {
        marketId,
        expectedResolution: market.resolution,
        expectedUpdatedAt: market.updatedAt,
        data: {
          yesOrderbook: located.nextYesBook as unknown as Prisma.InputJsonValue,
          noOrderbook: located.nextNoBook as unknown as Prisma.InputJsonValue,
        },
      });

      let refundedTokens = 0;
      let restoredShares = 0;
      let updatedUser = lockedUser;

      if (located.side === "bid") {
        refundedTokens = located.entry.qty * located.entry.price;
        const refundedBonus = Math.min(
          refundedTokens,
          Math.max(0, located.entry.bonusEscrowed ?? 0),
        );
        updatedUser = await creditLockedUser(
          tx,
          lockedUser,
          refundedTokens,
          refundedBonus,
        );
      } else {
        restoredShares = located.entry.qty;
        const restoredBonusCost = Math.max(0, located.entry.bonusCost ?? 0);
        await addShares(
          tx,
          userId,
          marketId,
          located.positionType,
          restoredShares,
          restoredBonusCost,
        );
      }

      await tx.orderHistory.updateMany({
        where: { id: orderId },
        data: { status: OrderStatus.Cancelled },
      });

      return {
        cancelledOrderId: orderId,
        positionType: located.positionType,
        side: located.side,
        refundedTokens,
        restoredShares,
        updatedUser: formatUserBalance(updatedUser),
        orderbook: formatMarketOrderbook({
          id: market.id,
          resolution: market.resolution,
          totalQty: market.totalQty,
          yesOrderbook: located.nextYesBook,
          noOrderbook: located.nextNoBook,
        }),
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /cancel");
  }
});

apiRouter.post("/redeem", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userId = req.user.id;

  try {
    const { marketId } = parseRedeemPayload(req.body);

    const result = await runMarketTransaction(prisma, marketId, async (tx) => {
      const market = await lockMarket(tx, marketId);
      if (market.resolution === null) {
        throw new HttpError(400, "Market is not resolved yet");
      }

      // Canonical lock order: Market -> User -> Positions.
      const lockedUser = await lockUser(tx, userId);
      await lockUserMarketPositions(tx, userId, marketId);

      const losingType =
        market.resolution === PositionType.Yes
          ? PositionType.No
          : PositionType.Yes;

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

      const losingPosition = await tx.position.findUnique({
        where: {
          userId_marketId_type: {
            userId,
            marketId,
            type: losingType,
          },
        },
      });

      const redeemedQty = winningPosition.qty;
      const payout = redeemedQty * COLLATERAL_PER_SHARE_PAIR;
      if (!Number.isSafeInteger(payout)) {
        throw new HttpError(400, "Payout exceeds safe integer limits");
      }

      const basisUsed =
        Math.max(0, winningPosition.bonusCost) +
        Math.max(0, losingPosition?.bonusCost ?? 0);
      const bonusRecovered = Math.min(payout, basisUsed);

      const cleared = await tx.position.updateMany({
        where: {
          id: winningPosition.id,
          qty: redeemedQty,
        },
        data: { qty: 0, bonusCost: 0 },
      });

      if (cleared.count === 0) {
        throw new HttpError(409, "Position was modified concurrently");
      }

      if (losingPosition && losingPosition.bonusCost > 0) {
        await tx.position.update({
          where: { id: losingPosition.id },
          data: { bonusCost: 0 },
        });
      }

      const updatedUser = await creditLockedUser(
        tx,
        lockedUser,
        payout,
        bonusRecovered,
      );

      return {
        marketId,
        resolution: market.resolution,
        redeemedQty,
        payout,
        updatedUser: formatUserBalance(updatedUser),
      };
    });

    res.json(result);
  } catch (error) {
    handleRouteError(res, error, "POST /redeem");
  }
});

const LEAN_MARKET_SELECT = {
  id: true,
  title: true,
  description: true,
  resolutionDescription: true,
  totalQty: true,
  resolution: true,
  creatorId: true,
  createdAt: true,
  updatedAt: true,
} as const;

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
    const user =
      req.freshUserProfile ??
      (await prisma.user.findUnique({
        where: { id: req.user.id },
        select: USER_BALANCE_SELECT,
      }));

    if (!user) {
      throw new HttpError(404, "User not found");
    }

    res.json(formatUserBalance(user));
  } catch (error) {
    handleRouteError(res, error, label);
  }
}

apiRouter.get("/me", middleware, (req, res) =>
  handleGetCurrentUser(req, res, "GET /me"),
);
apiRouter.patch("/me", middleware, async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    const { username } = parseUpdateUsernamePayload(req.body);
    const updatedUser = await prisma.user.update({
      where: { id: req.user.id },
      data: { username },
      select: USER_BALANCE_SELECT,
    });

    res.json(formatUserBalance(updatedUser));
  } catch (error) {
    handleRouteError(res, error, "PATCH /me");
  }
});
apiRouter.get("/balance", middleware, (req, res) =>
  handleGetCurrentUser(req, res, "GET /balance"),
);

apiRouter.get("/position", middleware, async (req, res) => {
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
      include: { market: { select: LEAN_MARKET_SELECT } },
    });

    res.json({
      positions: positions.map((pos) => ({
        ...pos,
        market: pos.market ?? undefined,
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

    const { marketId, orderType, statuses, limit, offset } =
      parseHistoryQuery(source);

    const statusFilter =
      statuses && statuses.length > 1
        ? { in: statuses }
        : statuses && statuses.length === 1
          ? statuses[0]
          : undefined;

    const orders = await prisma.orderHistory.findMany({
      where: {
        userId: req.user.id,
        ...(marketId ? { marketId } : {}),
        ...(orderType ? { orderType } : {}),
        ...(statusFilter !== undefined ? { status: statusFilter } : {}),
      },
      include: { market: { select: LEAN_MARKET_SELECT } },
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
    });

    res.json({
      orders: orders.map((order) => ({
        ...order,
        market: order.market ?? undefined,
      })),
      pagination: { limit, offset },
    });
  } catch (error) {
    handleRouteError(res, error, `${req.method} /history`);
  }
}

apiRouter.get("/history", middleware, handleHistory);
apiRouter.post("/history", middleware, handleHistory);

app.use("/api", apiRouter);
app.use("/", apiRouter);

app.use((_req, res) => {
  res.status(404).json({ error: "Route not found" });
});

app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  void next;
  if (isDatabaseUnavailableError(err)) {
    const detail =
      err instanceof Error ? sanitizeLogMessage(err.message) : err;
    console.error("Unhandled database error:", detail);
    res.status(503).json({ error: "Database service unavailable" });
    return;
  }
  const detail = err instanceof Error ? sanitizeLogMessage(err.message) : err;
  console.error("Unhandled Express error:", detail);
  res.status(500).json({ error: "Internal server error" });
});

export default app;

const isVercelRuntime = Boolean(
  sanitizeEnvValue(process.env.VERCEL) ||
    sanitizeEnvValue(process.env.VERCEL_ENV),
);

if (!isVercelRuntime && import.meta.main) {
  const rawPort = sanitizeEnvValue(process.env.PORT, "PORT");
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
