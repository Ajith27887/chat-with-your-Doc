// Checks the chat tables' constraints against a live database:
// `npm run test:chat-schema`.
//
// Proves that
//   - deleting a chunk removes its citation rows, and the message stays;
//   - deleting a conversation removes its messages and their citations;
//   - deleting a document (through its versions and chunks) removes its
//     citations, and deleting a user removes their conversations;
//   - a citation must point to a real chunk of the same user, a message's
//     user_id must match its conversation's owner, and a message can't cite the
//     same chunk twice.
//
// Every case runs in its own transaction that is rolled back, so the database
// is left as it was. Exits 1 if any check fails.
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { db, pool } from "../db/client.js";
import { EMBEDDING_DIM } from "../embeddings/config.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

class Rollback extends Error {}

let failed = 0;
function check(name: string, cond: boolean) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}`);
  if (!cond) failed++;
}

const vector = JSON.stringify(Array.from({ length: EMBEDDING_DIM }, () => 0.1));

async function id(tx: Tx, query: SQL): Promise<string> {
  const { rows } = await tx.execute(query);
  return rows[0]!.id as string;
}

async function count(tx: Tx, query: SQL): Promise<number> {
  const { rows } = await tx.execute(query);
  return rows[0]!.n as number;
}

// A user with one document, one active version and two chunks, and one
// conversation holding a user message and an assistant message that cites
// both chunks.
async function seedUser(tx: Tx, name: string) {
  const tag = randomUUID().slice(0, 8);
  const user = await id(
    tx,
    sql`insert into users (email, google_sub)
        values (${`${name}-${tag}@test-chat.local`}, ${`sub-${name}-${tag}`}) returning id`,
  );
  const document = await id(
    tx,
    sql`insert into documents (user_id, title, mime_type)
        values (${user}, 'test', 'application/pdf') returning id`,
  );
  const version = await id(
    tx,
    sql`insert into document_versions
          (document_id, user_id, version_number, file_path, mime_type, content_sha256, status, is_active)
        values (${document}, ${user}, 1, 'test', 'text/plain', ${"a".repeat(64)}, 'ready', true)
        returning id`,
  );
  const chunk = (i: number) =>
    id(
      tx,
      sql`insert into chunks (user_id, version_id, chunk_index, content, embedding)
          values (${user}, ${version}, ${i}, ${`chunk ${i}`}, ${vector}::vector)
          returning id`,
    );
  const chunk1 = await chunk(0);
  const chunk2 = await chunk(1);
  const conversation = await id(
    tx,
    sql`insert into conversations (user_id, title) values (${user}, 'test') returning id`,
  );
  const message = (role: string, content: string) =>
    id(
      tx,
      sql`insert into messages (conversation_id, user_id, role, content)
          values (${conversation}, ${user}, ${role}, ${content}) returning id`,
    );
  const question = await message("user", "question");
  const answer = await message("assistant", "answer");
  for (const c of [chunk1, chunk2]) {
    await tx.execute(sql`insert into message_citations (message_id, chunk_id, user_id)
                         values (${answer}, ${c}, ${user})`);
  }
  return { user, document, version, chunk1, chunk2, conversation, question, answer };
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
// expected constraint (or SQLSTATE when no constraint applies).
async function refused(tx: Tx, name: string, query: SQL, expected: string) {
  let error: { code?: string; constraint?: string } | undefined;
  try {
    await tx.transaction(async (sp) => {
      await sp.execute(query);
    });
  } catch (e) {
    error = ((e as { cause?: unknown }).cause ?? e) as typeof error;
  }
  const got = error?.constraint ?? error?.code ?? "accepted";
  check(`refused: ${name} (${got})`, got === expected);
}

const citationsOf = (messageId: string) =>
  sql`select count(*)::int as n from message_citations where message_id = ${messageId}`;

try {
  await scenario(async (tx, a) => {
    await tx.execute(sql`delete from chunks where id = ${a.chunk1}`);
    check(
      "deleting a chunk removes its citation rows",
      (await count(tx, sql`select count(*)::int as n from message_citations
                           where chunk_id = ${a.chunk1}`)) === 0,
    );
    check("  …and leaves the other chunk's citation", (await count(tx, citationsOf(a.answer))) === 1);
    check(
      "  …and the message stays",
      (await count(tx, sql`select count(*)::int as n from messages where id = ${a.answer}`)) === 1,
    );
  });

  await scenario(async (tx, a, b) => {
    await tx.execute(sql`delete from conversations where id = ${a.conversation}`);
    check(
      "deleting a conversation removes its messages",
      (await count(tx, sql`select count(*)::int as n from messages
                           where conversation_id = ${a.conversation}`)) === 0,
    );
    check("  …and their citations", (await count(tx, citationsOf(a.answer))) === 0);
    check("  …and leaves user B's citations", (await count(tx, citationsOf(b.answer))) === 2);
  });

  await scenario(async (tx, a) => {
    await tx.execute(sql`delete from documents where id = ${a.document}`);
    check("deleting a document removes its citations", (await count(tx, citationsOf(a.answer))) === 0);
    check(
      "  …and leaves the answer for Step 10 to rewrite",
      (await count(tx, sql`select count(*)::int as n from messages where id = ${a.answer}`)) === 1,
    );
  });

  await scenario(async (tx, a) => {
    await tx.execute(sql`delete from users where id = ${a.user}`);
    check(
      "deleting a user removes their conversations",
      (await count(tx, sql`select count(*)::int as n from conversations
                           where user_id = ${a.user}`)) === 0,
    );
  });

  await scenario(async (tx, a, b) => {
    await refused(
      tx,
      "citing a chunk that doesn't exist",
      sql`insert into message_citations (message_id, chunk_id, user_id)
          values (${a.question}, ${randomUUID()}, ${a.user})`,
      "message_citations_chunk_fk",
    );
    await refused(
      tx,
      "user A's message citing user B's chunk",
      sql`insert into message_citations (message_id, chunk_id, user_id)
          values (${a.question}, ${b.chunk1}, ${a.user})`,
      "message_citations_chunk_fk",
    );
    await refused(
      tx,
      "a citation claiming user B for user A's message",
      sql`insert into message_citations (message_id, chunk_id, user_id)
          values (${a.question}, ${b.chunk1}, ${b.user})`,
      "message_citations_message_fk",
    );
    await refused(
      tx,
      "citing the same chunk twice",
      sql`insert into message_citations (message_id, chunk_id, user_id)
          values (${a.answer}, ${a.chunk1}, ${a.user})`,
      "message_citations_pk",
    );
    await refused(
      tx,
      "a message in user A's conversation with user B's user_id",
      sql`insert into messages (conversation_id, user_id, role, content)
          values (${a.conversation}, ${b.user}, 'user', 'x')`,
      "messages_conversation_fk",
    );
    await refused(
      tx,
      "a message with an unknown role",
      sql`insert into messages (conversation_id, user_id, role, content)
          values (${a.conversation}, ${a.user}, 'system', 'x')`,
      "22P02",
    );
  });

  const { rows } = await db.execute(
    sql`select count(*)::int as n from users where email like '%@test-chat.local'`,
  );
  check("test data rolled back", rows[0]!.n === 0);
} finally {
  await pool.end();
}

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;
