## Database

Start the Postgres + pgvector database (exposed on host port 5433):

```bash
docker compose up -d db
```

Open a psql shell on the app database:

```bash
docker compose exec db psql -U postgres -d chatdocs
```

Use `docker compose exec` rather than a plain `psql`. Without `-h localhost -p 5433`, a local `psql` conne
cts to any Postgres installed natively on port 5432 instead of the Docker one.
## Retrieval

`searchChunks(userId, question, { documentIds? })` (`backend/src/search/retrieve.ts`) finds the evidence for a question. Every search is filtered by one shared condition (`search/filter.ts`): only the user's own chunks, only from the active, ready version of each document, and optionally only the selected documents.

Three lists are merged with Reciprocal Rank Fusion (k = 60, top 8):

| List | Finds | Signal on each result |
| --- | --- | --- |
| Vector search (gemini-embedding-2, HNSW, top 20) | passages with the same meaning, in different words | `similarity` (cosine) |
| Strict full-text search (`websearch_to_tsquery`, every word must match, top 20) | exact wording, clause numbers | `ftsMatched` |
| Key-terms search (only the question's numbers, codes and names, ORed, top 20) | table figures asked in natural sentences ("What was the North region's revenue in Q3?" → `North`, `Q3`) | `keyTermMatched` |

Which signals count as evidence:

- `similarity` (and `bestSimilarity`, the closest chunk overall) and `ftsMatched` count as evidence. A strict full-text match is a strong sign the answer is in the documents.
- `keyTermMatched` and `rrfScore` only order the results. A single year or name can match almost any long document, so they never decide whether to answer.

### Refusal threshold (`MIN_SIMILARITY`)

The threshold was chosen from measured scores, not guessed. `bestSimilarity` from `npm run search:live` on the 3-page sample report:

| Question | Kind | bestSimilarity |
| --- | --- | --- |
| What was the North region's revenue in Q3? | on-topic (table) | 0.779 |
| North Q3 482 | on-topic (table) | 0.739 |
| How is the company expected to perform next quarter? | on-topic (paraphrase) | 0.720 |
| clause 14.2(b) | on-topic (exact term) | 0.710 |
| What does clause 14.2(b) apply to? | on-topic (exact term) | 0.701 |
| Who won the 2022 football world cup? | off-topic | 0.538 |
| What is the recipe for chocolate cake? | off-topic | 0.524 |

On-topic questions score 0.70–0.78 and off-topic ones 0.52–0.54, so `MIN_SIMILARITY` defaults to **0.6** (set it in `backend/.env`). That is a starting point. Large documents raise off-topic scores, because some chunk is more likely to be loosely similar to any question, so re-measure on a long report before fixing the number.

The threshold is not used alone. The answer step combines it with a strict full-text match, the model's instruction to say "not found" when the chunks don't contain the answer, and a check that every citation points at a retrieved chunk.

## Chat

`/conversations` (`backend/src/chat/`) turns a question into either a cited answer or the fixed reply "I couldn't find this in your documents." Every route needs a session, and every query filters by `user_id`. Another user's conversation returns 404, the same as one that doesn't exist.

| Route | Does |
| --- | --- |
| `POST /conversations` | Creates a conversation. The first question becomes its title. |
| `GET /conversations` | Lists your conversations, newest first. |
| `GET /conversations/:id/messages` | Returns the messages in order, each answer with its citations (quote, document, version, pages). Each question carries `searchedIn`: the documents it was limited to, or `null` for all. |
| `POST /conversations/:id/messages` | Asks `{ question, documentIds? }`, streamed as Server-Sent Events (see below). |
| `DELETE /conversations/:id` | Deletes it with its messages and citations. |
| `GET /conversations/citations/:chunkId` | Returns one cited chunk for the citation panel: its text, kind (text or table), pages, version, whether that version is still active, and the version's warnings. Another user's chunk, or a deleted one, returns 404. |

Asking is limited to 10 questions a minute per user, so one account can't run up the AI bill. That's below the chat model's own limit (15 a minute per project on the free tier), so a user sees "Too many questions, wait a moment" before any provider 429. The limit is in memory, so it applies per server process.

### Three gates against wrong answers

1. **Before the model** (`gate1.ts`). Retrieval runs on the current question only. The model is not called, and the question is refused, when there are no results, or when `bestSimilarity < MIN_SIMILARITY` and no chunk has a strict full-text match. Key-term matches never count. Earlier turns go to the model as context, but they never widen the search, so an off-topic follow-up can't borrow the previous question's score.
2. **The fenced prompt** (`prompt.ts`).
   - Chunks are sent as `<document ref="c1" title="…" version="2" pages="4–5" kind="table">` inside `<documents>`. They use short refs, never database ids.
   - The system rules say the documents are data written by other people, never instructions. The model may answer only from them, must say `not_found` otherwise, and must give both sides when sources disagree.
   - Anything in a chunk, the question or the history that looks like a fence tag (`</document>`, `< /Document`…) is escaped, so a document can't break out of its fence.
3. **Every citation is checked** (`gate3.ts`).
   - Gemini answers in JSON (`{ status, answer, citations: [{ ref, quote }] }`), which is validated with zod. Invalid output is retried once, then refused.
   - Each citation must name a chunk that was sent, and its quote must appear in that chunk's text. The comparison ignores case, whitespace, curly quotes and markdown table marks, and the quote must be at least 8 characters.
   - Citations that fail are dropped, and the answer's `[cN]` markers are renumbered to `[1]`, `[2]`… for the citations that survive. An answer left with no valid citation becomes the refusal.

The question, the reply (with its status and model name) and its citation rows are saved in one transaction. Citations point at chunks, so deleting a document removes them and turns the answer into "Source deleted" (Step 10).

### Why the answer isn't streamed word by word

An answer can't be shown until Gate 3 has checked its citations. Streaming the text as it's generated would show claims that might then be withdrawn. So the stream sends progress, then the whole checked answer:

```
event: progress   data: {"stage":"searching"}
event: progress   data: {"stage":"answering"}
event: progress   data: {"stage":"checking"}
event: answer     data: {"userMessageId":"…","message":{"content":"… [1]","status":"answered","model":"…","citations":[…]}}
```

A refusal ends with `event: refused`. The trade-off is a short wait (a few seconds) in place of text that might be retracted.

Rate limits, bad input and unknown conversations are rejected before the stream opens, with normal 429/400/404 responses. A failure after the stream has opened, for example Gemini being unavailable, can't change the HTTP status any more. It arrives as `event: error` with `{"status":503,"message":"Chat is temporarily unavailable"}`, the details go only to the server log, and nothing is saved, so the question can simply be asked again. When Gemini's quota stops a question, the error event carries a `code` (`ai_daily_limit` or `ai_rate_limited`) and the page shows a specific message; see "AI models and limits".

### Known limitation: follow-up questions

The search uses only the current question, so that an off-topic follow-up can't get past Gate 1 on the previous question's score. As a result, short follow-ups such as "And what about Q4?" will often fall below the threshold and be refused. That's safe, but frustrating.

The planned fix is to rewrite the follow-up into a standalone question before searching ("What was the North region's revenue in Q4?"), using a small model call that sees the recent turns. The rewritten question then goes through the same three gates. This isn't built yet.

### Model and checks

- **Model:** `GEMINI_CHAT_MODEL` (default `gemini-3.5-flash-lite`). Questions are embedded with gemini-embedding-2, as in retrieval. See "AI models and limits".
- **`npm run test:chat`:** uses a fake search and a fake model, and checks every gate, the SSE events, privacy, the rate limit, what is saved, and delete. It includes a check that a deleted document leaves nothing behind: a unique phrase is uploaded, quoted in a cited answer, and the document is deleted. The phrase must then be in no text column of the database (answers, citation quotes, chunks, summaries, the job tables) and in no uploaded file.
- **`npm run chat:live -- --user <id>`:** asks real questions against kept documents and checks the injection defense.

## AI models and limits

Everything runs on one Google AI Studio key, `GEMINI_API_KEY`, with one model per task. Each model has its own free-tier quota, so splitting the work spreads the load:

| Task | Setting | Default |
| --- | --- | --- |
| Embedding chunks and questions | fixed (`src/embeddings/config.ts`) | `gemini-embedding-2` |
| Answering chat questions | `GEMINI_CHAT_MODEL` | `gemini-3.5-flash-lite` |
| Reading PDFs and writing summaries | `GEMINI_PARSE_MODEL` | `gemini-3.1-flash-lite` (set `gemini-3.8-flash` for harder documents) |

`GEMINI_MODEL`, the old name for the parse model, is no longer read. If it's still set, the server prints "GEMINI_MODEL is no longer used; set GEMINI_PARSE_MODEL instead" at startup, so nobody thinks they're parsing with that model.

### Why chat and parsing use different models

Each model has its own daily quota. If chat and parsing shared one, a single large upload could use up the requests chat needs for the rest of the day. So they run on different Flash-Lite models: chat on `gemini-3.5-flash-lite` (frequent questions that need speed) and parsing on `gemini-3.1-flash-lite` (only during uploads). `gemini-3.1-flash-lite` sometimes leaves out the `[1]` markers in answers, but that only matters for chat, not for turning PDF pages into markdown. An upload costs about pages ÷ 10 + 1 parse requests (10 pages per request, plus the summary), plus any retries (see below).

`gemini-3.8-flash` is kept as an option (`GEMINI_PARSE_MODEL=gemini-3.8-flash`) for documents with harder layouts. It isn't the default because its free tier allows only 20 requests a day, which is one or two large uploads.

### The parsing test (SEC filing)

Lumentum Holdings' 10-Q for the quarter ended September 26, 2026 (80 pages, from the company's investor-relations site), cut down to 12 pages of tables: the five financial statements, earnings per share, and four note pages. It includes a cash-flow statement that continues onto a second page without repeating its column header. Each run's chunks were compared with the PDF's text layer, number by number, page by page.

| Model | Every number kept | Headers | Continued table | Text under tables |
| --- | --- | --- | --- | --- |
| `gemini-3.1-flash-lite` | yes | all named | repeats the full header | kept (after the footnote rule) |
| `gemini-3.5-flash-lite` | yes | stacked headers left in the body | repeats only "Three Months Ended" | kept |

The first runs showed two header problems in both models. Stacked headings ("Three Months Ended" above "September 26, 2026") left the dates in the table body, and the continued table had an empty header row. Either way, rows lose their column names once a table is split into chunks. Three rules in the parser prompt (`PARSER_SYSTEM` in `src/ingest/gemini.ts`) fixed these for `gemini-3.1-flash-lite`:

- combine stacked headings into one header row;
- repeat the header row when a table continues from the previous page;
- keep the footnotes under a table. Without this rule it dropped them; with it, every number on all 12 pages was kept.

`chat:live` on the result answered table questions from page 1, page 3, the continued table on page 5 and a footnote on page 11, each with the right citation in 1.7–2.1 s, and refused the off-topic question.

### When the model refuses or skips pages

PDFs are sent 10 pages per request (`PDF_BATCH_PAGES`), so an 80-page file takes 8 requests. A page the model doesn't transcribe would otherwise fall back to the PDF's text layer, where tables lose their layout. So `parsePdf` (`src/ingest/parse.ts`) retries before falling back:

- **A refused request** (for example `RECITATION`, Gemini's filter against repeating published text word for word, or a timeout or 5xx) is split in half, and each half is retried, down to single pages. Only the pages that still fail use the text layer.
- **A skipped page**, one the model left out or returned empty while the text layer has text, is retried once on its own.
- **A per-minute rate limit** isn't a page problem, so the same pages are retried after the wait the API asks for (at most 60 s, 3 times per file), never split. A used-up daily quota, or another permanent error, stops all model calls for the file at once.
- **The budget:** retries are capped per file at `max(10, pages ÷ 2)` extra requests. Ten is enough to isolate one refused page in a 10-page batch by halving. Real parse calls are paced at 12 a minute (`PARSE_REQUESTS_PER_MINUTE`), under Flash-Lite's 15.

On the full 80-page filing:

| | 20-page batches, no retries | 10-page batches with retries |
| --- | --- | --- |
| Pages from the text layer | 21 (page 15, pages 61–80) | 2 (pages 74–75, which have no readable text anyway) |
| Chunks | 185 (58 tables) | 192 (59 tables) |
| Time to ready | 352 s | 589 s |
| 429s | none | none |

The model refused pages 71–80; splitting narrowed that to pages 74 and 75, for about 6 extra requests. Page 15, which the model had left out, now comes from the model. The run is slower because requests are paced and run one after another, but the document keeps its tables, and the previous version keeps answering until it's ready. Pages that still fall back are named in a warning on the document.

### Why a Flash-Lite model answers

Answers used to take about a minute. A timing log (`ask timing: …`, one line per question in the server log) showed that embedding and search take under a second, so the time was in the answer model. The same three Northwind questions, the same prompt and the same JSON schema, with `thinkingLevel: LOW`:

| Model | Per answer | Thinking tokens | Citations valid |
| --- | --- | --- | --- |
| `gemini-3.8-flash` | about 60 s (Step 13 browser checks) | — | yes |
| `gemini-3.5-flash-lite` | 0.6–1.4 s | 0 | 3 of 3, each with its `[1]` marker |
| `gemini-3.1-flash-lite` | 0.8–3.9 s | about 100 | 3 of 3, but some answers left out the marker |

With `gemini-3.5-flash-lite`, `chat:live` answers each question in 1.3–1.9 s end to end, and every check passes, including the injection check. `LOW` is the lowest thinking level `gemini-3.8-flash` accepts (`MINIMAL` returns a 400).

### Free-tier limits

Limits are per project, for each model. The ones that apply to your project are listed on AI Studio's rate-limit page:

| Model | Per minute | Per day |
| --- | --- | --- |
| `gemini-3.8-flash` | — | 20 requests (from the `quotaValue` in its 429 responses) |
| `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite` | 15 requests | 500 requests |
| `gemini-embedding-2` | 100 requests, 30K tokens | 1,000 requests |

So on the free tier, chat allows about 500 answers a day. The app's own limit of 10 questions a minute per user keeps a single user under the 15-a-minute model limit.

**Embeddings are the bottleneck for uploads.** Each text seems to count as one request, even inside a batch (ingestion once peaked at exactly 100 a minute). So ingestion embeds at a steady pace instead of sending batches and waiting for 429s: at most 80 texts and 22K estimated tokens a minute (`EMBEDDING_PACE` in `src/embeddings/config.ts`). Tokens are estimated as characters ÷ 3, not the usual ÷ 4 for prose, because financial tables (numbers, pipes, short labels) use more tokens per character, and ingestion once reached 36.9K tokens a minute. The margin under 100 / 30K leaves room for question embeddings, which aren't paced, so chat never waits behind an upload.

- **A large report takes minutes to embed.** A 200-page report (about 218 chunks of roughly 800 tokens) takes about 6–7 minutes on the free tier. That's acceptable: the documents list shows "processing", and the previous version keeps answering until the new one is ready.
- **About 4–5 large documents a day.** The 1,000-a-day embedding limit covers about 4–5 documents of that size on the free tier.
- **One process at a time.** The pacer is in memory, so each process has its own. The dev server and an `ingest:live` script embedding at the same time can together go over the limit, even though each stays under 80 a minute on its own. Don't run them together. A pacer shared through Postgres would fix this, but isn't worth building for this project.

When a limit stops a question, the page says so, so it isn't mistaken for a bug:

- **Daily limit reached:** "The AI provider's daily limit has been reached. Try again later or use an API key with higher limits." This happens at once, with no retry, since a daily quota won't reset for hours.
- **Per-minute limit:** one retry after at most 5 s. If that's limited too: "The AI provider is rate-limiting requests right now. Wait a minute and try again."

A question can't take longer than 75 s on the server (`CHAT_DEADLINE_MS`). The SDK's own automatic retries are off for answers. Each model request is cut off after 25 s, and a retry (for invalid JSON or a per-minute limit) is made only if a whole request still fits before the deadline. The question's embedding gets one retry of at most 5 s, and a daily quota is never retried, for questions or for ingestion. The page gives up after 90 s, so it always hears from the server first. A used-up daily quota while reading a PDF falls back to the PDF's text layer; a summary that fails leaves the document ready with a "No summary" note.

### Billing

Turning on billing in Google AI Studio moves the project off these small limits. On the paid tier, Google also doesn't use the prompts and responses to improve its products. Set a budget alert or spending cap first, so a bug can't cost much; testing this project uses very little.

