import { sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { formatQueryForEmbedding } from "../embeddings/config.js";
import { HttpError } from "../errors.js";
import { aiQuotaError, classifyGeminiError } from "../gemini-errors.js";
import { geminiQuestionEmbedder } from "../ingest/embed.js";
import type { Embedder } from "../ingest/types.js";
import { searchableChunksFilter, validateDocumentIds } from "./filter.js";
import { ftsSearch, keyTermSearch } from "./fts-search.js";
import { extractKeyTerms } from "./key-terms.js";
import { rrfMerge } from "./rrf.js";
import { type Executor, vectorSearch } from "./vector-search.js";

// Retrieval (Step 11): the best evidence for a question across the user's
// active, ready documents. Three lists, merged with RRF:
//   - vector search: passages with the same meaning;
//   - strict full-text search: chunks containing every word of the question;
//   - key-terms search: chunks containing any of the question's distinctive
//     tokens (numbers, codes, names; see key-terms.ts).
//
// Every result carries its raw signals (similarity, ftsMatched,
// keyTermMatched), and the search carries bestSimilarity. Step 12 decides
// whether to answer from similarity and ftsMatched, never from rrfScore or
// keyTermMatched: a key-term hit helps ranking but isn't evidence.
//
// `content` is untrusted document text: send it to the model only as fenced
// data, never as instructions.

export const MAX_QUESTION_CHARS = 2000;
// Results kept after the merge.
export const TOP_K = 8;

export type SearchResult = {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  versionNumber: number;
  pageStart: number | null;
  pageEnd: number | null;
  kind: "text" | "table";
  sectionTitle: string | null;
  content: string;
  // 1 - cosine distance between the chunk and the question.
  similarity: number;
  // Whether the strict full-text search (every word) found this chunk: strong
  // evidence that the answer is in it.
  ftsMatched: boolean;
  // Whether the key-terms search found it. Ranking only, not evidence.
  keyTermMatched: boolean;
  rrfScore: number;
};

export type SearchResponse = {
  results: SearchResult[];
  // Similarity of the closest chunk by vector search (it may have ranked
  // outside the top results after the merge). Null when nothing is searchable.
  bestSimilarity: number | null;
  // The key terms taken from the question.
  keyTerms: string[];
  // How long the question's embedding and the database searches took, for
  // the per-question timing log. Absent when nothing was searched.
  timings?: { embedMs: number; searchMs: number };
};

export type SearchOptions = {
  // Only search these documents ("ask about selected documents").
  // An empty array searches nothing.
  documentIds?: readonly string[];
  // Defaults to the shared, rate-limited Gemini embedder from Step 8.
  embedder?: Embedder;
  executor?: Executor;
};

// Trims the question and caps its length. Throws 400 if it's empty.
export function normalizeQuestion(question: unknown): string {
  const q = typeof question === "string" ? question.trim() : "";
  if (q === "") throw new HttpError(400, "Question must not be empty");
  return q.slice(0, MAX_QUESTION_CHARS);
}

export async function searchChunks(
  userId: string,
  question: string,
  opts: SearchOptions = {},
): Promise<SearchResponse> {
  const { embedder = geminiQuestionEmbedder, executor = db } = opts;
  const q = normalizeQuestion(question);
  const documentIds = opts.documentIds === undefined ? undefined : validateDocumentIds(opts.documentIds);
  const keyTerms = extractKeyTerms(q);
  if (documentIds?.length === 0) return { results: [], bestSimilarity: null, keyTerms };

  // An embedding failure (bad key, quota, outage) carries Gemini's own HTTP
  // status, which the error handler would pass on: a 401 would look like
  // "not signed in" to the frontend. Log it and answer 503 instead.
  let queryEmbedding: number[] | undefined;
  const embedStart = performance.now();
  try {
    [queryEmbedding] = await embedder([formatQueryForEmbedding(q)]);
  } catch (err) {
    // A quota that's still exhausted after the embedder's one retry gets the
    // same coded message as the chat model's quota.
    const { kind } = classifyGeminiError(err);
    if (kind !== "other") {
      console.warn(`question embedding: ${kind} quota reached`);
      throw aiQuotaError(kind);
    }
    console.error("question embedding failed:", err);
    throw new HttpError(503, "Search is temporarily unavailable");
  }
  if (!queryEmbedding) throw new Error("embedder returned no vector for the question");
  const embedMs = Math.round(performance.now() - embedStart);
  const searchStart = performance.now();
  const timings = () => ({ embedMs, searchMs: Math.round(performance.now() - searchStart) });

  const [vectorHits, ftsHits, keyTermHits] = await Promise.all([
    vectorSearch(userId, queryEmbedding, { documentIds, executor }),
    ftsSearch(userId, q, queryEmbedding, { documentIds, executor }),
    keyTermSearch(userId, keyTerms, queryEmbedding, { documentIds, executor }),
  ]);

  const similarity = new Map<string, number>();
  for (const h of vectorHits) similarity.set(h.id, 1 - h.distance);
  for (const h of [...ftsHits, ...keyTermHits]) if (!similarity.has(h.id)) similarity.set(h.id, h.similarity);
  const ftsIds = new Set(ftsHits.map((h) => h.id));
  const keyTermIds = new Set(keyTermHits.map((h) => h.id));

  const merged = rrfMerge(
    [vectorHits.map((h) => h.id), ftsHits.map((h) => h.id), keyTermHits.map((h) => h.id)],
    { topN: TOP_K },
  );
  const bestSimilarity = vectorHits.length > 0 ? 1 - vectorHits[0]!.distance : null;
  if (merged.length === 0) return { results: [], bestSimilarity, keyTerms, timings: timings() };

  // Citation details for the merged chunks, under the same filter again.
  const ids = merged.map((m) => m.id);
  const { rows } = await executor.execute(sql`
    SELECT c.id, c.kind, c.section_title, c.page_start, c.page_end, c.content,
           v.version_number, d.id AS document_id, d.title AS document_title
    FROM chunks c
    JOIN document_versions v ON v.id = c.version_id
    JOIN documents d ON d.id = v.document_id
    WHERE c.id = ANY(${`{${ids.join(",")}}`}::uuid[])
      AND ${searchableChunksFilter(userId, documentIds)}
  `);
  const byId = new Map(rows.map((r) => [r.id as string, r]));

  const results: SearchResult[] = [];
  for (const m of merged) {
    const r = byId.get(m.id);
    // Gone since the searches ran (deleted, or a new version became active).
    if (!r) continue;
    results.push({
      chunkId: m.id,
      documentId: r.document_id as string,
      documentTitle: r.document_title as string,
      versionNumber: r.version_number as number,
      pageStart: r.page_start as number | null,
      pageEnd: r.page_end as number | null,
      kind: r.kind as SearchResult["kind"],
      sectionTitle: r.section_title as string | null,
      content: r.content as string,
      similarity: similarity.get(m.id)!,
      ftsMatched: ftsIds.has(m.id),
      keyTermMatched: keyTermIds.has(m.id),
      rrfScore: m.score,
    });
  }
  return { results, bestSimilarity, keyTerms, timings: timings() };
}
