import { sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { EMBEDDING_DIM } from "../embeddings/config.js";

// Vector half of the search (Step 11).
//
// Every connection runs with hnsw.iterative_scan = relaxed_order (see
// db/client.ts), so the HNSW scan can return rows slightly out of distance
// order. The top-k cut, RRF ranks and the refusal threshold all depend on that
// order, so we never trust it: the filtered approximate search runs in a
// MATERIALIZED CTE with some extra candidates, and the outer query sorts them
// again by exact distance.
//
// `content` is untrusted document text: send it to the model only as fenced
// data, never as instructions.

export type VectorHit = {
  id: string;
  versionId: string;
  chunkIndex: number;
  kind: "text" | "table";
  sectionTitle: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  content: string;
  // Cosine distance (0 = identical). Strictly what the outer query sorted on.
  distance: number;
};

type Executor = Pick<typeof db, "execute">;

export async function vectorSearch(
  userId: string,
  queryEmbedding: number[],
  opts: { limit?: number; candidates?: number; executor?: Executor } = {},
): Promise<VectorHit[]> {
  const { limit = 20, candidates = 40, executor = db } = opts;
  if (queryEmbedding.length !== EMBEDDING_DIM) {
    throw new Error(
      `query embedding has ${queryEmbedding.length} dims, expected ${EMBEDDING_DIM}`,
    );
  }
  if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(candidates) || candidates < limit) {
    throw new Error(`need integers with 1 <= limit <= candidates (got ${limit}, ${candidates})`);
  }

  const q = JSON.stringify(queryEmbedding);
  // The inner ORDER BY repeats the operator expression (not the alias) so the
  // HNSW index can serve it. The outer query only sees the CTE's columns, so it
  // sorts on `distance`; `id` breaks ties so the order is deterministic.
  const result = await executor.execute(sql`
    WITH candidates AS MATERIALIZED (
      SELECT c.id, c.version_id, c.chunk_index, c.kind, c.section_title,
             c.page_start, c.page_end, c.content,
             c.embedding <=> ${q}::vector AS distance
      FROM chunks c
      WHERE c.user_id = ${userId}
        AND c.version_id IN (
          SELECT v.id FROM document_versions v
          WHERE v.user_id = ${userId} AND v.is_active
        )
      ORDER BY c.embedding <=> ${q}::vector
      LIMIT ${candidates}
    )
    SELECT * FROM candidates
    ORDER BY distance, id
    LIMIT ${limit}
  `);

  return result.rows.map((r) => ({
    id: r.id as string,
    versionId: r.version_id as string,
    chunkIndex: r.chunk_index as number,
    kind: r.kind as VectorHit["kind"],
    sectionTitle: r.section_title as string | null,
    pageStart: r.page_start as number | null,
    pageEnd: r.page_end as number | null,
    content: r.content as string,
    distance: Number(r.distance),
  }));
}
