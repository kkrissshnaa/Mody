import {
  OrderStatus,
  OrderType,
  PositionType,
  TransferDirection,
} from "db";
import {
  COLLATERAL_PER_SHARE_PAIR,
  MAX_SHARE_PRICE,
  MIN_SHARE_PRICE,
} from "./orderbook";

export const MAX_POSTGRES_INT32 = 2_147_483_647;

export class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function ensurePlainObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  return raw as Record<string, unknown>;
}

export function parseNonEmptyString(
  raw: unknown,
  fieldName: string,
  maxLength = 256,
): string {
  if (typeof raw !== "string") {
    throw new HttpError(400, `${fieldName} must be a non-empty string`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new HttpError(400, `${fieldName} must be a non-empty string`);
  }
  if (trimmed.length > maxLength) {
    throw new HttpError(
      400,
      `${fieldName} must be at most ${maxLength} characters`,
    );
  }
  return trimmed;
}

export function parsePositiveInt(raw: unknown, fieldName: string): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    throw new HttpError(400, `${fieldName} must be a positive integer`);
  }
  return raw;
}

export function parseSharePrice(raw: unknown): number {
  const price = parsePositiveInt(raw, "price");
  if (price < MIN_SHARE_PRICE || price > MAX_SHARE_PRICE) {
    throw new HttpError(
      400,
      `price must be between ${MIN_SHARE_PRICE} and ${MAX_SHARE_PRICE} cents`,
    );
  }
  return price;
}

export function parsePositionType(
  raw: unknown,
  required: boolean,
): PositionType {
  if (raw === undefined || raw === null) {
    if (required) {
      throw new HttpError(400, "type (or side) must be 'Yes' or 'No'");
    }
    return PositionType.Yes;
  }
  if (raw === PositionType.Yes || raw === PositionType.No) {
    return raw;
  }
  throw new HttpError(400, "Invalid position type; expected 'Yes' or 'No'");
}

export function parseOrderPayload(rawBody: unknown, requireSide: boolean) {
  const body = ensurePlainObject(rawBody);
  const marketId = parseNonEmptyString(body.marketId, "marketId");
  const amount = parsePositiveInt(body.amount, "amount");
  const price = parseSharePrice(body.price);
  const positionType = parsePositionType(body.type ?? body.side, requireSide);

  const totalCost = amount * price;
  if (
    !Number.isSafeInteger(totalCost) ||
    amount > MAX_POSTGRES_INT32 ||
    totalCost > MAX_POSTGRES_INT32
  ) {
    throw new HttpError(400, "Order total exceeds maximum supported integer");
  }

  return { marketId, amount, price, totalCost, positionType };
}

export function parseSplitOrMergePayload(rawBody: unknown) {
  const body = ensurePlainObject(rawBody);
  const marketId = parseNonEmptyString(body.marketId, "marketId");
  const amount = parsePositiveInt(body.amount, "amount");

  const collateral = amount * COLLATERAL_PER_SHARE_PAIR;
  if (
    !Number.isSafeInteger(collateral) ||
    collateral > MAX_POSTGRES_INT32
  ) {
    throw new HttpError(
      400,
      "Collateral total exceeds maximum supported integer",
    );
  }

  return { marketId, amount, collateral };
}

export function parseCancelPayload(rawBody: unknown) {
  const body = ensurePlainObject(rawBody);
  const marketId = parseNonEmptyString(body.marketId, "marketId");
  const orderId = parseNonEmptyString(body.orderId, "orderId");
  return { marketId, orderId };
}

export function parseRedeemPayload(rawBody: unknown) {
  const body = ensurePlainObject(rawBody);
  const marketId = parseNonEmptyString(body.marketId, "marketId");
  return { marketId };
}

export function parseCreateMarketPayload(rawBody: unknown) {
  const body = ensurePlainObject(rawBody);

  let title: string;
  if (body.name !== undefined && body.name !== null) {
    title = parseNonEmptyString(body.name, "name", 200);
  } else if (body.title !== undefined && body.title !== null) {
    title = parseNonEmptyString(body.title, "title", 200);
  } else {
    throw new HttpError(400, "name (or title) must be a non-empty string");
  }

  const description = parseNonEmptyString(
    body.description,
    "description",
    2000,
  );

  let resolutionDescription = description;
  if (
    body.resolutionDescription !== undefined &&
    body.resolutionDescription !== null
  ) {
    if (typeof body.resolutionDescription !== "string") {
      throw new HttpError(400, "resolutionDescription must be a string");
    }
    const trimmed = body.resolutionDescription.trim();
    if (trimmed.length > 2000) {
      throw new HttpError(
        400,
        "resolutionDescription must be at most 2000 characters",
      );
    }
    if (trimmed.length > 0) {
      resolutionDescription = trimmed;
    }
  }

  return { title, description, resolutionDescription };
}

export const ONLY_USDT_ERROR =
  "Only USDT is supported; other assets cannot be added as trading tokens";

export function parseUsdtAsset(raw: unknown): "USDT" {
  if (raw === undefined || raw === "USDT") {
    return "USDT";
  }
  throw new HttpError(400, ONLY_USDT_ERROR);
}

export function parseWalletAddPayload(rawBody: unknown) {
  const body = ensurePlainObject(rawBody);
  const asset = parseUsdtAsset(body.asset);
  const amount = parsePositiveInt(body.amount, "amount");
  if (amount > MAX_POSTGRES_INT32) {
    throw new HttpError(400, "amount exceeds maximum supported integer");
  }
  return { asset, amount };
}

export function parseWalletSendPayload(
  rawBody: unknown,
  defaultAddress: string,
) {
  const body = ensurePlainObject(rawBody);
  const asset = parseUsdtAsset(body.asset);
  const amount = parsePositiveInt(body.amount, "amount");
  if (amount > MAX_POSTGRES_INT32) {
    throw new HttpError(400, "amount exceeds maximum supported integer");
  }

  const toAddress =
    body.toAddress === undefined || body.toAddress === null
      ? defaultAddress
      : parseNonEmptyString(body.toAddress, "toAddress", 256);

  return { asset, amount, toAddress };
}

export function parseWalletTransferConfirmPayload(rawBody: unknown) {
  const body = ensurePlainObject(rawBody);
  const transferId = parseNonEmptyString(body.transferId, "transferId");

  let signature: string | undefined;
  if (body.signature !== undefined && body.signature !== null) {
    signature = parseNonEmptyString(body.signature, "signature", 512);
  }

  return { transferId, signature };
}

export function parseWalletTransferRefundPayload(rawBody: unknown) {
  const body = ensurePlainObject(rawBody);
  const transferId = parseNonEmptyString(body.transferId, "transferId");

  let reason = "Wallet transaction was not confirmed";
  if (body.reason !== undefined && body.reason !== null) {
    if (typeof body.reason !== "string") {
      throw new HttpError(400, "reason must be a string");
    }
    const trimmed = body.reason.trim();
    if (trimmed.length > 500) {
      throw new HttpError(400, "reason must be at most 500 characters");
    }
    if (trimmed.length > 0) {
      reason = trimmed;
    }
  }

  return { transferId, reason };
}

export function parseTransferDirection(raw: unknown): TransferDirection {
  if (
    raw === TransferDirection.DepositFromWallet ||
    raw === TransferDirection.WithdrawToWallet
  ) {
    return raw;
  }
  throw new HttpError(
    400,
    "Invalid transfer direction; expected 'DepositFromWallet' or 'WithdrawToWallet'",
  );
}

function parsePaginationQuery(source: Record<string, unknown>) {
  let limit = 50;
  if (source.limit !== undefined && source.limit !== "") {
    const parsed = Number(source.limit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      throw new HttpError(400, "limit must be an integer between 1 and 100");
    }
    limit = parsed;
  }

  let offset = 0;
  if (source.offset !== undefined && source.offset !== "") {
    const parsed = Number(source.offset);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new HttpError(400, "offset must be a non-negative integer");
    }
    offset = parsed;
  }

  return { limit, offset };
}

export function parseWalletTransfersQuery(source: Record<string, unknown>) {
  let direction: TransferDirection | undefined;
  if (source.direction !== undefined && source.direction !== "") {
    direction = parseTransferDirection(source.direction);
  }

  const { limit, offset } = parsePaginationQuery(source);
  return { direction, limit, offset };
}

export function parseResolvePayload(rawBody: unknown) {
  const body = ensurePlainObject(rawBody);
  const resolution = parsePositionType(
    body.resolution ?? body.outcome ?? body.type,
    true,
  );
  return { resolution };
}

export function parseOptionalString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

const MAX_USERNAME_LENGTH = 32;

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** Validates PATCH /me payloads for setting or clearing a user's display username. */
export function parseUpdateUsernamePayload(body: unknown): {
  username: string | null;
} {
  const obj = ensurePlainObject(body);
  const rawUsername = obj.username;

  if (rawUsername === null) {
    return { username: null };
  }
  if (typeof rawUsername !== "string") {
    throw new HttpError(400, "username must be a string or null");
  }
  if (hasControlCharacters(rawUsername)) {
    throw new HttpError(
      400,
      "username cannot contain control characters or newlines",
    );
  }

  const trimmed = rawUsername.trim();
  if (!trimmed) {
    return { username: null };
  }
  if (trimmed.length > MAX_USERNAME_LENGTH) {
    throw new HttpError(
      400,
      `username must be at most ${MAX_USERNAME_LENGTH} characters`,
    );
  }

  return { username: trimmed };
}

const VALID_ORDER_STATUSES = new Set<string>([
  OrderStatus.Open,
  OrderStatus.Partial,
  OrderStatus.Filled,
  OrderStatus.Cancelled,
]);

function isValidOrderStatus(value: string): value is OrderStatus {
  return VALID_ORDER_STATUSES.has(value);
}

function parseStatusList(raw: unknown): OrderStatus[] | undefined {
  if (raw === undefined || raw === "") {
    return undefined;
  }

  let tokens: string[];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new HttpError(400, "Invalid status filter");
    }
    tokens = trimmed.split(",").map((part) => part.trim());
  } else if (Array.isArray(raw)) {
    if (raw.length === 0) {
      throw new HttpError(400, "Invalid status filter");
    }
    tokens = [];
    for (const item of raw) {
      if (typeof item !== "string" || !item.trim()) {
        throw new HttpError(400, "Invalid status filter");
      }
      for (const part of item.split(",")) {
        tokens.push(part.trim());
      }
    }
  } else {
    throw new HttpError(400, "Invalid status filter");
  }

  if (tokens.length === 0 || tokens.some((token) => !isValidOrderStatus(token))) {
    throw new HttpError(400, "Invalid status filter");
  }

  return Array.from(new Set(tokens as OrderStatus[]));
}

export function parseHistoryQuery(source: Record<string, unknown>) {
  const marketId = parseOptionalString(source.marketId);

  let orderType: OrderType | undefined;
  if (source.orderType !== undefined && source.orderType !== "") {
    if (
      source.orderType === OrderType.Buy ||
      source.orderType === OrderType.Sell ||
      source.orderType === OrderType.Split ||
      source.orderType === OrderType.Merge
    ) {
      orderType = source.orderType;
    } else {
      throw new HttpError(400, "Invalid orderType filter");
    }
  }

  const statuses = parseStatusList(source.status);
  const status = statuses?.length === 1 ? statuses[0] : undefined;

  const { limit, offset } = parsePaginationQuery(source);

  return { marketId, orderType, status, statuses, limit, offset };
}
