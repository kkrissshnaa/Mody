# Prediction Market

Turborepo + Bun monorepo for a Solana/Supabase-authenticated prediction market application.

## Workspace Structure

- `apps/frontend`: React + Vite + TypeScript client using Supabase Web3 (Solana) authentication.
- `apps/backend`: Express API server running on Bun with Supabase JWT verification and Prisma database transactions.
- `packages/db`: Prisma ORM client (`@prisma/adapter-pg` + `pg`) and PostgreSQL schema/migrations.
- `packages/ui`: Shared React UI component package.
- `packages/eslint-config`: Shared ESLint flat configurations.
- `packages/typescript-config`: Shared TypeScript `tsconfig.json` bases.

## Setup

1. Install dependencies:
   ```sh
   bun install
   ```
2. Configure environment variables using the `.env.example` files in `packages/db`, `apps/backend`, and `apps/frontend`.
3. Generate the Prisma client:
   ```sh
   bun run --filter db db:generate
   ```

## Scripts

```sh
bun run dev          # Run frontend and backend in dev mode via Turborepo
bun run build        # Build apps/frontend and apps/backend
bun run check-types  # Typecheck all workspace packages
bun run lint         # Lint all workspace packages
```
