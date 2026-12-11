// Checks retrieval (Step 11) against an isolated database: `npm run test:retrieval`.
//
// Uses a fake embedder that always returns the unit vector e0 for the
// question. Each chunk's embedding is s·e0 + √(1−s²)·e_j (a distinct axis j),
// so its cosine similarity to the question is exactly s and its vector rank
// is known. Chunk text decides which chunks full-text search matches.
//
// Proves that
//   - rrfMerge scores, de-duplicates, orders and cuts as specified;
//   - a chunk found by both searches ranks above one found by only one;
//   - a chunk found only by full-text search is kept, with its real similarity;
//   - extractKeyTerms keeps numbers, codes and names, never common words;
//   - a key-term match ("North", "Q3") brings in a table chunk that neither
//     vector search nor the strict search finds, without setting ftsMatched;
//   - user B never sees user A's chunks, even with A's exact text or A's
//     documentId;
//   - old versions and processing / failed versions never appear;
//   - the documentIds filter works with one and two ids, [] gives nothing, and
//     a malformed id gives 400;
//   - an empty question gives 400 and a long one is capped;
//   - an embedder failure is reported as 503, never as the upstream status;
//   - every result has the fields a citation needs.
// Exits 1 if any check fails.
import { sql } from "drizzle-orm";
import { db, pool } from "../db/client.js";
import { EMBEDDING_DIM, formatQueryForEmbedding } from "../embeddings/config.js";
import { HttpError } from "../errors.js";
import type { Embedder } from "../ingest/types.js";
import { MAX_QUESTION_CHARS, normalizeQuestion, searchChunks, type SearchResult } from "../search/retrieve.js";
import { extractKeyTerms, MAX_KEY_TERMS } from "../search/key-terms.js";
import { rrfMerge } from "../search/rrf.js";

let failed = 0;
function check(name: string, cond: boolean) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}`);
  if (!cond) failed++;
}
const close = (a: number, b: number, eps = 1e-5) => Math.abs(a - b) < eps;

// ---------------------------------------------------------------------------
// RRF, as a pure function.
{
  const out = rrfMerge([["a", "b", "c"], ["c", "d"]]);
  const score = Object.fromEntries(out.map((e) => [e.id, e.score]));
  check("rrf: scores are Σ 1/(60 + rank), rank from 1",
    close(score.a!, 1 / 61, 1e-12) && close(score.b!, 1 / 62, 1e-12) &&
    close(score.c!, 1 / 63 + 1 / 61, 1e-12) && close(score.d!, 1 / 62, 1e-12));
  check("rrf: de-duplicated by id (4 unique)", out.length === 4);
  check("rrf: in both lists ranks first; ties broken by id",
    out.map((e) => e.id).join(",") === "c,a,b,d");
  check("rrf: ranks recorded per list", JSON.stringify(out[0]!.ranks) === "[3,1]");
  const long = rrfMerge([Array.from({ length: 20 }, (_, i) => `v${String(i).padStart(2, "0")}`), ["v19"]]);
  check("rrf: cut to top 8", long.length === 8);
  check("rrf: last of one list but in both beats 2nd of one list", long[0]!.id === "v19");
  check("rrf: empty lists give nothing", rrfMerge([[], []]).length === 0);
}

// ---------------------------------------------------------------------------
// Key terms, as a pure function.
{
  const eq = (q: string, want: string[]) => {
    const got = extractKeyTerms(q);
    check(`keyTerms ${JSON.stringify(q)} → ${JSON.stringify(got)}`, JSON.stringify(got) === JSON.stringify(want));
  };
  eq("What was the North region's revenue in Q3?", ["North", "Q3"]);
  eq("what does clause 14.2(b) apply to?", ["14.2(b)"]);
  eq("What is the recipe for chocolate cake?", []);
  eq("SEC filing for Northwind 2023", ["SEC", "Northwind", "2023"]);
  eq("Is (Section 7) in the \"Annual Report\"?", ["Section", "7", "Annual", "Report"]);
  eq("Compare q3 and Q3 revenue", ["q3"]);
  const many = extractKeyTerms("Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa");
  check(`keyTerms capped at ${MAX_KEY_TERMS}`, many.length === MAX_KEY_TERMS && many[0] === "Alpha");
}

// ---------------------------------------------------------------------------
// Seed.
const Q = Array.from({ length: EMBEDDING_DIM }, (_, i) => (i === 0 ? 1 : 0));
let nextAxis = 1;
function vectorWithSimilarity(s: number): number[] {
  const v = new Array<number>(EMBEDDING_DIM).fill(0);
  v[0] = s;
  v[nextAxis++] = Math.sqrt(1 - s * s);
  return v;
}

const embedded: string[][] = [];
const fakeEmbedder: Embedder = async (texts) => {
  embedded.push(texts);
  return texts.map(() => Q);
};

async function one(query: ReturnType<typeof sql>) {
  return (await db.execute(query)).rows[0]!;
}
const user = async (name: string) =>
  (await one(sql`insert into users (email, google_sub)
                 values (${`${name}@test-retrieval.local`}, ${`sub-${name}`}) returning id`)).id as string;
const document = async (userId: string, title: string) =>
  (await one(sql`insert into documents (user_id, title, mime_type)
                 values (${userId}, ${title}, 'application/pdf') returning id`)).id as string;
let sha = 0;
const version = async (
  documentId: string, userId: string, n: number,
  status: "processing" | "ready" | "failed", active: boolean,
) =>
  (await one(sql`insert into document_versions
                   (document_id, user_id, version_number, file_path, mime_type, content_sha256, status, is_active)
                 values (${documentId}, ${userId}, ${n}, 'test', 'application/pdf',
                         ${(sha++).toString(16).padStart(64, "0")}, ${status}, ${active})
                 returning id`)).id as string;
const chunkIdx = new Map<string, number>();
async function chunk(
  userId: string, versionId: string, content: string, similarity: number,
  extra: { kind?: "text" | "table"; page?: number; section?: string } = {},
) {
  const i = chunkIdx.get(versionId) ?? 0;
  chunkIdx.set(versionId, i + 1);
  const page = extra.page ?? 1;
  return (await one(sql`
    insert into chunks (user_id, version_id, chunk_index, kind, section_title, page_start, page_end, content, embedding)
    values (${userId}, ${versionId}, ${i}, ${extra.kind ?? "text"}, ${extra.section ?? null}, ${page}, ${page},
            ${content}, ${JSON.stringify(vectorWithSimilarity(similarity))}::vector)
    returning id`)).id as string;
}

const QUESTION = "revenue clause 14.2(b)";
const MATCH = "Revenue is governed by clause 14.2(b) of the agreement.";
// Excluded chunks also carry the key terms, so the key-terms search is held
// to the same filter.
const MATCH_ALL = `${MATCH} North Q3 figures.`;
const NATURAL = "What was the North region's revenue in Q3?";

const userA = await user("a");
const userB = await user("b");

// A1: old v1 (ready, inactive) and active v2.
const docA1 = await document(userA, "Contract A1");
const a1v1 = await version(docA1, userA, 1, "ready", false);
const a1v2 = await version(docA1, userA, 2, "ready", true);
// A2: a second active document.
const docA2 = await document(userA, "Contract A2");
const a2v1 = await version(docA2, userA, 1, "ready", true);
// A3: only a version still processing. A4: only a failed version.
const docA3 = await document(userA, "Contract A3");
const a3v1 = await version(docA3, userA, 1, "processing", false);
const docA4 = await document(userA, "Contract A4");
const a4v1 = await version(docA4, userA, 1, "failed", false);
// B1: user B's own document, with A's exact text.
const docB1 = await document(userB, "Contract B1");
const b1v1 = await version(docB1, userB, 1, "ready", true);

const ids = {
  // Vector rank 1, no full-text match.
  vecTop: await chunk(userA, a1v2, "Unrelated introduction about the parties.", 0.95, { page: 1 }),
  // Vector rank 2 and a full-text match.
  both: await chunk(userA, a1v2, MATCH, 0.9, { page: 2, section: "Terms" }),
  // In A2: vector rank 3 and a full-text match; a table chunk.
  a2: await chunk(userA, a2v1, `| Item | Clause |\n| --- | --- |\n| Revenue | 14.2(b) |`, 0.85, { kind: "table", page: 5 }),
  // Full-text only: too far for the vector top 20.
  ftsOnly: await chunk(userA, a1v2, "Revenue under clause 14.2(b) is paid quarterly.", 0.0, { page: 9 }),
  // Key terms only (North, Q3): no word "revenue", too far for the vector top 20.
  northTable: await chunk(userA, a1v2, "| Region | Q2 | Q3 |\n| --- | --- | --- |\n| North | 410 | 482 |", 0.01,
    { kind: "table", page: 4 }),
  // Must never appear: better similarity and the exact text, but excluded.
  oldVersion: await chunk(userA, a1v1, MATCH_ALL, 0.99),
  processing: await chunk(userA, a3v1, MATCH_ALL, 0.99),
  failedVersion: await chunk(userA, a4v1, MATCH_ALL, 0.99),
  userB: await chunk(userB, b1v1, MATCH_ALL, 0.98),
};
// 25 fillers between 0.6 and 0.3, so the vector list fills up before ftsOnly.
for (let i = 0; i < 25; i++) await chunk(userA, a1v2, `Filler paragraph number ${i}.`, 0.6 - i * 0.012, { page: 3 });
await db.execute(sql`analyze chunks`);

const excluded = new Set([ids.oldVersion, ids.processing, ids.failedVersion, ids.userB]);

async function status(run: () => Promise<unknown>): Promise<number | "ok"> {
  try {
    await run();
    return "ok";
  } catch (e) {
    if (e instanceof HttpError) return e.status;
    throw e;
  }
}

try {
  // -------------------------------------------------------------------------
  // Ranking and signals.
  const a = await searchChunks(userA, `  ${QUESTION}  `, { embedder: fakeEmbedder });
  const order = a.results.map((r) => r.chunkId);
  const by = new Map(a.results.map((r) => [r.chunkId, r]));
  check(`A: 8 results (got ${a.results.length})`, a.results.length === 8);
  check("A: question embedded trimmed with the query prefix",
    embedded.at(-1)?.length === 1 && embedded.at(-1)![0] === formatQueryForEmbedding(QUESTION));
  check("A: chunks found by both searches rank first (both, a2)",
    new Set(order.slice(0, 2)).size === 2 && order.slice(0, 2).every((id) => id === ids.both || id === ids.a2));
  check("A: in both lists ranks above vector-only rank 1",
    order.indexOf(ids.both) < order.indexOf(ids.vecTop) && order.indexOf(ids.a2) < order.indexOf(ids.vecTop));
  const fo = by.get(ids.ftsOnly);
  check("A: full-text-only chunk kept, ftsMatched, real similarity ≈ 0",
    fo !== undefined && fo.ftsMatched && close(fo.similarity, 0));
  check("A: ftsMatched true only for full-text matches",
    a.results.every((r) => r.ftsMatched === [ids.both, ids.a2, ids.ftsOnly].includes(r.chunkId)));
  check("A: similarities match the seeded values",
    close(by.get(ids.vecTop)!.similarity, 0.95) && close(by.get(ids.both)!.similarity, 0.9) &&
    close(by.get(ids.a2)!.similarity, 0.85));
  check("A: sorted by rrfScore, descending",
    a.results.every((r, i) => i === 0 || r.rrfScore <= a.results[i - 1]!.rrfScore));
  check("A: rrfScore of the both chunk is 1/62 + its strict and key-term RRF terms",
    [1, 2, 3].some((r1) => [1, 2, 3].some((r2) =>
      close(by.get(ids.both)!.rrfScore, 1 / 62 + 1 / (60 + r1) + 1 / (60 + r2), 1e-12))));
  check(`A: keyTerms ${JSON.stringify(a.keyTerms)}`, JSON.stringify(a.keyTerms) === JSON.stringify(["14.2(b)"]));
  check(`A: bestSimilarity is the top vector hit, 0.95 (got ${a.bestSimilarity})`,
    a.bestSimilarity !== null && close(a.bestSimilarity, 0.95));
  check("A: never old, processing or failed versions, never user B",
    a.results.every((r) => !excluded.has(r.chunkId)));

  // Result shape.
  const b = by.get(ids.both)!;
  const keys: (keyof SearchResult)[] = ["chunkId", "documentId", "documentTitle", "versionNumber", "pageStart",
    "pageEnd", "kind", "sectionTitle", "content", "similarity", "ftsMatched", "keyTermMatched", "rrfScore"];
  check("shape: every field present", a.results.every((r) => keys.every((k) => k in r)) &&
    Object.keys(b).length === keys.length);
  check("shape: citation fields are right",
    b.documentId === docA1 && b.documentTitle === "Contract A1" && b.versionNumber === 2 &&
    b.pageStart === 2 && b.pageEnd === 2 && b.kind === "text" && b.sectionTitle === "Terms" && b.content === MATCH);
  const t = by.get(ids.a2)!;
  check("shape: table chunk from A2", t.kind === "table" && t.documentId === docA2 && t.pageStart === 5);

  // -------------------------------------------------------------------------
  // Privacy.
  const bRes = await searchChunks(userB, QUESTION, { embedder: fakeEmbedder });
  check("B: only B's chunk", bRes.results.length === 1 && bRes.results[0]!.chunkId === ids.userB &&
    bRes.results[0]!.documentId === docB1);
  check("B: bestSimilarity from B's own chunk (0.98)", bRes.bestSimilarity !== null && close(bRes.bestSimilarity, 0.98));
  const bWithA = await searchChunks(userB, QUESTION, { embedder: fakeEmbedder, documentIds: [docA1, docA2] });
  check("B passing A's documentIds: nothing", bWithA.results.length === 0 && bWithA.bestSimilarity === null);

  // -------------------------------------------------------------------------
  // documentIds.
  const onlyA2 = await searchChunks(userA, QUESTION, { embedder: fakeEmbedder, documentIds: [docA2] });
  check("documentIds [A2]: only A2", onlyA2.results.length === 1 && onlyA2.results[0]!.chunkId === ids.a2 &&
    close(onlyA2.bestSimilarity!, 0.85));
  const two = await searchChunks(userA, QUESTION, { embedder: fakeEmbedder, documentIds: [docA1, docA2.toUpperCase()] });
  check("documentIds [A1, A2]: both documents, nothing else",
    two.results.some((r) => r.documentId === docA1) && two.results.some((r) => r.documentId === docA2) &&
    two.results.every((r) => r.documentId === docA1 || r.documentId === docA2));
  const onlyA3 = await searchChunks(userA, QUESTION, { embedder: fakeEmbedder, documentIds: [docA3, docA4] });
  check("documentIds [A3 processing, A4 failed]: nothing", onlyA3.results.length === 0);
  const callsBefore = embedded.length;
  const none = await searchChunks(userA, QUESTION, { embedder: fakeEmbedder, documentIds: [] });
  check("documentIds []: nothing, and no embedding call",
    none.results.length === 0 && none.bestSimilarity === null && embedded.length === callsBefore);
  check("documentIds with a malformed id: 400",
    (await status(() => searchChunks(userA, QUESTION, { embedder: fakeEmbedder, documentIds: [docA1, "nope"] }))) === 400);

  // -------------------------------------------------------------------------
  // Question handling.
  check("empty question: 400", (await status(() => searchChunks(userA, "", { embedder: fakeEmbedder }))) === 400);
  check("whitespace question: 400", (await status(() => searchChunks(userA, " \n\t ", { embedder: fakeEmbedder }))) === 400);
  check("non-string question: 400", (await status(async () => normalizeQuestion(undefined))) === 400);
  await searchChunks(userA, "x".repeat(5000), { embedder: fakeEmbedder });
  check(`long question capped at ${MAX_QUESTION_CHARS} characters`,
    embedded.at(-1)![0] === formatQueryForEmbedding("x".repeat(MAX_QUESTION_CHARS)));
  const unauthorized: Embedder = async () => {
    throw Object.assign(new Error("API key not valid"), { status: 401 });
  };
  check("embedder failure (upstream 401) becomes 503",
    (await status(() => searchChunks(userA, QUESTION, { embedder: unauthorized }))) === 503);
  const offTopic = await searchChunks(userA, "What is the recipe for chocolate cake?", { embedder: fakeEmbedder });
  check("off-topic: no key terms, no full-text or key-term matches (vector results only)",
    offTopic.keyTerms.length === 0 && offTopic.results.length === 8 &&
    offTopic.results.every((r) => !r.ftsMatched && !r.keyTermMatched));

  // -------------------------------------------------------------------------
  // Key terms: a natural question about a table figure.
  const nat = await searchChunks(userA, NATURAL, { embedder: fakeEmbedder });
  const table = nat.results.find((r) => r.chunkId === ids.northTable);
  check(`natural: keyTerms ${JSON.stringify(nat.keyTerms)}`, JSON.stringify(nat.keyTerms) === JSON.stringify(["North", "Q3"]));
  check("natural: the North/Q3 table chunk is found (only through key terms)",
    table !== undefined && close(table.similarity, 0.01) && table.kind === "table" && table.pageStart === 4);
  check("natural: it has keyTermMatched, but not ftsMatched (not strong evidence)",
    table !== undefined && table.keyTermMatched && !table.ftsMatched);
  check("natural: nothing has ftsMatched (no chunk has every word)", nat.results.every((r) => !r.ftsMatched));
  check("natural: never old, processing or failed versions, never user B",
    nat.results.every((r) => !excluded.has(r.chunkId)));
  const natB = await searchChunks(userB, NATURAL, { embedder: fakeEmbedder });
  check("natural as B: only B's chunk",
    natB.results.length === 1 && natB.results[0]!.chunkId === ids.userB && natB.results[0]!.keyTermMatched);
  const natA2 = await searchChunks(userA, NATURAL, { embedder: fakeEmbedder, documentIds: [docA2] });
  check("natural with documentIds [A2]: the A1 table is filtered out",
    natA2.results.every((r) => r.documentId === docA2));
} finally {
  await pool.end();
}

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;
