import "dotenv/config";
import readline from "node:readline/promises";
import { stdin as defaultInput, stdout as defaultOutput } from "node:process";
import { PositionType, type PrismaClient, prisma } from "db";
import {
  createPredictionMarket,
  creditUserUsdt,
  formatMarketSummary,
  resolvePredictionMarket,
} from "./market-service";

export interface CliIo {
  ask: (prompt: string) => Promise<string>;
  log: (line: string) => void;
  error: (line: string) => void;
}

export interface ParsedCliFlags {
  command: string | null;
  flags: Record<string, string | boolean>;
  positionals: string[];
}

export function parseCliArgs(argv: string[]): ParsedCliFlags {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") {
      continue;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eqIdx = body.indexOf("=");
      if (eqIdx !== -1) {
        const key = body.slice(0, eqIdx).trim();
        const val = body.slice(eqIdx + 1);
        flags[key] = val;
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[body] = next;
          i += 1;
        } else {
          flags[body] = true;
        }
      }
    } else if (token === "-h") {
      flags.help = true;
    } else {
      positionals.push(token);
    }
  }

  const command = positionals[0]?.toLowerCase() ?? null;
  return { command, flags, positionals: positionals.slice(1) };
}

function getStringFlag(
  flags: Record<string, string | boolean>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const val = flags[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

const POST_ALLOWED_FLAGS = new Set([
  "name",
  "title",
  "description",
  "desc",
  "resolution",
  "resolution-description",
  "resolutionDescription",
  "help",
]);
const LIST_ALLOWED_FLAGS = new Set(["status", "help"]);
const RESOLVE_ALLOWED_FLAGS = new Set([
  "id",
  "marketId",
  "market",
  "outcome",
  "resolution",
  "help",
]);
const CREDIT_ALLOWED_FLAGS = new Set([
  "address",
  "wallet",
  "amount",
  "cents",
  "usd",
  "help",
]);
const ALL_ALLOWED_FLAGS = new Set([
  ...POST_ALLOWED_FLAGS,
  ...LIST_ALLOWED_FLAGS,
  ...RESOLVE_ALLOWED_FLAGS,
  ...CREDIT_ALLOWED_FLAGS,
]);

const COMMAND_ALLOWED_FLAGS: Record<string, Set<string>> = {
  post: POST_ALLOWED_FLAGS,
  create: POST_ALLOWED_FLAGS,
  list: LIST_ALLOWED_FLAGS,
  resolve: RESOLVE_ALLOWED_FLAGS,
  credit: CREDIT_ALLOWED_FLAGS,
  interactive: ALL_ALLOWED_FLAGS,
};

function validateCommandInputs(
  command: string | null,
  flags: Record<string, string | boolean>,
  positionals: string[],
): void {
  if (positionals.length > 0) {
    throw new Error(
      `Unexpected argument "${positionals[0]}". Run with --help for usage.`,
    );
  }

  const allowed =
    command === null ? ALL_ALLOWED_FLAGS : COMMAND_ALLOWED_FLAGS[command];
  if (!allowed) {
    return;
  }

  for (const key of Object.keys(flags)) {
    if (!key) {
      throw new Error("Invalid empty flag. Run with --help for usage.");
    }
    if (!allowed.has(key)) {
      throw new Error(`Unknown flag "--${key}". Run with --help for usage.`);
    }
  }
}

function parseResolutionInput(raw: string): PositionType {
  const lower = raw.trim().toLowerCase();
  if (lower === "yes") return PositionType.Yes;
  if (lower === "no") return PositionType.No;
  throw new Error("Resolution outcome must be 'Yes' or 'No'.");
}

function parseUsdtAmountCents(
  flags: Record<string, string | boolean>,
  amountInput?: string,
): number {
  const usdStr = getStringFlag(flags, "usd");
  const explicitCents = getStringFlag(flags, "amount", "cents");
  if (usdStr && (amountInput || explicitCents)) {
    throw new Error("Provide either --amount <cents> or --usd <dollars>, not both.");
  }

  if (usdStr) {
    const parsedUsd = Number(usdStr);
    if (!Number.isFinite(parsedUsd) || parsedUsd <= 0) {
      throw new Error("--usd must be a positive number.");
    }
    const cents = Math.round(parsedUsd * 100);
    if (!Number.isInteger(cents) || cents <= 0) {
      throw new Error("--usd must convert to a positive cent amount.");
    }
    return cents;
  }

  const rawCents = amountInput ?? explicitCents;
  if (!rawCents) {
    throw new Error("Provide --amount <cents> or --usd <dollars>.");
  }
  const cents = Number(rawCents);
  if (!Number.isInteger(cents) || cents <= 0) {
    throw new Error("Amount in cents must be a positive whole integer.");
  }
  return cents;
}

export function getCliHelpText(): string {
  return [
    "Prediction Market Admin CLI",
    "",
    "Usage:",
    "  bun run admin                                  Interactive admin menu",
    "  bun run admin post --name <title> --description <text> [--resolution <text>]",
    "  bun run admin list [--status open|resolved]",
    "  bun run admin resolve --id <marketId> --outcome <Yes|No>",
    "  bun run admin credit --address <wallet> (--amount <cents> | --usd <dollars>)",
    "",
    "Commands:",
    "  post (create)  Post a new bet / prediction with name & description",
    "  list           List prediction markets",
    "  resolve        Resolve an open market and refund resting orders",
    "  credit         Credit USDT (in cents or USD) to a user wallet",
    "  help           Show this help message",
  ].join("\n");
}

async function promptNonEmpty(
  io: CliIo,
  label: string,
  initial?: string,
): Promise<string> {
  if (initial && initial.trim()) {
    return initial.trim();
  }
  const answer = (await io.ask(`${label}: `)).trim();
  if (!answer) {
    throw new Error(`${label} cannot be empty.`);
  }
  return answer;
}

async function handlePostCommand(
  db: PrismaClient,
  flags: Record<string, string | boolean>,
  io: CliIo,
  interactive: boolean,
) {
  const nameFlag = getStringFlag(flags, "name", "title");
  const descFlag = getStringFlag(flags, "description", "desc");
  const resFlag = getStringFlag(
    flags,
    "resolution",
    "resolution-description",
    "resolutionDescription",
  );

  const title = interactive
    ? await promptNonEmpty(io, "Prediction name", nameFlag)
    : (() => {
        if (!nameFlag) {
          throw new Error("Missing required --name (or --title) flag.");
        }
        return nameFlag;
      })();

  const description = interactive
    ? await promptNonEmpty(io, "Description", descFlag)
    : (() => {
        if (!descFlag) {
          throw new Error("Missing required --description flag.");
        }
        return descFlag;
      })();

  let resolutionDescription = resFlag;
  if (interactive && !resolutionDescription) {
    const answer = (
      await io.ask("Resolution criteria (optional, Enter to use description): ")
    ).trim();
    if (answer) {
      resolutionDescription = answer;
    }
  }

  const market = await createPredictionMarket(db, {
    title,
    description,
    resolutionDescription: resolutionDescription ?? description,
  });

  io.log(`Created prediction "${market.title}"`);
  io.log(`  ID: ${market.id}`);
  io.log(`  Description: ${market.description}`);
  io.log(`  Resolution criteria: ${market.resolutionDescription}`);
  return market;
}

async function handleListCommand(
  db: PrismaClient,
  flags: Record<string, string | boolean>,
  io: CliIo,
) {
  const hasStatusFlag = Object.prototype.hasOwnProperty.call(flags, "status");
  const status = getStringFlag(flags, "status")?.toLowerCase();
  if (hasStatusFlag && status !== "open" && status !== "resolved") {
    throw new Error("--status must be 'open' or 'resolved'.");
  }

  const markets = await db.market.findMany({
    where:
      status === "open"
        ? { resolution: null }
        : status === "resolved"
          ? { resolution: { not: null } }
          : undefined,
    orderBy: { createdAt: "desc" },
  });

  if (markets.length === 0) {
    io.log("No predictions found.");
    return [];
  }

  const formatted = markets.map(formatMarketSummary);
  for (const m of formatted) {
    const stateLabel = m.resolution ? `RESOLVED (${m.resolution})` : "OPEN";
    io.log(`[${stateLabel}] ${m.title} (${m.id})`);
    io.log(`  Description: ${m.description}`);
    io.log(`  Pairs minted: ${m.totalQty}`);
  }
  return formatted;
}

async function handleResolveCommand(
  db: PrismaClient,
  flags: Record<string, string | boolean>,
  io: CliIo,
  interactive: boolean,
) {
  const idFlag = getStringFlag(flags, "id", "marketId", "market");
  const outcomeFlag = getStringFlag(flags, "outcome", "resolution");

  const marketId = interactive
    ? await promptNonEmpty(io, "Market ID", idFlag)
    : (() => {
        if (!idFlag) {
          throw new Error("Missing required --id flag.");
        }
        return idFlag;
      })();

  const outcomeRaw = interactive
    ? await promptNonEmpty(io, "Outcome (Yes or No)", outcomeFlag)
    : (() => {
        if (!outcomeFlag) {
          throw new Error("Missing required --outcome <Yes|No> flag.");
        }
        return outcomeFlag;
      })();

  const resolution = parseResolutionInput(outcomeRaw);
  const result = await resolvePredictionMarket(db, { marketId, resolution });
  io.log(
    `Resolved "${result.market.title}" as ${resolution}. Cancelled ${result.cancelledOrdersCount} resting order(s).`,
  );
  return result;
}

async function handleCreditCommand(
  db: PrismaClient,
  flags: Record<string, string | boolean>,
  io: CliIo,
  interactive: boolean,
) {
  const addressFlag = getStringFlag(flags, "address", "wallet");
  const address = interactive
    ? await promptNonEmpty(io, "User wallet address", addressFlag)
    : (() => {
        if (!addressFlag) {
          throw new Error("Missing required --address flag.");
        }
        return addressFlag;
      })();

  let amountInput: string | undefined;
  if (
    interactive &&
    !getStringFlag(flags, "amount", "cents", "usd")
  ) {
    amountInput = await promptNonEmpty(io, "Amount in cents (100 = $1.00 USDT)");
  }

  const amount = parseUsdtAmountCents(flags, amountInput);
  const user = await creditUserUsdt(db, { address, amount });
  io.log(
    `Credited ${amount} cents ($${(amount / 100).toFixed(2)} USDT) to ${user.address}.`,
  );
  io.log(
    `  USDT: ${user.usdtBalance} cents | Trade Tokens: ${user.tradeTokenBalance} cents`,
  );
  return user;
}

/** Runs the admin CLI either from command-line flags or an interactive menu. */
export async function runAdminCli(
  argv: string[],
  deps: { db?: PrismaClient; io?: CliIo } = {},
): Promise<number> {
  const db = deps.db ?? prisma;
  const rlState: { current: readline.Interface | null } = { current: null };

  const io: CliIo = deps.io ?? {
    ask: async (prompt: string) => {
      if (!rlState.current) {
        rlState.current = readline.createInterface({
          input: defaultInput,
          output: defaultOutput,
        });
      }
      return rlState.current.question(prompt);
    },
    log: (line: string) => console.log(line),
    error: (line: string) => console.error(line),
  };

  try {
    const { command, flags, positionals } = parseCliArgs(argv);

    if (flags.help || command === "help") {
      io.log(getCliHelpText());
      return 0;
    }

    validateCommandInputs(command, flags, positionals);

    if (!command || command === "interactive") {
      io.log("Prediction Market Admin CLI");
      io.log("  1) Post a new prediction");
      io.log("  2) List predictions");
      io.log("  3) Resolve a prediction");
      io.log("  4) Credit user USDT");
      io.log("  5) Exit");

      const choice = (await io.ask("Select option [1-5]: ")).trim();
      if (choice === "1" || choice.toLowerCase() === "post") {
        await handlePostCommand(db, flags, io, true);
      } else if (choice === "2" || choice.toLowerCase() === "list") {
        await handleListCommand(db, flags, io);
      } else if (choice === "3" || choice.toLowerCase() === "resolve") {
        await handleResolveCommand(db, flags, io, true);
      } else if (choice === "4" || choice.toLowerCase() === "credit") {
        await handleCreditCommand(db, flags, io, true);
      } else if (choice === "5" || choice.toLowerCase() === "exit") {
        io.log("Exiting.");
      } else {
        throw new Error(`Unknown menu option "${choice}".`);
      }
      return 0;
    }

    if (command === "post" || command === "create") {
      await handlePostCommand(db, flags, io, false);
      return 0;
    }
    if (command === "list") {
      await handleListCommand(db, flags, io);
      return 0;
    }
    if (command === "resolve") {
      await handleResolveCommand(db, flags, io, false);
      return 0;
    }
    if (command === "credit") {
      await handleCreditCommand(db, flags, io, false);
      return 0;
    }

    throw new Error(`Unknown command "${command}". Run with --help for usage.`);
  } catch (err) {
    io.error(err instanceof Error ? err.message : String(err));
    return 1;
  } finally {
    rlState.current?.close();
  }
}

if (import.meta.main) {
  const exitCode = await runAdminCli(process.argv.slice(2));
  await prisma.$disconnect();
  process.exit(exitCode);
}
