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

Asking is limited to 20 questions a minute per user, so one account can't run up the AI bill. The limit is in memory, so it applies per server process.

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
| Reading PDFs and writing summaries | `GEMINI_PARSE_MODEL` (older name `GEMINI_MODEL` still works) | `gemini-3.8-flash` |

### Why a Flash-Lite model answers

Answers used to take about a minute. A timing log (`ask timing: …`, one line per question in the server log) showed that embedding and search take under a second, so the time was in the answer model. The same three Northwind questions, the same prompt and the same JSON schema, with `thinkingLevel: LOW`:

| Model | Per answer | Thinking tokens | Citations valid |
| --- | --- | --- | --- |
| `gemini-3.8-flash` | about 60 s (Step 13 browser checks) | — | yes |
| `gemini-3.5-flash-lite` | 0.6–1.4 s | 0 | 3 of 3, each with its `[1]` marker |
| `gemini-3.1-flash-lite` | 0.8–3.9 s | about 100 | 3 of 3, but some answers left out the marker |

With `gemini-3.5-flash-lite`, `chat:live` answers each question in 1.3–1.9 s end to end, and every check passes, including the injection check. `LOW` is the lowest thinking level `gemini-3.8-flash` accepts (`MINIMAL` returns a 400).

### Free-tier limits

On the free tier, Google limited each generation model to **20 requests a day per project** (from the `quotaValue` in its 429 responses). That's about 20 answers a day, and PDF reading and summaries count against the parse model's own 20. The limits that apply to your project are listed on AI Studio's rate-limit page.

When a limit stops a question, the page says so, so it isn't mistaken for a bug:

- **Daily limit reached:** "The AI provider's daily limit has been reached. Try again later or use an API key with higher limits." This happens at once, with no retry, since a daily quota won't reset for hours.
- **Per-minute limit:** one retry after at most 5 s. If that's limited too: "The AI provider is rate-limiting requests right now. Wait a minute and try again."

A question can't take longer than 75 s on the server (`CHAT_DEADLINE_MS`). The SDK's own automatic retries are off for answers. Each model request is cut off after 25 s, and a retry (for invalid JSON or a per-minute limit) is made only if a whole request still fits before the deadline. The question's embedding gets one retry of at most 5 s, and a daily quota is never retried, for questions or for ingestion. The page gives up after 90 s, so it always hears from the server first. A used-up daily quota while reading a PDF falls back to the PDF's text layer; a summary that fails leaves the document ready with a "No summary" note.

### Billing

Turning on billing in Google AI Studio moves the project off these small limits. On the paid tier, Google also doesn't use the prompts and responses to improve its products. Set a budget alert or spending cap first, so a bug can't cost much; testing this project uses very little.

