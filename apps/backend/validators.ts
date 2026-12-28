import {
  ConversionDirection,
  OrderStatus,
  OrderType,
  PositionType,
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

export function parseAdminCreditPayload(rawBody: unknown) {
  const body = ensurePlainObject(rawBody);
  const amount = parsePositiveInt(body.amount, "amount");
  if (amount > MAX_POSTGRES_INT32) {
    throw new HttpError(400, "amount exceeds maximum supported integer");
  }

  let address: string | undefined;
  if (body.address !== undefined && body.address !== null) {
    if (typeof body.address !== "string") {
      throw new HttpError(400, "address must be a string");
    }
    const trimmed = body.address.trim();
    if (trimmed.length > 256) {
      throw new HttpError(400, "address must be at most 256 characters");
    }
    if (trimmed.length > 0) {
      address = trimmed;
    }
  }

  return { address, amount };
}

export function parseConversionDirection(
  raw: unknown,
): ConversionDirection {
  if (raw === "usdt_to_token" || raw === ConversionDirection.UsdtToTradeToken) {
    return ConversionDirection.UsdtToTradeToken;
  }
  if (raw === "token_to_usdt" || raw === ConversionDirection.TradeTokenToUsdt) {
    return ConversionDirection.TradeTokenToUsdt;
  }
  throw new HttpError(
    400,
    "Invalid conversion direction; expected 'usdt_to_token' or 'token_to_usdt'",
  );
}

export function parseConvertPayload(
  rawBody: unknown,
  forcedDirection?: ConversionDirection,
) {
  const body = ensurePlainObject(rawBody);
  const amount = parsePositiveInt(body.amount, "amount");
  if (amount > MAX_POSTGRES_INT32) {
    throw new HttpError(400, "amount exceeds maximum supported integer");
  }

  const direction = forcedDirection ?? parseConversionDirection(body.direction);
  return { direction, amount };
}

export function parseConversionsQuery(source: Record<string, unknown>) {
  let direction: ConversionDirection | undefined;
  if (source.direction !== undefined && source.direction !== "") {
    direction = parseConversionDirection(source.direction);
  }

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

  let status: OrderStatus | undefined;
  if (source.status !== undefined && source.status !== "") {
    if (
      source.status === OrderStatus.Open ||
      source.status === OrderStatus.Partial ||
      source.status === OrderStatus.Filled ||
      source.status === OrderStatus.Cancelled
    ) {
      status = source.status;
    } else {
      throw new HttpError(400, "Invalid status filter");
    }
  }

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

  return { marketId, orderType, status, limit, offset };
}
