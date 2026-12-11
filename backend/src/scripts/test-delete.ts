// Checks DELETE /documents/:id end to end over HTTP: `npm run test:delete`.
//
// Starts the real app on a free port, creates users A and B directly in the
// database with signed session cookies, uploads files, seeds chunks and a
// cited chat message, then deletes. Checks that no rows and no files remain
// for the deleted document, that cited answers become "Source deleted", and
// that B's data is untouched. Cleans up its users, jobs and files. Exits 1 if
// any check fails.
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { access, rm } from "node:fs/promises";
import { eq, inArray, sql } from "drizzle-orm";
import { createApp } from "../app.js";
import { signSession } from "../auth/session.js";
import { db, pool } from "../db/client.js";
import { chunks, conversations, documents, documentVersions, messageCitations, messages, users } from "../db/schema.js";
import { SOURCE_DELETED } from "../documents/routes.js";
import { absoluteUploadPath, documentDir } from "../documents/storage.js";
import { EMBEDDING_DIM } from "../embeddings/config.js";
import { processVersion } from "../ingest/process-version.js";
import { PROCESS_VERSION_QUEUE, startQueue, stopQueue } from "../jobs/queue.js";

let failed = 0;
function check(name: string, cond: boolean, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
  if (!cond) failed++;
}

const tag = randomUUID().slice(0, 8);
const userIds: string[] = [];

async function createUser(name: string) {
  const [user] = await db
    .insert(users)
    .values({ email: `${name}-${tag}@test-delete.local`, googleSub: `delete-${name}-${tag}` })
    .returning({ id: users.id });
  userIds.push(user!.id);
  return { id: user!.id, cookie: `session=${signSession(user!.id)}` };
}

await startQueue();
const server = createApp().listen(0);
await new Promise((resolve) => server.once("listening", resolve));
const base = `http://localhost:${(server.address() as AddressInfo).port}`;

type Accepted = { documentId: string; versionId: string; versionNumber: number };

async function upload(path: string, cookie: string, text: string): Promise<Accepted> {
  const form = new FormData();
  form.append("file", new Blob([text], { type: "text/plain" }), "notes.txt");
  const res = await fetch(`${base}${path}`, { method: "POST", body: form, headers: { cookie } });
  if (res.status !== 202) throw new Error(`upload ${path} → ${res.status}`);
  return (await res.json()) as Accepted;
}

const del = (id: string, cookie?: string) =>
  fetch(`${base}/documents/${id}`, { method: "DELETE", headers: cookie ? { cookie } : {} }).then((r) => r.status);

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

const vector = Array.from({ length: EMBEDDING_DIM }, (_, i) => (i === 0 ? 1 : 0));

async function seedChunk(userId: string, versionId: string) {
  const [c] = await db
    .insert(chunks)
    .values({ userId, versionId, chunkIndex: 0, content: "seeded chunk", pageStart: 1, pageEnd: 1, embedding: vector })
    .returning({ id: chunks.id });
  return c!.id;
}

async function countFor(documentId: string) {
  const { rows } = await pool.query<{ docs: number; versions: number; chunks: number; citations: number }>(
    `SELECT
       (SELECT count(*)::int FROM documents WHERE id = $1) AS docs,
       (SELECT count(*)::int FROM document_versions WHERE document_id = $1) AS versions,
       (SELECT count(*)::int FROM chunks c JOIN document_versions v ON v.id = c.version_id WHERE v.document_id = $1) AS chunks,
       (SELECT count(*)::int FROM message_citations mc WHERE mc.chunk_id = ANY($2)) AS citations`,
    [documentId, seededChunkIds],
  );
  return rows[0]!;
}
const seededChunkIds: string[] = [];

try {
  const a = await createUser("a");
  const b = await createUser("b");

  // A: one document with two versions; B: one document.
  const aDoc = await upload("/documents", a.cookie, `A's notes ${tag}`);
  const aV2 = await upload(`/documents/${aDoc.documentId}/versions`, a.cookie, `A's notes v2 ${tag}`);
  const bDoc = await upload("/documents", b.cookie, `B's notes ${tag}`);
  const aDir = documentDir(a.id, aDoc.documentId);
  const bDir = documentDir(b.id, bDoc.documentId);
  check("A's folder holds files before the delete", await exists(aDir));

  // Chunks for A v1 and B v1, a conversation per user, cited answers.
  const aChunk = await seedChunk(a.id, aDoc.versionId);
  const bChunk = await seedChunk(b.id, bDoc.versionId);
  seededChunkIds.push(aChunk, bChunk);
  const [aConv] = await db.insert(conversations).values({ userId: a.id, title: "a" }).returning({ id: conversations.id });
  const [bConv] = await db.insert(conversations).values({ userId: b.id, title: "b" }).returning({ id: conversations.id });
  const [cited, uncited] = await db
    .insert(messages)
    .values([
      { conversationId: aConv!.id, userId: a.id, role: "assistant", content: "Answer from A's doc [1]" },
      { conversationId: aConv!.id, userId: a.id, role: "assistant", content: "Answer with no sources" },
    ])
    .returning({ id: messages.id });
  const [bCited] = await db
    .insert(messages)
    .values({ conversationId: bConv!.id, userId: b.id, role: "assistant", content: "Answer from B's doc [1]" })
    .returning({ id: messages.id });
  await db.insert(messageCitations).values([
    { messageId: cited!.id, chunkId: aChunk, userId: a.id },
    { messageId: bCited!.id, chunkId: bChunk, userId: b.id },
  ]);

  // Refusals.
  check("no cookie → 401", (await del(aDoc.documentId)) === 401);
  check("malformed id → 404", (await del("not-a-uuid", a.cookie)) === 404);
  check("unknown id → 404", (await del(randomUUID(), a.cookie)) === 404);
  check("B's document as A → 404", (await del(bDoc.documentId, a.cookie)) === 404);
  check("B's document survives A's attempt", (await countFor(bDoc.documentId)).docs === 1);

  // The delete (uppercase id: ids are case-insensitive).
  check("DELETE A's document → 204", (await del(aDoc.documentId.toUpperCase(), a.cookie)) === 204);
  const after = await countFor(aDoc.documentId);
  check("no documents row remains", after.docs === 0);
  check("no document_versions rows remain", after.versions === 0);
  check("no chunks remain", after.chunks === 0);
  const [aCitations] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(messageCitations)
    .where(eq(messageCitations.chunkId, aChunk));
  check("no citation rows remain", aCitations!.n === 0);
  check("A's folder is gone", !(await exists(aDir)));
  for (const v of [aDoc, aV2]) {
    const [row] = await db.select({ filePath: documentVersions.filePath }).from(documentVersions).where(eq(documentVersions.id, v.versionId));
    check(`v${v.versionNumber}'s row is gone`, !row);
  }

  const msgs = await db
    .select({ id: messages.id, content: messages.content })
    .from(messages)
    .where(inArray(messages.id, [cited!.id, uncited!.id, bCited!.id]));
  const content = (id: string) => msgs.find((m) => m.id === id)?.content;
  check("the cited answer now says Source deleted", content(cited!.id) === SOURCE_DELETED, content(cited!.id));
  check("the uncited answer is unchanged", content(uncited!.id) === "Answer with no sources");
  check("B's cited answer is unchanged", content(bCited!.id) === "Answer from B's doc [1]");

  const bAfter = await countFor(bDoc.documentId);
  check("B's document, version, chunk and citation remain", bAfter.docs === 1 && bAfter.versions === 1 && bAfter.chunks === 1 && bAfter.citations === 1, JSON.stringify(bAfter));
  check("B's folder remains", await exists(bDir));

  check("a second DELETE → 404", (await del(aDoc.documentId, a.cookie)) === 404);

  // A job queued for a deleted version is skipped by the worker.
  const out = await processVersion(aV2.versionId, {
    pdfLlmParser: null,
    embedder: async () => {
      throw new Error("must not run");
    },
    summarizer: null,
    embeddingModel: "fake",
  });
  check("the worker skips a deleted version", out.status === "skipped" && out.reason === "version not found", JSON.stringify(out));

  // Nothing left anywhere for A's document id.
  const [anyDoc] = await db.select({ id: documents.id }).from(documents).where(eq(documents.id, aDoc.documentId));
  check("the document id is unknown afterwards", !anyDoc);
} catch (err) {
  console.error(err);
  failed++;
} finally {
  server.close();
  if (userIds.length) {
    await pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND data->>'userId' = ANY($2)`, [PROCESS_VERSION_QUEUE, userIds]);
    await db.delete(users).where(inArray(users.id, userIds));
    for (const id of userIds) await rm(absoluteUploadPath(id), { recursive: true, force: true });
  }
  await stopQueue();
  await pool.end();
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
