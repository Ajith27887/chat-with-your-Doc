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
| `GET /conversations/:id/messages` | Returns the messages in order, each answer with its citations (quote, document, version, pages). |
| `POST /conversations/:id/messages` | Asks `{ question, documentIds? }`, streamed as Server-Sent Events (see below). |
| `DELETE /conversations/:id` | Deletes it with its messages and citations. |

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

Rate limits, bad input and unknown conversations are rejected before the stream opens, with normal 429/400/404 responses. A failure after the stream has opened, for example Gemini being unavailable, can't change the HTTP status any more. It arrives as `event: error` with `{"status":503,"message":"Chat is temporarily unavailable"}`, the details go only to the server log, and nothing is saved, so the question can simply be asked again.

### Known limitation: follow-up questions

The search uses only the current question, so that an off-topic follow-up can't get past Gate 1 on the previous question's score. As a result, short follow-ups such as "And what about Q4?" will often fall below the threshold and be refused. That's safe, but frustrating.

The planned fix is to rewrite the follow-up into a standalone question before searching ("What was the North region's revenue in Q4?"), using a small model call that sees the recent turns. The rewritten question then goes through the same three gates. This isn't built yet.

### Model and checks

- **Model:** `GEMINI_CHAT_MODEL`. If it's unset, answers use `GEMINI_MODEL`. Questions are embedded with gemini-embedding-2, as in retrieval.
- **`npm run test:chat`:** uses a fake search and a fake model, and checks every gate, the SSE events, privacy, the rate limit, what is saved, and delete. It includes a check that a deleted document leaves nothing behind: a unique phrase is uploaded, quoted in a cited answer, and the document is deleted. The phrase must then be in no text column of the database (answers, citation quotes, chunks, summaries, the job tables) and in no uploaded file.
- **`npm run chat:live -- --user <id>`:** asks real questions against kept documents and checks the injection defense.
