# Claude progress log

Read this file and `feature_list.json` at the start of each session. Add a new entry at the top when a session ends.

## Current state

- **Done:** the database container and the backend skeleton (see the session log).
- **Next:** `feature_list.json` is empty, so add features to it before starting new work.
- **Uncommitted changes:** see `git status`. The backend skeleton and the `.env.example` port change aren't committed yet.

## How to get running

```bash
docker compose up -d db          # Postgres + pgvector on localhost:5433
npm run install:all
npm run dev:backend              # http://localhost:4000/health
npm run dev:frontend             # http://localhost:3000
```

`backend/.env` must have `DATABASE_URL` on port 5433, plus a non-empty `JWT_SECRET`. Otherwise the server exits with an env error.

---

## Session log

### 2026-12-11 (db client)

- Added `backend/src/db/client.ts`, which exports one shared `pg` `Pool` and one Drizzle `db` built from `env.DATABASE_URL`. Added `src/scripts/db-check.ts` and the `npm run db:check` script.
- Checked: `npm run db:check` prints `[ { ok: 1 } ]` against the docker compose database. The backend typecheck passes.
- `drizzle.config.ts` points at `src/db/schema.ts`, which doesn't exist yet. `db:generate` will fail until the schema is added.

### 2026-12-11

- Created `CLAUDE.md`, `AGENTS.md`, and the path-scoped rules in `.claude/rules/`. Pushed the scaffold to `main` (`f77b78e`).
- `infra-db`: confirmed that `docker compose up db` starts, and that `CREATE EXTENSION vector` works in psql on port 5433. Changed the `.env.example` port to 5433.
- `backend-skeleton`: added `src/env.ts` (zod env validation), `src/errors.ts` (`HttpError`, 404 handler, central JSON error handler), `src/app.ts` (`createApp()`: CORS with credentials, JSON and cookie parsing, `/health`), and a slimmer `src/index.ts`. Tested `/health`, 404, malformed JSON, thrown `Error`, `HttpError`, and `ZodError` responses, and a startup failure on an invalid env.
- Created `feature_list.json` and this file.
- **Open questions:** the embedding model and its dimension (needed for the `vector(n)` column in `db-schema`), the chunk size and overlap, and the upload size limit.
