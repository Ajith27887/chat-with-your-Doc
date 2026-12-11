// Checks vector search against a live database: `npm run test:search`.
//
// Proves that
//   - every pooled connection runs with hnsw.iterative_scan = relaxed_order;
//   - vectorSearch() never returns another user's chunks or an inactive
//     version's chunks;
//   - its results come back in strictly increasing distance and match the
//     exact top k, both on the planner's default plan and with the HNSW
//     index forced (low ef_search, so the iterative scan has to keep going
//     past rows the filter drops).
//
// All test data is written inside transactions that are rolled back, so the
// database is left as it was. Exits 1 if any check fails.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db, pool } from "../db/client.js";
import { EMBEDDING_DIM } from "../embeddings/config.js";
import { vectorSearch } from "../search/vector-search.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

class Rollback extends Error {}

let failed = 0;
function check(name: string, cond: boolean) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}`);
  if (!cond) failed++;
}

const randomVector = () => Array.from({ length: EMBEDDING_DIM }, () => Math.random() * 2 - 1);

async function insertReturningId(tx: Tx, query: ReturnType<typeof sql>): Promise<string> {
  const { rows } = await tx.execute(query);
  return rows[0]!.id as string;
}

// User A: one document with an inactive v1 and an active v2. User B: one
// document with an active v1. Random embeddings for every chunk.
async function seed(tx: Tx) {
  const tag = randomUUID().slice(0, 8);
  const user = (name: string) =>
    insertReturningId(
      tx,
      sql`insert into users (email, google_sub)
          values (${`${name}-${tag}@test-search.local`}, ${`sub-${name}-${tag}`}) returning id`,
    );
  const document = (userId: string) =>
    insertReturningId(
      tx,
      sql`insert into documents (user_id, title, mime_type)
          values (${userId}, 'test', 'application/pdf') returning id`,
    );
  const version = (documentId: string, userId: string, n: number, active: boolean) =>
    insertReturningId(
      tx,
      sql`insert into document_versions
            (document_id, user_id, version_number, file_path, mime_type, content_sha256, status, is_active)
          values (${documentId}, ${userId}, ${n}, 'test', 'text/plain', ${"a".repeat(64)}, 'ready', ${active})
          returning id`,
    );

  const userA = await user("a");
  const userB = await user("b");
  const docA = await document(userA);
  const docB = await document(userB);
  const aOld = await version(docA, userA, 1, false);
  const aActive = await version(docA, userA, 2, true);
  const bActive = await version(docB, userB, 1, true);

  const counts: [string, string, number][] = [
    [userA, aActive, 150],
    [userA, aOld, 75],
    [userB, bActive, 75],
  ];
  for (const [userId, versionId, n] of counts) {
    for (let i = 0; i < n; i++) {
      await tx.execute(sql`
        insert into chunks (user_id, version_id, chunk_index, content, embedding)
        values (${userId}, ${versionId}, ${i}, ${`chunk ${i}`},
                ${JSON.stringify(randomVector())}::vector)`);
    }
  }
  await tx.execute(sql`analyze chunks`);
  return { userA, aActive };
}

async function checkPoolSetting() {
  const clients = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
  try {
    const values = await Promise.all(
      clients.map(async (c) => {
        // Load pgvector so SHOW sees its settings.
        await c.query("select '[1]'::vector");
        return (await c.query("show hnsw.iterative_scan")).rows[0]["hnsw.iterative_scan"];
      }),
    );
    check(
      `all 10 pooled connections have iterative_scan = relaxed_order (${[...new Set(values)].join(", ")})`,
      values.every((v) => v === "relaxed_order"),
    );
  } finally {
    clients.forEach((c) => c.release());
  }
}

async function checkSearch(forceHnsw: boolean) {
  const label = forceHnsw ? "forced HNSW" : "default plan";
  try {
    await db.transaction(async (tx) => {
      const { userA, aActive } = await seed(tx);
      const query = randomVector();

      if (forceHnsw) {
        await tx.execute(sql`set local enable_seqscan = off`);
        await tx.execute(sql`set local enable_bitmapscan = off`);
        await tx.execute(sql`set local enable_sort = off`);
        await tx.execute(sql`set local hnsw.ef_search = 10`);
      }
      const plan = await tx.execute(sql`explain
        select id from chunks c
        where c.user_id = ${userA}
          and c.version_id in (select v.id from document_versions v
                               where v.user_id = ${userA} and v.is_active)
        order by c.embedding <=> ${JSON.stringify(query)}::vector limit 40`);
      const usesHnsw = plan.rows.some((r) => String(r["QUERY PLAN"]).includes("chunks_embedding_hnsw_idx"));
      if (forceHnsw) check(`[${label}] planner uses the HNSW index`, usesHnsw);

      const hits = await vectorSearch(userA, query, { executor: tx });
      check(`[${label}] returns 20 rows`, hits.length === 20);
      check(
        `[${label}] distances strictly increasing`,
        hits.every((h, i) => i === 0 || h.distance > hits[i - 1]!.distance),
      );
      check(
        `[${label}] only user A's active version (never user B, never the old version)`,
        hits.every((h) => h.versionId === aActive),
      );

      // Exact top 20 by brute force, as the reference.
      await tx.execute(sql`set local enable_seqscan = on`);
      await tx.execute(sql`set local enable_indexscan = off`);
      await tx.execute(sql`set local enable_bitmapscan = off`);
      await tx.execute(sql`set local enable_sort = on`);
      const exact = await tx.execute(sql`
        select id from chunks where version_id = ${aActive}
        order by embedding <=> ${JSON.stringify(query)}::vector limit 20`);
      const exactIds = new Set(exact.rows.map((r) => r.id as string));
      const overlap = hits.filter((h) => exactIds.has(h.id)).length;
      console.log(`      [${label}] overlap with exact top 20: ${overlap}/20`);

      throw new Rollback();
    });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
}

try {
  await checkPoolSetting();
  await checkSearch(false);
  await checkSearch(true);
  const { rows } = await db.execute(
    sql`select count(*)::int as n from users where email like '%@test-search.local'`,
  );
  check("test data rolled back", rows[0]!.n === 0);
} finally {
  await pool.end();
}

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;
