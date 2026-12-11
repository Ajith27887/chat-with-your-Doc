// Checks the database against each product condition, one check per
// condition: `npm run verify:db`. Run it after `npm run migrate` on a fresh
// database.
//
//   Private       user B's filtered search returns none of user A's chunks, and
//                 a chunk whose user_id isn't its version's owner is refused.
//   Versions      a second active version of a document is refused.
//   Wrong answer  a citation to a chunk that doesn't exist is refused.
//   Tables        a kind = table chunk is found by full-text search on a cell
//                 value (a clause number).
//   Delete        deleting a document leaves 0 versions, chunks and citations
//                 for it; deleting a user leaves 0 rows with their id anywhere.
//
// Every scenario runs in its own transaction that is rolled back, so the
// database is left as it was. Exits 1 if any check fails.
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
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

// Every seeded chunk gets this embedding, and so does the search query: if the
// user filter ever leaked, the other user's chunks would tie for first place.
const queryEmbedding = Array.from({ length: EMBEDDING_DIM }, (_, i) => (i % 7) - 3);
const vector = JSON.stringify(queryEmbedding);

const TABLE_CHUNK = [
  "| Clause | Term |",
  "|---|---|",
  "| 14.2(b) | Termination for convenience |",
  "| 7.3 | Payment within 30 days |",
].join("\n");

async function id(tx: Tx, query: SQL): Promise<string> {
  const { rows } = await tx.execute(query);
  return rows[0]!.id as string;
}

async function count(tx: Tx, query: SQL): Promise<number> {
  const { rows } = await tx.execute(query);
  return rows[0]!.n as number;
}

// A user with one document, an active v1 holding a text chunk and a table
// chunk, and a conversation whose assistant answer cites both chunks.
async function seedUser(tx: Tx, name: string) {
  const tag = randomUUID().slice(0, 8);
  const user = await id(
    tx,
    sql`insert into users (email, google_sub)
        values (${`${name}-${tag}@verify-db.local`}, ${`sub-${name}-${tag}`}) returning id`,
  );
  const document = await id(
    tx,
    sql`insert into documents (user_id, title, mime_type)
        values (${user}, 'contract', 'application/pdf') returning id`,
  );
  const version = await id(
    tx,
    sql`insert into document_versions
          (document_id, user_id, version_number, file_path, mime_type, content_sha256, status, is_active)
        values (${document}, ${user}, 1, 'test', 'text/plain', ${"a".repeat(64)}, 'ready', true)
        returning id`,
  );
  const textChunk = await id(
    tx,
    sql`insert into chunks (user_id, version_id, chunk_index, content, embedding, page_start, page_end)
        values (${user}, ${version}, 0, 'The parties agree to the terms below.',
                ${vector}::vector, 1, 1)
        returning id`,
  );
  const tableChunk = await id(
    tx,
    sql`insert into chunks (user_id, version_id, chunk_index, kind, content, embedding, page_start, page_end)
        values (${user}, ${version}, 1, 'table', ${TABLE_CHUNK}, ${vector}::vector, 2, 2)
        returning id`,
  );
  const conversation = await id(
    tx,
    sql`insert into conversations (user_id, title) values (${user}, 'test') returning id`,
  );
  const answer = await id(
    tx,
    sql`insert into messages (conversation_id, user_id, role, content)
        values (${conversation}, ${user}, 'assistant', 'answer') returning id`,
  );
  for (const c of [textChunk, tableChunk]) {
    await tx.execute(sql`insert into message_citations (message_id, chunk_id, user_id)
                         values (${answer}, ${c}, ${user})`);
  }
  return { user, document, version, textChunk, tableChunk, conversation, answer };
}

type Seed = Awaited<ReturnType<typeof seedUser>>;

// Runs body on fresh seed data for users A and B, then rolls back.
async function scenario(body: (tx: Tx, a: Seed, b: Seed) => Promise<void>) {
  try {
    await db.transaction(async (tx) => {
      await body(tx, await seedUser(tx, "a"), await seedUser(tx, "b"));
      throw new Rollback();
    });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
}

// Runs query in a savepoint and reports whether Postgres refused it with the
// expected constraint.
async function refused(tx: Tx, name: string, query: SQL, constraint: string) {
  let error: { code?: string; constraint?: string } | undefined;
  try {
    await tx.transaction(async (sp) => {
      await sp.execute(query);
    });
  } catch (e) {
    error = ((e as { cause?: unknown }).cause ?? e) as typeof error;
  }
  const got = error?.constraint ?? error?.code ?? "accepted";
  check(`${name} (${got})`, got === constraint);
}

// Rows carrying userId in every table that has user data.
async function rowsForUser(tx: Tx, userId: string) {
  const { rows } = await tx.execute(sql`
    select 'users' as t, count(*)::int as n from users where id = ${userId}
    union all select 'documents', count(*)::int from documents where user_id = ${userId}
    union all select 'document_versions', count(*)::int from document_versions where user_id = ${userId}
    union all select 'chunks', count(*)::int from chunks where user_id = ${userId}
    union all select 'conversations', count(*)::int from conversations where user_id = ${userId}
    union all select 'messages', count(*)::int from messages where user_id = ${userId}
    union all select 'message_citations', count(*)::int from message_citations where user_id = ${userId}`);
  return rows as { t: string; n: number }[];
}

try {
  console.log("Private");
  await scenario(async (tx, a, b) => {
    const hits = await vectorSearch(b.user, queryEmbedding, { executor: tx });
    const bChunks = new Set([b.textChunk, b.tableChunk]);
    check(
      `user B's search returns only B's chunks (${hits.length} hits, none of A's)`,
      hits.length === 2 && hits.every((h) => bChunks.has(h.id)),
    );
    await refused(
      tx,
      "a chunk with user A's user_id on user B's version is refused",
      sql`insert into chunks (user_id, version_id, chunk_index, content, embedding)
          values (${a.user}, ${b.version}, 9, 'x', ${vector}::vector)`,
      "chunks_version_fk",
    );
  });

  console.log("Versions");
  await scenario(async (tx, a) => {
    await refused(
      tx,
      "a second active version of a document is refused",
      sql`insert into document_versions
            (document_id, user_id, version_number, file_path, mime_type, content_sha256, status, is_active)
          values (${a.document}, ${a.user}, 2, 'test', 'text/plain', ${"b".repeat(64)}, 'ready', true)`,
      "document_versions_one_active_per_document",
    );
  });

  console.log("Wrong answer");
  await scenario(async (tx, a) => {
    await refused(
      tx,
      "a citation to a chunk that doesn't exist is refused",
      sql`insert into message_citations (message_id, chunk_id, user_id)
          values (${a.answer}, ${randomUUID()}, ${a.user})`,
      "message_citations_chunk_fk",
    );
  });

  console.log("Tables");
  await scenario(async (tx, a) => {
    // Same filter as search: this user's chunks in active versions only.
    const { rows } = await tx.execute(sql`
      select c.id, c.kind from chunks c
      where c.user_id = ${a.user}
        and c.version_id in (select v.id from document_versions v
                             where v.user_id = ${a.user} and v.is_active)
        and c.tsv @@ websearch_to_tsquery('english', '14.2')`);
    check(
      `full-text search for clause "14.2" finds the table chunk (${rows.length} hit)`,
      rows.length === 1 && rows[0]!.id === a.tableChunk && rows[0]!.kind === "table",
    );
  });

  console.log("Delete");
  await scenario(async (tx, a, b) => {
    await tx.execute(sql`delete from documents where id = ${a.document}`);
    const left = await count(
      tx,
      sql`select ((select count(*) from document_versions where document_id = ${a.document})
               + (select count(*) from chunks where version_id = ${a.version})
               + (select count(*) from message_citations
                  where chunk_id in (${a.textChunk}, ${a.tableChunk})))::int as n`,
    );
    check("deleting a document leaves 0 versions, chunks and citations for it", left === 0);
    const bLeft = await count(
      tx,
      sql`select count(*)::int as n from message_citations where message_id = ${b.answer}`,
    );
    check("  …and leaves user B's citations", bLeft === 2);
  });
  await scenario(async (tx, a, b) => {
    await tx.execute(sql`delete from users where id = ${a.user}`);
    const rows = await rowsForUser(tx, a.user);
    const nonzero = rows.filter((r) => r.n !== 0).map((r) => `${r.t}=${r.n}`);
    check(
      `deleting a user leaves 0 rows with their id in ${rows.length} tables${nonzero.length ? ` (${nonzero.join(", ")})` : ""}`,
      nonzero.length === 0,
    );
    const bRows = await rowsForUser(tx, b.user);
    check("  …and leaves user B's rows", bRows.every((r) => r.n > 0));
  });

  const { rows } = await db.execute(
    sql`select count(*)::int as n from users where email like '%@verify-db.local'`,
  );
  check("test data rolled back", rows[0]!.n === 0);
} finally {
  await pool.end();
}

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;
