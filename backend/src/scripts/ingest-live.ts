// Processes a real PDF end to end with the real models (Claude for parsing
// and the summary, gemini-embedding-2 for embeddings), through the upload
// route and the pg-boss worker: `npm run ingest:live -- [file.pdf] [--keep] [--verbose]`.
//
// Without a path it uses the 3-page sample report with a table. It makes a
// temporary user, uploads the file, waits for the version, and prints what
// was stored. Exits 0 only if the version is ready with chunks whose
// embeddings all have EMBEDDING_DIM dimensions, and (for a PDF) was parsed by
// the model. With --keep the rows and file are left for inspection; otherwise
// they are deleted. --verbose prints each chunk's text. This calls paid APIs.
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { asc, eq } from "drizzle-orm";
import { createApp } from "../app.js";
import { signSession } from "../auth/session.js";
import { db, pool } from "../db/client.js";
import { chunks, documentVersions, users } from "../db/schema.js";
import { absoluteUploadPath } from "../documents/storage.js";
import { EMBEDDING_DIM } from "../embeddings/config.js";
import { env } from "../env.js";
import { PROCESS_VERSION_QUEUE, startQueue, stopQueue } from "../jobs/queue.js";
import { startWorkers } from "../jobs/worker.js";
import { sampleReportPdf } from "./fixtures/upload-fixtures.js";

const args = process.argv.slice(2);
const keep = args.includes("--keep");
// Print each chunk's text (otherwise one line per chunk).
const verbose = args.includes("--verbose");
const filePath = args.find((a) => !a.startsWith("--"));
const file = filePath ? await readFile(filePath) : sampleReportPdf();
const name = filePath ? path.basename(filePath) : "Northwind sample report.pdf";

console.log(`File: ${name} (${file.length} bytes)`);
console.log(`ANTHROPIC_API_KEY set: ${Boolean(env.ANTHROPIC_API_KEY)}; GEMINI_API_KEY set: ${Boolean(env.GEMINI_API_KEY)}`);

const tag = randomUUID().slice(0, 8);
const [user] = await db
  .insert(users)
  .values({ email: `ingest-live-${tag}@ingest-live.local`, googleSub: `ingest-live-${tag}` })
  .returning({ id: users.id });
const userId = user!.id;

let ok = false;
await startQueue();
await startWorkers();
const server = createApp().listen(0);
await new Promise((resolve) => server.once("listening", resolve));
const base = `http://localhost:${(server.address() as AddressInfo).port}`;

try {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(file)]), name);
  const res = await fetch(`${base}/documents`, {
    method: "POST",
    headers: { cookie: `session=${signSession(userId)}` },
    body: form,
  });
  const body = (await res.json()) as { documentId: string; versionId: string };
  console.log(`Upload → ${res.status} ${JSON.stringify(body)}`);
  if (res.status !== 202) throw new Error("upload failed");

  const started = Date.now();
  let v = (await db.select().from(documentVersions).where(eq(documentVersions.id, body.versionId)))[0];
  while (v?.status === "processing" && Date.now() - started < 15 * 60 * 1000) {
    await new Promise((r) => setTimeout(r, 2000));
    v = (await db.select().from(documentVersions).where(eq(documentVersions.id, body.versionId)))[0];
  }
  console.log(`\nAfter ${((Date.now() - started) / 1000).toFixed(1)} s:`);
  console.log(`  status:          ${v?.status}${v?.error ? ` (${v.error})` : ""}`);
  console.log(`  is_active:       ${v?.isActive}`);
  console.log(`  mime_type:       ${v?.mimeType}`);
  console.log(`  parse_method:    ${v?.parseMethod}`);
  console.log(`  parse_model:     ${v?.parseModel}`);
  console.log(`  page_count:      ${v?.pageCount}`);
  console.log(`  embedding_model: ${v?.embeddingModel}`);
  console.log(`  warnings:${(v?.warnings ?? []).length ? "" : "        none"}`);
  for (const w of v?.warnings ?? []) console.log(`    - ${w}`);
  console.log(`  summary:         ${v?.summary}`);

  const rows = await db.select().from(chunks).where(eq(chunks.versionId, body.versionId)).orderBy(asc(chunks.chunkIndex));
  const { rows: dimRows } = await pool.query<{ d: number; n: number }>(
    "SELECT vector_dims(embedding) AS d, count(*)::int AS n FROM chunks WHERE version_id = $1 GROUP BY 1",
    [body.versionId],
  );
  console.log(`  chunks:          ${rows.length} (${rows.filter((c) => c.kind === "table").length} table)`);
  console.log(`  embedding dims:  ${JSON.stringify(dimRows)}`);
  for (const c of rows) {
    if (verbose) {
      console.log(`\n  --- chunk ${c.chunkIndex} [${c.kind}] pages ${c.pageStart}–${c.pageEnd}, section ${JSON.stringify(c.sectionTitle)}`);
      console.log(c.content.split("\n").map((l) => `  | ${l}`).join("\n").slice(0, 1200));
    } else {
      const pages = c.pageStart === c.pageEnd ? `p${c.pageStart}` : `p${c.pageStart}–${c.pageEnd}`;
      const start = c.content.replace(/\s+/g, " ").slice(0, 80);
      console.log(`  ${String(c.chunkIndex).padStart(4)} ${c.kind.padEnd(5)} ${pages.padEnd(9)} ${JSON.stringify(c.sectionTitle ?? "").slice(0, 30).padEnd(30)} ${start}`);
    }
  }

  const dimsOk = dimRows.length === 1 && dimRows[0]!.d === EMBEDDING_DIM && dimRows[0]!.n === rows.length;
  const parsedByModel = v?.mimeType !== "application/pdf" || v?.parseMethod === "llm";
  ok = v?.status === "ready" && rows.length > 0 && dimsOk && parsedByModel;
  if (v?.status === "ready" && !parsedByModel) {
    console.log("\nThe PDF was read from its text layer, not by the model: see the warnings above.");
  }
  console.log(`\n${ok ? "OK" : "NOT OK"}: ready=${v?.status === "ready"} chunks=${rows.length} dims=${dimsOk} parsedByModel=${parsedByModel}`);
} catch (err) {
  console.error(err);
} finally {
  server.close();
  await stopQueue();
  if (keep) {
    console.log(`\nKept: user ${userId} (delete the user row to remove everything).`);
  } else {
    const versionIds = (
      await db.select({ id: documentVersions.id }).from(documentVersions).where(eq(documentVersions.userId, userId))
    ).map((x) => x.id);
    if (versionIds.length) {
      await pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND data->>'versionId' = ANY($2)`, [PROCESS_VERSION_QUEUE, versionIds]);
    }
    await db.delete(users).where(eq(users.id, userId));
    await rm(absoluteUploadPath(userId), { recursive: true, force: true });
  }
  await pool.end();
}
process.exit(ok ? 0 : 1);
