# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Project conventions: @AGENTS.md

## Project state

Early scaffold of a "chat with your documents" app. The backend is currently only an Express server with a `/health` route. The frontend is the stock `create-next-app` page. The backend dependencies show the intended design, which is not built yet. Don't assume code exists for it; check first:

- **Auth:** `bcrypt`, `jsonwebtoken` and `cookie-parser`, so JWT in cookies. CORS is already set to `credentials: true` for `FRONTEND_URL`.
- **Uploads and parsing:** `multer` for uploads (`uploads/` is gitignored), `unpdf` for PDF and `mammoth` for DOCX.
- **Storage:** Postgres with pgvector through `drizzle-orm` and `pg`. The Drizzle schema is expected at `backend/src/db/schema.ts`, with migrations written to `backend/drizzle/`.
- **Background jobs:** `pg-boss`, a job queue that runs on the same Postgres, presumably for ingestion and embedding.
- **LLM:** Gemini through `@google/genai`, on one key (`GEMINI_API_KEY`), for PDF reading, summaries and embeddings (`gemini-embedding-2`). `GEMINI_PARSE_MODEL` (PDF reading, summaries) and `GEMINI_CHAT_MODEL` (answers) pick the generation models; see the README's "AI models and limits". Input validation uses `zod` v4.

## Layout

There's no npm workspace. `backend/` and `frontend/` are independent packages, each with its own `package-lock.json`. The root `package.json` only holds `--prefix` helper scripts.

- `backend/`: Express 5 and TypeScript, ESM (`"type": "module"`, `NodeNext` resolution, so relative imports need `.js` extensions). Entry point: `src/index.ts`.
- `frontend/`: Next.js 16 App Router with React 19, Tailwind v4 through the Turbopack loader, and `cacheComponents` and `partialPrefetching` turned on in `next.config.ts`. Source is in `src/app/`.

## Commands

From the repo root:

```bash
npm run install:all        # install backend + frontend deps
npm run dev:backend        # tsx watch on :4000
npm run dev:frontend       # next dev on :3000
npm run db:up              # dev database: pgvector/pg17 on host port 5433
```

`npm run db:up` runs `docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d db`. Use it for the dev database, not plain `docker compose up -d db`: `docker-compose.yml` publishes no database port, so the plain command would recreate the dev container without 5433. The full app runs with `docker compose up --build` (backend and frontend images, root `.env`; see README "How to run"). Test it from a fresh clone with its own project name (`-p fresh-test`).

Backend (`cd backend`): `npm run typecheck`, `npm run build` (outputs to `dist/`), `npm run db:generate` (Drizzle migration from the schema), `npm run db:migrate`, `npm run db:check` (runs `select 1` through the shared `db` from `src/db/client.ts`).

Frontend (`cd frontend`): `npm run lint` (ESLint with `eslint-config-next`), `npm run build`.

There's no test framework set up yet.

## Environment

For local development, copy `.env.example` to `backend/.env` (the backend loads it with `dotenv/config`, and so does `drizzle.config.ts`). In the example, `DATABASE_URL` uses port **5433**, which is where `npm run db:up` publishes the database. Change it to 5432 for a Postgres installed directly on your machine. For the Docker run, the root `.env` is used instead, and compose overrides `DATABASE_URL`, `UPLOAD_DIR`, `NODE_ENV=production` and `COOKIE_SECURE=false`. The frontend reads `NEXT_PUBLIC_API_URL`.

## Working on features

- At the start of a session, read `claude-progress.md` and `feature_list.json`. Choose the first feature in the list that's still `"passes": false` (the list is in dependency order) and work on that one only.
- Set a feature's `passes` to `true` only after you've checked every one of its `steps` against the running app. In `feature_list.json`, change nothing else: don't remove, reword or reorder features, or edit their steps.
- At the end of a session, add an entry at the top of the session log in `claude-progress.md`: what changed, how you checked it, and any open questions. Update its "Current state" section too.

## Rules

- Before you report a change as done, run the check for each package you touched: `npm --prefix backend run typecheck` for the backend, and `npm --prefix frontend run lint` plus `cd frontend && npx tsc --noEmit` for the frontend. Report any failures as they are, rather than calling the work done.
- Don't edit generated output by hand: `frontend/.next/`, `frontend/next-env.d.ts`, `backend/dist/`, and the SQL in `backend/drizzle/`.
- To change the database schema, edit `backend/src/db/schema.ts`, then run `npm --prefix backend run db:generate`. Commit the generated migration along with the schema change.
- Never read, print, or commit `backend/.env`. When you add an environment variable, add it to `.env.example` with a placeholder value.
- Don't run `docker compose down -v`. It deletes the `pgdata` volume, which holds all the uploaded documents and their embeddings.
- Ask before adding a dependency. Install it in the package that uses it, never at the root.

Rules that apply only to the backend or only to the frontend are in `.claude/rules/`. Each one loads only when Claude works on a file in that package.
