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
