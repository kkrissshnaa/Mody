import "dotenv/config";
import readline from "node:readline/promises";
import { stdin as defaultInput, stdout as defaultOutput } from "node:process";
import { PositionType, type PrismaClient, prisma } from "db";
import {
  createPredictionMarket,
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
const SEED_ALLOWED_FLAGS = new Set(["help"]);
const LIST_ALLOWED_FLAGS = new Set(["status", "help"]);
const RESOLVE_ALLOWED_FLAGS = new Set([
  "id",
  "marketId",
  "market",
  "outcome",
  "resolution",
  "help",
]);
const ALL_ALLOWED_FLAGS = new Set([
  ...POST_ALLOWED_FLAGS,
  ...SEED_ALLOWED_FLAGS,
  ...LIST_ALLOWED_FLAGS,
  ...RESOLVE_ALLOWED_FLAGS,
]);

const COMMAND_ALLOWED_FLAGS: Record<string, Set<string>> = {
  post: POST_ALLOWED_FLAGS,
  create: POST_ALLOWED_FLAGS,
  seed: SEED_ALLOWED_FLAGS,
  list: LIST_ALLOWED_FLAGS,
  resolve: RESOLVE_ALLOWED_FLAGS,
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

export interface SeedMarketInput {
  title: string;
  description: string;
  resolutionDescription: string;
}

export const SEED_MARKETS: ReadonlyArray<SeedMarketInput> = [
  {
    title: "Bitcoin above $150,000 by year-end?",
    description:
      "Predict whether BTC/USD spot trades above $150,000 at any daily UTC close before the end of the calendar year.",
    resolutionDescription:
      "Resolves Yes if the Coinbase BTC-USD daily UTC close exceeds $150,000.00 on or before December 31; otherwise resolves No.",
  },
  {
    title: "Federal Reserve cuts rates by at least 50 bps this year?",
    description:
      "Predict whether the U.S. FOMC lowers the federal funds target upper bound by 50 basis points or more in cumulative cuts this year.",
    resolutionDescription:
      "Resolves Yes based on official Federal Reserve FOMC announcements showing >= 50 bps cumulative reduction from the start-of-year upper bound; otherwise No.",
  },
  {
    title: "Open-weight AI model scores above 90% on SWE-bench Verified?",
    description:
      "Predict whether a publicly downloadable open-weight model achieves strictly above 90.0% on the official SWE-bench Verified leaderboard.",
    resolutionDescription:
      "Resolves Yes when the official SWE-bench Verified leaderboard publishes a verified score > 90.0% for a model with publicly released open weights.",
  },
  {
    title: "Global surface temperature sets a new annual record?",
    description:
      "Predict whether NASA GISS global annual land-and-ocean temperature anomaly surpasses the previous all-time calendar-year high.",
    resolutionDescription:
      "Resolves Yes if the NASA GISS GISTEMP annual global temperature anomaly for the calendar year strictly exceeds all prior recorded years; otherwise No.",
  },
  {
    title: "Champions League final goes to extra time or penalties?",
    description:
      "Predict whether the upcoming UEFA Champions League final finishes level after 90 minutes plus stoppage time.",
    resolutionDescription:
      "Resolves Yes if the official UEFA match report lists the score tied at the end of regulation time (90 minutes plus stoppage time); otherwise No.",
  },
  {
    title: "SpaceX completes an orbital Starship payload deployment?",
    description:
      "Predict whether a SpaceX Starship flight reaches orbital velocity parameters and deploys a test or commercial payload in orbit.",
    resolutionDescription:
      "Resolves Yes upon official SpaceX confirmation and orbital tracking verification of payload deployment from a Starship upper stage.",
  },
];

export function getCliHelpText(): string {
  return [
    "Prediction Market Admin CLI",
    "",
    "Usage:",
    "  bun run admin                                  Interactive admin menu",
    "  bun run admin post --name <title> --description <text> [--resolution <text>]",
    "  bun run admin seed",
    "  bun run admin list [--status open|resolved]",
    "  bun run admin resolve --id <marketId> --outcome <Yes|No>",
    "",
    "Commands:",
    "  post (create)  Post a new bet / prediction with name & description",
    "  seed           Seed sample open prediction markets (skips existing titles)",
    "  list           List prediction markets",
    "  resolve        Resolve an open market and refund resting orders",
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

async function handleSeedCommand(db: PrismaClient, io: CliIo) {
  const existingMarkets = await db.market.findMany({
    select: { title: true },
  });
  const existingTitles = new Set(
    existingMarkets.map((market) => market.title.trim().toLowerCase()),
  );

  let createdCount = 0;
  let skippedCount = 0;
  const createdMarkets = [];

  for (const sample of SEED_MARKETS) {
    const normalizedTitle = sample.title.trim().toLowerCase();
    if (existingTitles.has(normalizedTitle)) {
      skippedCount += 1;
      io.log(`Skipped existing "${sample.title}"`);
      continue;
    }

    const market = await createPredictionMarket(db, sample);
    existingTitles.add(normalizedTitle);
    createdMarkets.push(market);
    createdCount += 1;
    io.log(`Created prediction "${market.title}" (${market.id})`);
  }

  io.log(
    `Seed complete: created ${createdCount}, skipped ${skippedCount} market(s).`,
  );
  return createdMarkets;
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
      io.log("  4) Exit");

      const choice = (await io.ask("Select option [1-4]: ")).trim();
      if (choice === "1" || choice.toLowerCase() === "post") {
        await handlePostCommand(db, flags, io, true);
      } else if (choice === "2" || choice.toLowerCase() === "list") {
        await handleListCommand(db, flags, io);
      } else if (choice === "3" || choice.toLowerCase() === "resolve") {
        await handleResolveCommand(db, flags, io, true);
      } else if (choice === "4" || choice.toLowerCase() === "exit") {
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
    if (command === "seed") {
      await handleSeedCommand(db, io);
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
