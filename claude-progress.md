# Claude progress log

Read this file and `feature_list.json` at the start of each session. Add a new entry at the top when a session ends.

## Current state

- **Done:** the database container and the backend skeleton (see the session log).
- **Done:** embedding size chosen: `EMBEDDING_DIM = 768` for `gemini-embedding-2`, in `backend/src/embeddings/config.ts`.
- **Done:** migrations `0000`–`0009` are applied to the docker compose database: pgvector, `users`, `documents`, `document_versions`, `chunks`, the search indexes (4g), and the chat tables `conversations`, `messages`, `message_citations` (4h).
- **Done:** every pooled connection runs with `hnsw.iterative_scan = relaxed_order` (`src/db/client.ts`).
- **Done:** the vector half of Step 11: `vectorSearch()` in `backend/src/search/vector-search.ts` (MATERIALIZED CTE with 40 candidates, then a second sort by exact distance down to the top 20). Full-text search, RRF and the refusal threshold are still to do.
- **Done:** `npm run migrate` (programmatic migrator) and `npm run verify:db` (one check per condition), both from the repo root (4i).
- **Done:** Step 5, the auth API, using **Google sign-in only** (the user chose this over email/password + Argon2). `POST /auth/google`, `POST /auth/logout`, `GET /auth/me`, and `requireAuth` from `src/auth/require-auth.ts` for protected routes. Migrations through `0011`.
- `GOOGLE_CLIENT_ID` is set in `backend/.env`, and the Authorized JavaScript origins include `http://localhost:3000`.
- **Done:** Step 6, the frontend skeleton: `/login` and `/signup` (Google button), the `(app)` route group guarded by `AuthGuard`, and `src/lib/api.ts` (every call sends `credentials: "include"`). The frontend needs `frontend/.env.local` with `NEXT_PUBLIC_API_URL=http://localhost:4000` (gitignored; created this session).
- **Next:** the step after the frontend skeleton in the checklist. The next step in the checklist builds on these tables (auth or upload/ingestion).
- **Uncommitted changes:** see `git status`.

## How to get running

```bash
docker compose up -d db          # Postgres + pgvector on localhost:5433
npm run install:all
npm run dev:backend              # http://localhost:4000/health
npm run dev:frontend             # http://localhost:3000
```

`backend/.env` must have `DATABASE_URL` on port 5433, plus a non-empty `JWT_SECRET` (and `GOOGLE_CLIENT_ID` for sign-in). Otherwise the server exits with an env error.

---

## Session log

### 2026-12-12 (Step 6: frontend skeleton + auth pages)

- **Backend:** `GET /auth/config` → `{ googleClientId }` (public, no auth), so the frontend gets the client ID from `backend/.env` and there's no copy in a frontend env. `test:auth` checks it.
- **Frontend** (`frontend/src/`):
  - `lib/api.ts`: `api()` with `NEXT_PUBLIC_API_URL`, `credentials: "include"`, a JSON body, and `ApiError(status, message)` from the backend's `{ error: { message } }`. Helpers `getMe()` (null on 401), `signInWithGoogle()`, `logout()`, `getAuthConfig()`.
  - `lib/google-identity.d.ts`: minimal GIS types (no new dependency).
  - `components/google-sign-in.tsx`: loads the GIS script with `next/script` `onReady`, renders Google's button ("Sign in with" / "Sign up with"), posts the credential, then goes to `?next=` (only same-site paths starting with a single `/`). It redirects away if you're already signed in.
  - `components/auth-card.tsx` and `app/(auth)/login`, `app/(auth)/signup`: one card in two modes. The button sits in `<Suspense>` for `useSearchParams`.
  - `components/auth-guard.tsx`, used by `app/(app)/layout.tsx`: checks `/auth/me` once. Logged out → `/login?next=<path>`. It renders the header with the email and **Log out**. **It always renders `{children}`**, and pages wait with `<SignedIn>{(user) => …}</SignedIn>`. My first version held back children until the user loaded, and Next 16's dev validation logged "Could not validate that a segment in your UI has instant navigation" (doc: `messages/instant-unrendered-segment.md`, "move auth checks into the page").
  - `app/(app)/page.tsx` + `home.tsx`: a placeholder home. Removed the stock `app/page.tsx` and `public/*.svg`. The root layout's title is now "Chat with your docs".
- **Env:** created `frontend/.env.local` (`NEXT_PUBLIC_API_URL=http://localhost:4000`, gitignored). The root `.env.example` now says to copy its frontend lines there.
- **Checked:** frontend lint, `tsc --noEmit` and `next build` (all 4 routes static); backend typecheck and `test:auth`. In Chrome against both dev servers: `/` while logged out → `/login?next=%2F`; the Login ↔ Sign up links work; the button text is right; after the guard fix the console has no errors. **The user signed up and then logged in with Google in the browser** and landed on `/` ("You're signed in" with their email); Log out → `/login`; `/` → redirected again. In a second run the user confirmed that **reloading `/` keeps them signed in** (the session cookie persists).
- **Note:** `tsc --noEmit` can fail on stale `.next/**/types/validator.ts` after a route is removed. A `next build` (or `next dev`) regenerates them.

### 2026-12-11 (Step 5: auth API, Google sign-in)

- **Change of plan:** the step asked for email/password with Argon2. The user chose **Google sign-in only**, with the ID-token flow: the frontend's Google Identity Services button posts the ID token to the backend. Dependencies: added `google-auth-library`, removed the unused `bcrypt` and `@types/bcrypt` (approved).
- **Schema:** `users.google_sub text NOT NULL UNIQUE` (Google's stable `sub`) and `password_hash` dropped. That's two generated migrations, `0010_users_google_sub` and `0011_users_drop_password_hash`, split so drizzle-kit wouldn't ask "rename or create?". The seeders in `test-search.ts`, `test-chat-schema.ts` and `verify-db.ts` now insert a unique `google_sub`.
- **`src/auth/`:**
  - `google.ts`: `verifyGoogleIdToken` checks the signature, `aud` = `GOOGLE_CLIENT_ID`, `iss` and `exp`, and requires `email_verified`. A bad token → 401; no client ID → 503.
  - `session.ts`: HS256 JWT with `sub` = user id, 7 days, `algorithms` pinned on verify. Cookie `session`: httpOnly, SameSite=Lax, Secure in production, path `/`.
  - `require-auth.ts`: `requireAuth` verifies the cookie *and* that the user still exists, then sets `req.user` (`{ id, email }`; the type is extended globally).
  - `routes.ts`: `POST /auth/google` `{ credential }` upserts on `google_sub` (a later sign-in picks up a changed email; an email taken by another account → 409), sets the cookie and returns `{ user }`. `POST /auth/logout` returns 204 and clears the cookie. `GET /auth/me` returns `{ user }`.
  - `createApp({ verifyGoogle })` takes an injectable verifier, for tests.
- **Env:** `GOOGLE_CLIENT_ID` is optional in `env.ts`, and an empty value counts as unset. It's in `.env.example`.
- **Checked:** new **`npm --prefix backend run test:auth`** (`src/scripts/test-auth.ts`, real HTTP on a free port, a fake verifier, cleans up its user). `/auth/me` → 401 with no cookie, a garbage token, a token signed with another secret, an expired token, and a valid token for a deleted user. It → 200 with the cookie from sign-in (the "done when" condition). Sign-in without a credential → 400 and with a rejected one → 401. Set-Cookie has HttpOnly and SameSite=Lax. The email is stored lowercase; re-sign-in keeps the id and updates the email. Logout → 204 and clears the cookie. The real verifier → 503 without a client ID and 401 on a malformed token with one (run with a dummy `GOOGLE_CLIENT_ID`). A curl round trip against `npm run dev:backend` gave me → 401, google → 503 (no client ID in `.env`), logout → 204. `verify:db`, `test:search`, `test:chat-schema`, `db:check` and typecheck pass. On a fresh throwaway container (port 5434), migrate applied 12 and `verify:db` and `test:auth` passed.
- **Real Google sign-in verified** (after the user set `GOOGLE_CLIENT_ID` and added the origin). It used a temporary scratch page on `localhost:3000` with the Google Identity Services button, which posted the ID token to the running backend with `credentials: "include"`. Results: me → 401 before; `/auth/google` → 200 with the user; me → 200 after; `document.cookie` didn't contain `session` (httpOnly works; only Google's own `g_state`); logout → 204; me → 401 again. This left one real user row in the dev database. The page was deleted; the real frontend button is a later UI step (it will need `NEXT_PUBLIC_GOOGLE_CLIENT_ID`).
- **Open:** no rate limiting on `/auth/google`, and no CSRF token (SameSite=Lax plus JSON bodies for now).

### 2026-12-11 (4i: migrate script + condition tests)

- **`npm run migrate`** (root, or `npm --prefix backend run migrate`): `backend/src/scripts/migrate.ts` runs drizzle-orm's `migrate()` with the shared pool, so it reads `DATABASE_URL` through `env.ts`, and uses the same `drizzle.__drizzle_migrations` table as `db:migrate` (drizzle-kit). It prints new and total counts and exits 1 on any error. I checked that against a stopped database. The migrations folder is resolved from the script's own path. No new SQL: 0000–0009 were already committed.
- **`npm run verify:db`**: `backend/src/scripts/verify-db.ts`, one check per condition, with each scenario in a rolled-back transaction:
  - **Private:** `vectorSearch(userB)` returns only B's 2 chunks, even though A's chunks have exactly the query embedding. A chunk with A's user_id on B's version → `chunks_version_fk`.
  - **Versions:** a second active version → `document_versions_one_active_per_document`.
  - **Wrong answer:** a citation to a random chunk id → `message_citations_chunk_fk`.
  - **Tables:** `tsv @@ websearch_to_tsquery('english', '14.2')`, with the user and active-version filter, finds the `kind = table` chunk whose cell is `14.2(b)`.
  - **Delete:** deleting a document leaves 0 versions, chunks and citations for it, and B's citations are kept. Deleting a user leaves 0 rows with their id in all 7 tables, and B's rows are kept.
- **For Step 11 (full-text search):** the `english` parser keeps `14.2` and `7.3` as single tokens (`'14.2':3 … 'b':4`), so a clause number finds its cell. `14.2(b)` as a query becomes `'14.2' & 'b'`.
- **Fresh-database check:** CLAUDE.md forbids `docker compose down -v`, so instead of that I used a throwaway container: `docker run -d --rm --name chatdocs-verify -p 5434:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=chatdocs pgvector/pgvector:pg17`, then `DATABASE_URL=postgres://postgres:postgres@localhost:5434/chatdocs npm run migrate` ("10 new, 10 total") and `… npm run verify:db` (ALL PASS, exit 0), then `docker stop chatdocs-verify`. This found a bug in the first version of migrate.ts: a `CASE WHEN to_regclass(...)` guard still failed on a fresh database, because Postgres resolves table names at plan time. It's now two queries. pgdata was never touched.
- On the normal database: `migrate` (0 new), `verify:db`, `test:search`, `test:chat-schema`, `db:check` and typecheck all pass.

### 2026-12-11 (4h: conversations, messages, message_citations)

- New tables in `src/db/schema.ts`, using the same owner-checked composite-FK pattern as the document tables:
  - `conversations`: `id`, `user_id` → `users` ON DELETE CASCADE, `title`, `created_at`. Index `(user_id, created_at)`; unique `(id, user_id)`.
  - `messages`: `id`, `conversation_id`, `user_id`, `role` (enum `message_role`: user/assistant), `content`, `created_at`. FK `(conversation_id, user_id)` → `conversations(id, user_id)` ON DELETE CASCADE. Index `(conversation_id, created_at)`; unique `(id, user_id)`.
  - `message_citations`: `message_id`, `chunk_id`, `user_id`; PK `(message_id, chunk_id)`. FK `(message_id, user_id)` → `messages` and FK `(chunk_id, user_id)` → `chunks`, both ON DELETE CASCADE, so a message can only cite its owner's chunks. Index on `chunk_id` for the bulk cascade when a version's chunks are deleted. Snippets aren't copied; read them from `chunks`.
- `chunks` got a unique `(id, user_id)` as the FK target, in its own migration `0008_chunks_id_user_id_unique` (the same precaution as 0003). The tables are `0009_chat_tables`; I checked that the FKs come after the inline uniques.
- **For Step 10:** deleting a document cascades away its citation rows, so rewrite the cited assistant messages to "Source deleted" in the same transaction, *before* the delete. After the cascade, nothing records which messages cited it.
- Checked with a new saved test, **`npm --prefix backend run test:chat-schema`** (`src/scripts/test-chat-schema.ts`, rolled-back transactions, exits 1 on failure). It checks that deleting a chunk removes its citation rows and keeps the message, and that deleting a conversation removes its messages and their citations (the two "done when" conditions). Deleting a document removes its citations. Deleting a user removes their conversations. These are refused: a nonexistent chunk, another user's chunk, a mismatched user_id on a citation or a message, a duplicate citation, and an unknown role. All pass. `test:search`, `db:check` and typecheck also pass. `\d message_citations` shows both FKs with ON DELETE CASCADE. All chat tables are empty afterwards.

### 2026-12-11 (4g-fix: re-sort after relaxed_order)

- New `backend/src/search/vector-search.ts`: `vectorSearch(userId, queryEmbedding, { limit = 20, candidates = 40, executor = db })`. The filtered approximate search (`user_id = $user AND version_id IN (the user's active versions)`, ordered by `embedding <=> $q`, `LIMIT candidates`) runs in a `MATERIALIZED` CTE that also computes `distance`. The outer query sorts again with `ORDER BY distance, id` and keeps the top `limit`. It checks the embedding's length against `EMBEDDING_DIM` and that `1 <= limit <= candidates`. `executor` accepts a Drizzle transaction. Step 11 should call this function rather than write its own KNN query.
- **Saved test: `npm --prefix backend run test:search`** (`backend/src/scripts/test-search.ts`). It opens 10 pooled connections at once and checks that each one has `hnsw.iterative_scan = relaxed_order`. This is the startup `options` on the pool, not a per-connection `SET`, so it reaches every connection the app uses. It then calls the real `vectorSearch()` twice (default plan and forced HNSW) on seeded data in transactions that are rolled back. It checks: 20 rows; distances strictly increasing; **never user B's chunks and never an old version's**; overlap with a brute-force exact top 20. Exits 1 on any failure. All checks pass. Rerun it in Step 14. When Step 11 adds `searchChunks`, point this test at it, or keep `searchChunks` built on `vectorSearch`.
- First check, with a scratch script inside a transaction that was rolled back: user A had an active and an inactive version, user B had an active version, and there were 300 random 768-dim chunks. Results: 20 rows, **distances strictly increasing** (the "done when" condition), all from A's active version, and 20/20 overlap with the exact top 20. I ran it twice. In the default plan, the planner picked the btree path with 300 rows. The second run forced HNSW (`enable_sort`/`enable_bitmapscan` off, `hnsw.ef_search = 10`) so the relaxed_order iterative scan was really exercised. Tables are empty afterwards. Typecheck and `db:check` pass.

### 2026-12-11 (4g: indexes for search)

- `chunks` already had the HNSW (`vector_cosine_ops`) and GIN (`tsv`) indexes from 4f. I replaced `chunks_user_id_idx` (user_id) with `chunks_user_id_version_id_idx` btree `(user_id, version_id)`. `user_id` is still the leading column, so user-only lookups are covered too. Generated migration: `0007_superb_hex.sql` (DROP INDEX + CREATE INDEX).
- `src/db/client.ts`: the pool sets `options: "-c hnsw.iterative_scan=relaxed_order"`, so every connection has it from startup. pgvector here is **1.0.0**, which already defaults to `strict_order` (`ef_search` 40, `max_scan_tuples` 20000); `ef_search` is left at its default. I chose the startup option over `ALTER DATABASE … SET` so the setting lives in code and survives a recreated database. psql sessions don't get it.
- **For the retrieval step:** with `relaxed_order`, results can come back slightly out of order. Run the KNN in a `MATERIALIZED` CTE (filtered `WHERE user_id = $1 AND version_id IN (the user's active versions)`, `ORDER BY embedding <=> $q LIMIT k`), then `ORDER BY distance` again in the outer query.
- Checked: `\d chunks` lists `chunks_embedding_hnsw_idx` (hnsw), `chunks_tsv_gin_idx` (gin), and `chunks_user_id_version_id_idx` btree (user_id, version_id), which is the "done when" condition. Through the shared `pool`, `SHOW hnsw.iterative_scan` returns `relaxed_order`. In transactions that were rolled back, EXPLAIN used the new btree for `user_id + version_id`, used the GIN index for `tsv @@ websearch_to_tsquery(...)`, and used the HNSW index for an unfiltered KNN. On the empty table the planner prefers the btree for a user-filtered KNN; that's expected with 0 rows, but recheck the plan once there's real data. `chunks` is still empty. Typecheck, `db:migrate` and `db:check` pass.
- Note: midway through, the db container exited by itself (status 255, no shutdown line in its logs), and the first `db:migrate` ran against it and didn't apply. I restarted it with `docker compose up -d db` (the data volume is intact) and migrated again.

### 2026-12-11 (4f: chunks table)

- `chunks` in `src/db/schema.ts`. Columns: `id`, `user_id`, `version_id`, `chunk_index` (≥ 0), `kind` (enum `chunk_kind`: text/table, default text), `section_title`, `page_start`/`page_end` (1-based, inclusive; both null for page-less formats such as DOCX), `content` (markdown), `embedding` (`embeddingColumn()`, vector(768), **NOT NULL**, so embed before inserting), `tsv` (`tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED`).
- Drizzle can express all of it, so there's no custom SQL: `tsv` uses a small `customType` (Drizzle has no tsvector) plus `.generatedAlwaysAs(...)`. Drizzle leaves it out of inserts.
- Constraints and indexes: the composite FK `(version_id, user_id) → document_versions(id, user_id) ON DELETE CASCADE`; unique `(version_id, chunk_index)` (also covers the cascade lookups); an HNSW index on `embedding vector_cosine_ops`; a GIN index on `tsv`; an index on `user_id`; the check `chunks_page_range` (both pages null, or both set with 1 ≤ start ≤ end).
- **Migration 0006:** the first version of `chunks_page_range` let a lone `page_start` through, because `NULL >= 5` makes the CHECK expression NULL, and a CHECK accepts NULL. 0005 was already applied, so the fix is a generated follow-up migration (`0006_chunks_page_range_not_null`) instead of an edit to the database.
- Checked, in transactions that were rolled back (through Drizzle and through psql): an insert filled `tsv` (`'grow':5 'quarter':2 'quick':6 'revenu':3`) and `websearch_to_tsquery('revenue grow')` matched it; cosine distance to itself was 0; a table chunk without pages was accepted. These were refused: another user's `user_id` (`chunks_version_fk`, the "Done when" condition), a duplicate chunk_index, end < start, only page_start, only page_end, page 0, a 3-dim embedding, and writing `tsv` directly. Deleting the version cascaded to its chunks. All tables are empty afterwards. Typecheck and `db:migrate` pass.
- **For the ingestion step:** `content` is untrusted document text. Step 12 must fence it as data when it's sent to the model.

### 2026-12-11 (4e: document_versions table)

- `document_versions` in `src/db/schema.ts`. Columns: `id`, `document_id`, `user_id`, `version_number` (int > 0), `file_path`, `content_sha256` (check: 64 lowercase hex characters), `status` (enum `document_version_status`: processing/ready/failed, default processing), `error`, `is_active` (default false), `summary`, `page_count` (≥ 0), `parse_method` (enum: llm/text, nullable until parsed), `embedding_model`, `warnings` (jsonb typed `string[]`, default `[]`, check: is an array), `created_at`.
- Constraints: unique `(document_id, version_number)`; unique `(id, user_id)` for 4f's FK; the partial unique index `document_versions_one_active_per_document` on `document_id WHERE is_active`; the check `document_versions_active_is_ready` (`NOT is_active OR status = 'ready'`), so the database itself refuses to activate a version that isn't ready.
- `user_id` can't drift from the document's owner: the FK is composite, `(document_id, user_id) → documents(id, user_id) ON DELETE CASCADE`. That needed a new unique `(id, user_id)` on `documents`.
- **Two migrations:** in one generated migration, drizzle-kit put the `documents` unique constraint *after* the FK that depends on it, which would fail. So the constraint has its own migration, `0003_documents_id_user_id_unique`, ahead of `0004_document_versions`.
- **Switching the active version (for the upload worker):** in one transaction, first `UPDATE … SET is_active = false WHERE document_id = $1 AND is_active`, then `SET status = 'ready', is_active = true` on the new version. The partial unique index can't be deferred, so it must happen in that order. A version that fails never touches the active flag.
- Checked, in a transaction that was rolled back: a second active version → unique violation (the "Done when" condition); active while processing → check violation; duplicate version_number → unique violation; `user_id` of another user → FK violation; a failed v2 left v1 active; v3 went from processing to ready and became active through the two-step switch, and v1 was deactivated; a bad sha and non-array warnings → check violations; deleting the document cascaded to its versions. All tables are empty afterwards. Typecheck and `db:migrate` pass.
- **Open questions:** `warnings` is a plain `string[]`. If the UI needs structure later (e.g. a page range, a severity), it should become objects. There's no `updated_at` on versions; the spec doesn't list one.

### 2026-12-11 (4d: documents table)

- `documents` table in `src/db/schema.ts` (migration `0002_documents.sql`, generated): `id` uuid PK `gen_random_uuid()`, `user_id` uuid not null → `users.id` `ON DELETE CASCADE`, `title` text not null, `mime_type` text not null, `created_at` and `updated_at` timestamptz default now() (`updated_at` also uses Drizzle `$onUpdate`, so only updates made through Drizzle bump it; there's no DB trigger), index `documents_user_id_idx`. There's no soft-delete column, so a delete really removes the row.
- Checked, in a transaction that was rolled back: deleting a user removed both of their documents and kept the other user's. An unknown `user_id` hit the FK constraint, and a NULL `user_id` hit the not-null constraint. Both tables are empty afterwards. The backend typecheck passes.
- **Migration bookkeeping fix:** the database already had an identical `0002` row (same hash) from an earlier attempt whose files were thrown away, and its `created_at` was older than the regenerated journal's `when`. Because of that, `drizzle-kit migrate` tried to create the table again and exited 1 **without printing any error**. I set that row's `created_at` in `drizzle.__drizzle_migrations` to the journal's `when` (`1796995939527`), and migrate now exits 0. If `db:migrate` fails silently, run Drizzle's `migrate()` from `drizzle-orm/node-postgres/migrator` directly to see the error.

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
