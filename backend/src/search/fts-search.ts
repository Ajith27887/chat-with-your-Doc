import { type SQL, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { EMBEDDING_DIM } from "../embeddings/config.js";
import { searchableChunksFilter } from "./filter.js";
import type { Executor } from "./vector-search.js";

// Full-text searches (Step 11d, and the key-terms list). They catch the exact terms that
// vectors miss: clause numbers like 14.2(b), names, figures in table cells.
//
// websearch_to_tsquery ANDs the question's words (minus stop words), so a
// chunk must contain all of them. A question with no matching chunk gives an
// empty list. That strictness is intended: a full-text hit is one of
// Step 12's signals that the answer is really in the documents.
//
// keyTermSearch() is looser: it ORs only the question's distinctive tokens
// (see key-terms.ts), for ranking.
//
// Each hit also carries its cosine similarity to the question, so a chunk
// found only by full-text search still has a real similarity.
//
// `content` is untrusted document text: send it to the model only as fenced
// data, never as instructions.

export type FtsHit = {
  id: string;
  versionId: string;
  chunkIndex: number;
  kind: "text" | "table";
  sectionTitle: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  content: string;
  rank: number;
  // 1 - cosine distance to the question's embedding.
  similarity: number;
};

type SearchOpts = { limit?: number; documentIds?: readonly string[]; executor?: Executor };

// Strict full-text search: every word of the question must be in the chunk.
export async function ftsSearch(
  userId: string,
  question: string,
  queryEmbedding: number[],
  opts: SearchOpts = {},
): Promise<FtsHit[]> {
  return textSearch(userId, sql`websearch_to_tsquery('english', ${question})`, queryEmbedding, opts);
}

// Key-terms search: any one of the terms (from extractKeyTerms) is enough.
// Each term is parsed with the same 'english' config as chunks.tsv, so
// "14.2(b)" must match as '14.2' & 'b' and "North" as 'north'; the terms are
// ORed together. No terms → no query, no hits.
//
// Its hits help ranking only. They never count as ftsMatched.
export async function keyTermSearch(
  userId: string,
  terms: readonly string[],
  queryEmbedding: number[],
  opts: SearchOpts = {},
): Promise<FtsHit[]> {
  if (terms.length === 0) return [];
  const tsquery = sql.join(
    terms.map((t) => sql`plainto_tsquery('english', ${t})`),
    sql` || `,
  );
  return textSearch(userId, tsquery, queryEmbedding, opts);
}

async function textSearch(
  userId: string,
  tsquery: SQL,
  queryEmbedding: number[],
  opts: SearchOpts,
): Promise<FtsHit[]> {
  const { limit = 20, documentIds, executor = db } = opts;
  if (queryEmbedding.length !== EMBEDDING_DIM) {
    throw new Error(
      `query embedding has ${queryEmbedding.length} dims, expected ${EMBEDDING_DIM}`,
    );
  }
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`limit must be a positive integer (got ${limit})`);

  const q = JSON.stringify(queryEmbedding);
  const result = await executor.execute(sql`
    WITH query AS (SELECT ${tsquery} AS tsq)
    SELECT c.id, c.version_id, c.chunk_index, c.kind, c.section_title,
           c.page_start, c.page_end, c.content,
           ts_rank_cd(c.tsv, query.tsq) AS rank,
           1 - (c.embedding <=> ${q}::vector) AS similarity
    FROM chunks c, query
    WHERE c.tsv @@ query.tsq
      AND ${searchableChunksFilter(userId, documentIds)}
    ORDER BY rank DESC, c.id
    LIMIT ${limit}
  `);

  return result.rows.map((r) => ({
    id: r.id as string,
    versionId: r.version_id as string,
    chunkIndex: r.chunk_index as number,
    kind: r.kind as FtsHit["kind"],
    sectionTitle: r.section_title as string | null,
    pageStart: r.page_start as number | null,
    pageEnd: r.page_end as number | null,
    content: r.content as string,
    rank: Number(r.rank),
    similarity: Number(r.similarity),
  }));
}
