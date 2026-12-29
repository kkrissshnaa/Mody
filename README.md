<div align="center">
  <br />
  <img src="./apps/frontend/src/assets/mody-logo-bg.png" alt="mody logo" width="210" />
  <h1><strong>Mody</strong></h1>
  <p>
    <strong>Minimalist binary prediction market exchange</strong>
  </p>
  <p>
    React · Vite · Express on Bun · PostgreSQL / Prisma · Supabase Solana Web3
  </p>
  <p>
    <a href="#screenshots">Screenshots</a> ·
    <a href="#core-features">Core Features</a> ·
    <a href="#workspace-structure">Workspace</a> ·
    <a href="#setup--commands">Setup</a> ·
    <a href="#admin-cli">Admin CLI</a> ·
    <a href="#api-endpoints">API</a>
  </p>
  <br />
</div>

---

## Screenshots

### Markets & Orderbook

<p align="center">
  <img src="./docs/screenshots/markets.png" alt="Markets & Orderbook" width="100%" />
</p>

Horizontal market rail with `Hot (Most Relevant)` / `Newer` sorting, live `Yes`/`No` orderbooks, `Buy`/`Sell`/`Split`/`Merge` trade panel, and open orders.

### User Window

<p align="center">
  <img src="./docs/screenshots/user-window.png" alt="User Window" width="100%" />
</p>

Account view with editable username, 3-column Trading Token / transferable USDT / bonus balance cards, active positions, compact orderbooks, order history, and USDT wallet transfers.

### Wallet Selector

<p align="center">
  <img src="./docs/screenshots/wallet-picker.png" alt="Wallet Selector" width="760" />
</p>

Multi-extension Solana wallet picker for selecting a browser provider on connect or withdrawal confirmation.

---

## Core Features

- **Binary CLOB & Collateralized Minting**: Price-time-priority `Yes`/`No` limit orderbooks (`1¢`–`99¢`, self-trade protection) plus `Split` (`1.00` Trading Token / `100` cents -> `1 Yes + 1 No`), `Merge`, `Cancel`, and resolved-market `Redeem`.
- **Horizontal Market Rail & Sorting**: Single-row scrollable market carousel with edge navigation controls, `All`/`Open`/`Resolved` filters, search, and `Hot (Most Relevant)` or `Newer` sorting using per-market `orderCount` and book depth.
- **USDT Trading Tokens & Bonus Accounting**: `1:1` USDT deposits and withdrawals (`$1.00 = 1.00 Trading Token`), a one-time `100` non-transferable welcome bonus (`10,000` cents) tracked across fills/splits/merges, and refunds for unconfirmed or timed-out (`2 min`) withdrawals.
- **Multi-Extension Solana Wallet Selector**: Discovers injected browser extensions and Wallet Standard providers, prompting wallet selection for sign-in and withdrawal signature confirmation.
- **User Window**: Three-column balance summary (`Trading Tokens`, `Transferable to Wallet (USDT)`, `Betting Bonus (Non-Transferable)`), 2/3 portfolio/orderbook/order-history column + 1/3 USDT transfer panel, and inline-editable username (`PATCH /me`, max 32 chars).
- **Admin CLI, Auth Caching & Migration Deployer**: `bun run admin` CLI (`post`, `seed`, `list`, `resolve`, interactive menu), `20s` SHA-256 bearer-token auth cache with in-flight deduplication, and standalone `pg` SQL migration runner (`packages/db/migrate-deploy.ts`).

## Workspace Structure

- `apps/frontend` (`frontend`): React 19 + Vite + TypeScript client using Supabase Solana Web3 auth, axios, and multi-wallet discovery.
- `apps/backend` (`backend`): Express 5 API server on Bun with Supabase JWT auth, row-locked Prisma transactions, CLOB matching engine, and admin CLI.
- `packages/db` (`db`): Prisma 7 ORM (`@prisma/adapter-pg` + `pg`), PostgreSQL schema/migrations, and `migrate-deploy.ts`.
- `packages/ui` (`@repo/ui`): Shared React UI component package.
- `packages/eslint-config` (`@repo/eslint-config`): Shared ESLint flat configurations.
- `packages/typescript-config` (`@repo/typescript-config`): Shared TypeScript `tsconfig.json` bases.

## Setup & Commands

### 1. Install dependencies

```sh
bun install
```

### 2. Configure environment variables

Copy each `.env.example` to `.env` in its package directory (`apps/frontend/.env` is optional since Supabase defaults are built in and `/api` is proxied automatically):

| File                 | Variables                                                                                                                                 |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/db/.env`   | `DATABASE_URL`                                                                                                                            |
| `apps/backend/.env`  | `PORT` (default `3000`), `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`; optional `CORS_ORIGIN`, `ADMIN_ADDRESSES`, `ADMIN_SECRET` |
| `apps/frontend/.env` | Optional overrides: `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`                                                                  |

### 3. Configure Supabase Auth URLs

Solana Web3 wallet sign-in validates the SIWS message `URI` against **Site URL** and **Redirect URLs** under **Supabase Dashboard -> Authentication -> URL Configuration** (missing origins cause `"Signed Solana message is using URI which is not allowed on this server"`). Add every frontend origin that initiates wallet sign-in:

- **Local dev**: `http://localhost:5173/**` (or `http://localhost:5173`)
- **Vercel production**: `https://<your-production-domain>.vercel.app/**`
- **Vercel preview deployments (optional)**: `https://*-<team>.vercel.app/**` or `https://*.vercel.app/**` if preview URLs need wallet sign-in

### 4. Prepare database & seed markets

```sh
bun run --filter db db:generate   # Generate Prisma client
bun run --filter db db:deploy     # Apply SQL migrations via pg (packages/db/migrate-deploy.ts)
bun run admin seed                # Seed 6 open sample prediction markets (idempotent)
```

### 5. Run, check, build, and test

```sh
bun run dev                       # Run frontend and backend in watch mode via Turborepo
bun run check-types               # Typecheck all workspace packages
bun run lint                      # Lint all workspace packages
bun run build                     # Build apps/frontend and apps/backend
bun test                          # Run all 52 unit/API tests across apps/backend and apps/frontend/src/lib
bun --cwd apps/backend test       # Run backend API, CLOB, and admin CLI test suite (32 tests)
```

## Admin CLI

```sh
bun run admin                                                        # Interactive admin menu
bun run admin post --name <title> --description <text> [--resolution <text>]
bun run admin seed                                                   # Seed 6 open sample markets (skips existing titles)
bun run admin list [--status open|resolved]                          # List markets
bun run admin resolve --id <marketId> --outcome <Yes|No>             # Resolve market and refund resting orders
bun run admin help                                                   # Show CLI help
```

## API Endpoints

Authenticated routes require `Authorization: Bearer <supabase_access_token>`. Admin routes require an address in `ADMIN_ADDRESSES` or a matching `x-admin-key` header (`ADMIN_SECRET`).

| Method & Path                | Access          | Description                                                                                    |
| ---------------------------- | --------------- | ---------------------------------------------------------------------------------------------- |
| `GET /health`                | Public          | Returns `{ status: "ok" }`                                                                     |
| `GET /markets`               | Public          | List markets (`?status=open\|resolved`) with `orderCount` and summarized books                 |
| `GET /markets/:id`           | Public          | Fetch single market summary                                                                    |
| `GET /markets/:id/orderbook` | Public          | Fetch `Yes`/`No` depth, best bid/ask, and `totalQty`                                           |
| `POST /markets`              | Admin           | Create a prediction market (`name`/`title`, `description`, optional `resolutionDescription`)   |
| `POST /markets/:id/resolve`  | Admin / Creator | Resolve market (`Yes`\|`No`), cancel resting orders, restore escrows                           |
| `GET /me`, `GET /balance`    | Auth            | Fetch user profile and Trading Token / withdrawable / bonus balances                           |
| `PATCH /me`                  | Auth            | Set or clear display `username` (max 32 chars)                                                 |
| `GET /position`              | Auth            | List user share positions (`?marketId=...&includeZero=true`)                                   |
| `GET`, `POST /history`       | Auth            | Paginated order history (`marketId`, `orderType`, comma-separated `status`, `limit`, `offset`) |
| `POST /buy`                  | Auth            | Place `Yes`/`No` buy limit order (`1`–`99` cents)                                              |
| `POST /sell`                 | Auth            | Place `Yes`/`No` sell limit order (`1`–`99` cents)                                             |
| `POST /split`                | Auth            | Mint `Yes` + `No` share pairs (`1.00` Trading Token / `100` cents per pair)                    |
| `POST /merge`                | Auth            | Burn `Yes` + `No` share pairs for `1.00` Trading Token / `100` cents per pair                  |
| `POST /cancel`               | Auth            | Cancel resting bid/ask order and restore tokens or shares                                      |
| `POST /redeem`               | Auth            | Redeem winning shares on a resolved market (`100` cents per share)                             |
| `POST /wallet/add`           | Auth            | Deposit `USDT` (`1:1` cents to Trading Tokens)                                                 |
| `POST /wallet/send`          | Auth            | Create `Pending` `USDT` withdrawal from withdrawable balance                                   |
| `POST /wallet/send/confirm`  | Auth            | Confirm a `Pending` withdrawal after wallet signature                                          |
| `POST /wallet/send/refund`   | Auth            | Refund an unconfirmed `Pending` withdrawal back to Trading Tokens                              |
| `GET /wallet/transfers`      | Auth            | Paginated transfer history (`direction`, `limit`, `offset`; auto-refunds pending >2m)          |
