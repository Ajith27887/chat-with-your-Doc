# Claude progress log

Read this file and `feature_list.json` at the start of each session. Add a new entry at the top when a session ends.

## Current state

- **Done:** the database container and the backend skeleton (see the session log).
- **Done:** embedding size chosen: `EMBEDDING_DIM = 768` for `gemini-embedding-2`, in `backend/src/embeddings/config.ts`.
- **Done:** migrations `0000_enable_pgvector` (custom SQL) and `0001_users` are applied to the docker compose database.
- **Next:** `feature_list.json` is empty, so add features to it before starting new work. The schema (`db-schema`) should build its vector column with `embeddingColumn()` from `src/db/schema.ts`.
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

### 2026-12-11 (pgvector + users)

- `drizzle/0000_enable_pgvector.sql`: custom migration made with `drizzle-kit generate --custom`; it holds only `CREATE EXTENSION IF NOT EXISTS vector;`.
- `users` table in `src/db/schema.ts` (migration `0001_users.sql`, generated): `id` uuid PK `gen_random_uuid()`, `email` text unique, `password_hash` text, `created_at` timestamptz default now(). The check constraint `users_email_lowercase` (`email = lower(email)`) rejects mixed-case emails, so the code must lowercase them before inserting (e.g. in the zod schema for signup and login).
- Checked: `npm run db:migrate` succeeded. `\dx` lists `vector 1.0.0`. In a transaction that was rolled back, inserting and selecting a user worked, `Test@Example.com` hit the check constraint, and a duplicate email hit the unique constraint. The table is empty afterwards. The backend typecheck passes.

### 2026-12-11 (embedding size)

- Added `backend/src/embeddings/config.ts`: `EMBEDDING_MODEL = "gemini-embedding-2"`, `EMBEDDING_DIM = 768` (under pgvector's 2000-dim HNSW limit; reduced sizes come back normalized), `EMBEDDING_CONFIG = { outputDimensionality: EMBEDDING_DIM }` to pass as `config` in every `embedContent` call, `EMBEDDING_MAX_INPUT_TOKENS = 8192`, and the prefix helpers `formatDocumentForEmbedding(title, chunk)` (`title: … | text: …`) and `formatQueryForEmbedding(question)` (`task: search result | query: …`), since the model has no `taskType`. Use them in the ingestion and retrieval steps.
- Added `backend/src/db/schema.ts` with `embeddingColumn()`, a `vector` column sized from `EMBEDDING_DIM`. It has no tables yet.
- Checked: the backend typecheck passes. `drizzle-kit generate` loads the schema (0 tables, nothing to migrate).
- **Open questions:** the Gemini SDK (`@google/genai`) isn't installed and there's no `GEMINI_API_KEY` in `env.ts` yet. Both are needed for the embedding step. The chunk size, overlap and upload size limit are still open.

### 2026-12-11 (db client)

- Added `backend/src/db/client.ts`, which exports one shared `pg` `Pool` and one Drizzle `db` built from `env.DATABASE_URL`. Added `src/scripts/db-check.ts` and the `npm run db:check` script.
- Checked: `npm run db:check` prints `[ { ok: 1 } ]` against the docker compose database. The backend typecheck passes.
- `drizzle.config.ts` points at `src/db/schema.ts`, which doesn't exist yet. `db:generate` will fail until the schema is added.

### 2026-12-11

- Created `CLAUDE.md`, `AGENTS.md`, and the path-scoped rules in `.claude/rules/`. Pushed the scaffold to `main` (`f77b78e`).
- `infra-db`: confirmed that `docker compose up db` starts, and that `CREATE EXTENSION vector` works in psql on port 5433. Changed the `.env.example` port to 5433.
- `backend-skeleton`: added `src/env.ts` (zod env validation), `src/errors.ts` (`HttpError`, 404 handler, central JSON error handler), `src/app.ts` (`createApp()`: CORS with credentials, JSON and cookie parsing, `/health`), and a slimmer `src/index.ts`. Tested `/health`, 404, malformed JSON, thrown `Error`, `HttpError`, and `ZodError` responses, and a startup failure on an invalid env.
- Created `feature_list.json` and this file.
- **Open questions:** the embedding model and its dimension (needed for the `vector(n)` column in `db-schema`; resolved later: 768), the chunk size and overlap, and the upload size limit.
