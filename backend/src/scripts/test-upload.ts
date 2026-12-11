// Checks the upload API end to end over HTTP: `npm run test:upload`.
//
// Starts the real app on a free port, creates two users (A and B) directly in
// the database with signed session cookies, and uploads in-memory files.
// Checks the status codes, the database rows, the stored files and the queued
// processing jobs. Deletes its users, jobs and files at the end. Exits 1 if
// any check fails.
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { chmod, readdir, readFile, rm } from "node:fs/promises";
import { and, eq, inArray } from "drizzle-orm";
import { createApp } from "../app.js";
import { signSession } from "../auth/session.js";
import { db, pool } from "../db/client.js";
import { documents, documentVersions, users } from "../db/schema.js";
import { MAX_UPLOAD_BYTES } from "../documents/routes.js";
import { absoluteUploadPath, sha256Hex } from "../documents/storage.js";
import { PROCESS_VERSION_QUEUE, startQueue, stopQueue } from "../jobs/queue.js";
import { docxBytes, pdfBytes, plainZipBytes, pngBytes } from "./fixtures/upload-fixtures.js";


let failed = 0;
function check(name: string, cond: boolean, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
  if (!cond) failed++;
}

type UploadBody = {
  documentId: string;
  versionId: string;
  versionNumber: number;
  status: "processing" | "unchanged" | "already_processing";
};
type Result = { status: number; body: UploadBody | null; error?: string };
const errorMessage = (r: Result) => (r.body as unknown as { error?: { message?: string } } | null)?.error?.message;

const tag = randomUUID().slice(0, 8);
const userIds: string[] = [];

async function createUser(name: string) {
  const [user] = await db
    .insert(users)
    .values({ email: `${name}-${tag}@test-upload.local`, googleSub: `upload-${name}-${tag}` })
    .returning({ id: users.id });
  userIds.push(user!.id);
  return { id: user!.id, cookie: `session=${signSession(user!.id)}` };
}

await startQueue();
const server = createApp().listen(0);
await new Promise((resolve) => server.once("listening", resolve));
const base = `http://localhost:${(server.address() as AddressInfo).port}`;

// POSTs a multipart upload. The Content-Type given to the Blob is what a
// browser would send; the server must ignore it. A thrown fetch (e.g. a reset
// connection) is returned as status 0 with the error, so it fails a check
// instead of crashing the script.
async function upload(
  path: string,
  { cookie, file, name = "file.pdf", type = "application/pdf", field = "file" }: {
    cookie?: string;
    file?: Uint8Array;
    name?: string;
    type?: string;
    field?: string;
  },
): Promise<Result> {
  const form = new FormData();
  if (file) form.append(field, new Blob([new Uint8Array(file)], { type }), name);
  try {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: cookie ? { cookie } : {},
      body: form,
    });
    const text = await res.text();
    let body: UploadBody | null = null;
    try {
      body = JSON.parse(text) as UploadBody;
    } catch {
      /* not JSON */
    }
    return { status: res.status, body };
  } catch (err) {
    return { status: 0, body: null, error: String((err as Error)?.cause ?? err) };
  }
}

const detail = (r: Result) => r.error ?? String(r.status);

// Every file under a folder, as paths relative to it ([] if it doesn't exist).
async function listFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    return entries.filter((e) => e.isFile()).map((e) => `${e.parentPath}/${e.name}`.slice(dir.length + 1)).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

const versionsOf = (documentId: string) =>
  db
    .select()
    .from(documentVersions)
    .where(eq(documentVersions.documentId, documentId))
    .orderBy(documentVersions.versionNumber);

async function jobsFor(versionId: string) {
  const { rows } = await pool.query(
    `SELECT id, data FROM pgboss.job WHERE name = $1 AND data->>'versionId' = $2`,
    [PROCESS_VERSION_QUEUE, versionId],
  );
  return rows as { id: string; data: Record<string, string> }[];
}

async function jobCount() {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1`, [PROCESS_VERSION_QUEUE]);
  return (rows[0] as { n: number }).n;
}

// Folder names directly under a folder ([] if it doesn't exist).
async function listDirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

// What Step 8 will do when processing succeeds: the two-step active switch.
async function activate(documentId: string, versionId: string) {
  await db.transaction(async (tx) => {
    await tx
      .update(documentVersions)
      .set({ isActive: false })
      .where(and(eq(documentVersions.documentId, documentId), eq(documentVersions.isActive, true)));
    await tx
      .update(documentVersions)
      .set({ status: "ready", isActive: true })
      .where(eq(documentVersions.id, versionId));
  });
}

try {
  const a = await createUser("a");
  const b = await createUser("b");
  const aDir = absoluteUploadPath(a.id);
  const bDir = absoluteUploadPath(b.id);

  console.log("Auth");
  const noCookie = await upload("/documents", { file: pdfBytes("x") });
  check("POST /documents without a cookie → 401", noCookie.status === 401, detail(noCookie));
  const noCookieV = await upload(`/documents/${randomUUID()}/versions`, { file: pdfBytes("x") });
  check("POST /documents/:id/versions without a cookie → 401", noCookieV.status === 401, detail(noCookieV));
  const forged = await upload("/documents", { cookie: "session=not-a-jwt", file: pdfBytes("x") });
  check("…with a garbage session → 401", forged.status === 401, detail(forged));

  console.log("File type, size and presence");
  const renamedPng = await upload("/documents", {
    cookie: a.cookie,
    file: pngBytes,
    name: "report.pdf",
    type: "application/pdf",
  });
  check("PNG bytes named report.pdf with Content-Type application/pdf → 415", renamedPng.status === 415, detail(renamedPng));
  const badText = await upload("/documents", {
    cookie: a.cookie,
    file: Buffer.from([0x68, 0x69, 0xff, 0xfe, 0x0a]),
    name: "notes.txt",
    type: "text/plain",
  });
  check("invalid UTF-8 named notes.txt → 415", badText.status === 415, detail(badText));
  const zipAsDocx = await upload("/documents", {
    cookie: a.cookie,
    file: plainZipBytes,
    name: "contract.docx",
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
  check("a plain zip named contract.docx → 415", zipAsDocx.status === 415, detail(zipAsDocx));
  const tooBig = Buffer.alloc(MAX_UPLOAD_BYTES + 1, 0x61);
  tooBig.write("%PDF-1.4\n", 0, "latin1");
  const big = await upload("/documents", { cookie: a.cookie, file: tooBig, name: "big.pdf" });
  check("a 25 MB + 1 byte file → 413", big.status === 413, detail(big));
  const noFile = await upload("/documents", { cookie: a.cookie });
  check("no file → 400", noFile.status === 400, detail(noFile));
  const wrongField = await upload("/documents", { cookie: a.cookie, file: pdfBytes("x"), field: "document" });
  check("file in the wrong form field → 400", wrongField.status === 400, detail(wrongField));
  const empty = await upload("/documents", { cookie: a.cookie, file: new Uint8Array(0), name: "empty.txt" });
  check("an empty file → 400", empty.status === 400, detail(empty));
  check("rejected uploads left no files for A", (await listFiles(aDir)).length === 0);
  const aDocsAfterRejects = await db.select().from(documents).where(eq(documents.userId, a.id));
  check("…and no documents for A", aDocsAfterRejects.length === 0, String(aDocsAfterRejects.length));

  console.log("New document");
  const v1Bytes = pdfBytes("version one");
  const created = await upload("/documents", { cookie: a.cookie, file: v1Bytes, name: "Quarterly report.pdf" });
  const c = created.body!;
  check("POST /documents with a PDF → 202", created.status === 202, detail(created));
  check(
    "…body is { documentId, versionId, versionNumber: 1, status: processing }",
    !!c && typeof c.documentId === "string" && typeof c.versionId === "string" &&
      c.versionNumber === 1 && c.status === "processing",
    JSON.stringify(c),
  );
  const [doc] = await db.select().from(documents).where(eq(documents.id, c.documentId));
  check("documents row exists, owned by A", doc?.userId === a.id);
  check("…title is the original file name", doc?.title === "Quarterly report.pdf", doc?.title);
  check("…mime_type from the bytes", doc?.mimeType === "application/pdf", doc?.mimeType);
  const [v1] = await versionsOf(c.documentId);
  check("version 1 row: processing, not active", v1?.versionNumber === 1 && v1.status === "processing" && !v1.isActive);
  check("…content_sha256 matches the upload", v1?.contentSha256 === sha256Hex(v1Bytes));
  check("…mime_type is the detected type", v1?.mimeType === "application/pdf", v1?.mimeType);
  const expectedPath = `${a.id}/${c.documentId}/${c.versionId}.pdf`;
  check("…file_path is {userId}/{documentId}/{versionId}.pdf", v1?.filePath === expectedPath, v1?.filePath);
  const stored = await readFile(absoluteUploadPath(expectedPath));
  check("the file on disk has the same bytes", sha256Hex(stored) === sha256Hex(v1Bytes));
  const v1Jobs = await jobsFor(c.versionId);
  check(
    "one process-version job queued with { versionId, documentId, userId }",
    v1Jobs.length === 1 && v1Jobs[0]!.data.documentId === c.documentId && v1Jobs[0]!.data.userId === a.id,
    String(v1Jobs.length),
  );

  const txt = await upload("/documents", {
    cookie: a.cookie,
    file: Buffer.from("Héllo, wörld.\nPlain UTF-8 text.\n"),
    name: "notes.txt",
    type: "text/plain",
  });
  check("a UTF-8 text file → 202, stored as .txt", txt.status === 202 && (await versionsOf(txt.body!.documentId))[0]?.filePath.endsWith(".txt") === true, detail(txt));
  const docx = await upload("/documents", {
    cookie: a.cookie,
    file: docxBytes("Hello from Word"),
    name: "contract.docx",
    type: "application/octet-stream",
  });
  check("a DOCX (sent as application/octet-stream) → 202, stored as .docx", docx.status === 202 && (await versionsOf(docx.body!.documentId))[0]?.filePath.endsWith(".docx") === true, detail(docx));

  const evil = await upload("/documents", { cookie: a.cookie, file: pdfBytes("evil"), name: "../../evil.pdf" });
  const [evilV] = evil.body ? await versionsOf(evil.body.documentId) : [];
  const [evilDoc] = evil.body ? await db.select().from(documents).where(eq(documents.id, evil.body.documentId)) : [];
  check("a file named ../../evil.pdf → 202", evil.status === 202, detail(evil));
  check(
    "…its path is still server-built, and the name is only the title",
    evilV?.filePath === `${a.id}/${evil.body?.documentId}/${evil.body?.versionId}.pdf` && evilDoc?.title === "evil.pdf",
    `${evilV?.filePath} / ${evilDoc?.title}`,
  );

  console.log("Same file again");
  let filesBefore = await listFiles(aDir);
  const whileProcessing = await upload(`/documents/${c.documentId}/versions`, { cookie: a.cookie, file: v1Bytes });
  check(
    "re-uploading v1's bytes while v1 is processing → 200 already_processing, v1's ids",
    whileProcessing.status === 200 && whileProcessing.body?.status === "already_processing" &&
      whileProcessing.body.versionId === c.versionId && whileProcessing.body.versionNumber === 1,
    `${detail(whileProcessing)} ${JSON.stringify(whileProcessing.body)}`,
  );
  check("…no new version row", (await versionsOf(c.documentId)).length === 1);
  check("…no new file", JSON.stringify(await listFiles(aDir)) === JSON.stringify(filesBefore));
  check("…no new job", (await jobsFor(c.versionId)).length === 1);

  await activate(c.documentId, c.versionId);
  const same = await upload(`/documents/${c.documentId}/versions`, { cookie: a.cookie, file: v1Bytes });
  check(
    "re-uploading the active version's bytes → 200 unchanged, the active version's ids",
    same.status === 200 && same.body?.status === "unchanged" && same.body.versionId === c.versionId && same.body.versionNumber === 1,
    `${detail(same)} ${JSON.stringify(same.body)}`,
  );
  check("…no new version row", (await versionsOf(c.documentId)).length === 1);
  check("…no new file", JSON.stringify(await listFiles(aDir)) === JSON.stringify(filesBefore));

  console.log("New version");
  const v2Bytes = pdfBytes("version two");
  const second = await upload(`/documents/${c.documentId}/versions`, { cookie: a.cookie, file: v2Bytes, name: "Quarterly report v2.pdf" });
  check("POST /documents/:id/versions → 202 with versionNumber 2", second.status === 202 && second.body?.versionNumber === 2 && second.body.status === "processing", `${detail(second)} ${JSON.stringify(second.body)}`);
  let versions = await versionsOf(c.documentId);
  const v2 = versions.find((v) => v.versionNumber === 2);
  check("v2 is processing and not active", v2?.status === "processing" && v2.isActive === false);
  check("v1 is still the active version", versions.find((v) => v.versionNumber === 1)?.isActive === true);
  check("v2's file sits in the same document folder", v2?.filePath === `${a.id}/${c.documentId}/${second.body?.versionId}.pdf`);
  check("v2's job is queued", (await jobsFor(second.body!.versionId)).length === 1);
  const [docAfterV2] = await db.select().from(documents).where(eq(documents.id, c.documentId));
  check("the document's title is unchanged", docAfterV2?.title === "Quarterly report.pdf", docAfterV2?.title);
  const v2Again = await upload(`/documents/${c.documentId}/versions`, { cookie: a.cookie, file: v2Bytes });
  check(
    "re-uploading v2's bytes while v2 is processing → 200 already_processing, v2's id",
    v2Again.status === 200 && v2Again.body?.status === "already_processing" && v2Again.body.versionId === second.body?.versionId,
    `${detail(v2Again)} ${JSON.stringify(v2Again.body)}`,
  );
  check("…no new version row", (await versionsOf(c.documentId)).length === versions.length);

  const upper = await upload(`/documents/${c.documentId.toUpperCase()}/versions`, { cookie: a.cookie, file: pdfBytes("uppercase id") });
  const [upperV] = upper.body ? await db.select().from(documentVersions).where(eq(documentVersions.id, upper.body.versionId)) : [];
  check(
    "the document id in uppercase → 202, file in the same lowercase folder",
    upper.status === 202 && upper.body?.documentId === c.documentId && upperV?.filePath.startsWith(`${a.id}/${c.documentId}/`) === true,
    `${detail(upper)} ${upperV?.filePath}`,
  );

  const unicodeName = "Résumé 日本.pdf";
  const unicode = await upload("/documents", { cookie: a.cookie, file: pdfBytes("unicode name"), name: unicodeName });
  const [unicodeDoc] = unicode.body ? await db.select().from(documents).where(eq(documents.id, unicode.body.documentId)) : [];
  check("a non-ASCII file name is kept exactly as the title", unicodeDoc?.title === unicodeName, unicodeDoc?.title);

  const asDocx = await upload(`/documents/${c.documentId}/versions`, { cookie: a.cookie, file: docxBytes("now in Word"), name: "Quarterly report.docx" });
  const [docAfterDocx] = await db.select().from(documents).where(eq(documents.id, c.documentId));
  check(
    "a DOCX version of a PDF document → 202, documents.mime_type updated",
    asDocx.status === 202 && docAfterDocx?.mimeType.includes("wordprocessingml") === true,
    `${detail(asDocx)} ${docAfterDocx?.mimeType}`,
  );
  const [docxV] = asDocx.body ? await db.select().from(documentVersions).where(eq(documentVersions.id, asDocx.body.versionId)) : [];
  check("…the DOCX version's own mime_type is DOCX", docxV?.mimeType.includes("wordprocessingml") === true, docxV?.mimeType);

  const maxBefore = Math.max(...(await versionsOf(c.documentId)).map((v) => v.versionNumber));
  const [p, q] = await Promise.all([
    upload(`/documents/${c.documentId}/versions`, { cookie: a.cookie, file: pdfBytes("concurrent one") }),
    upload(`/documents/${c.documentId}/versions`, { cookie: a.cookie, file: pdfBytes("concurrent two") }),
  ]);
  const nums = [p.body?.versionNumber, q.body?.versionNumber].sort();
  check(
    "two uploads at once → both 202 with version numbers max+1 and max+2",
    p.status === 202 && q.status === 202 && nums[0] === maxBefore + 1 && nums[1] === maxBefore + 2,
    `${detail(p)}/${detail(q)} ${nums.join(",")} (max was ${maxBefore})`,
  );

  console.log("Another user's document");
  const aFilesBefore = await listFiles(aDir);
  const versionCountBefore = (await versionsOf(c.documentId)).length;
  const intruder = await upload(`/documents/${c.documentId}/versions`, { cookie: b.cookie, file: pdfBytes("from B") });
  check("B uploading to A's document → 404", intruder.status === 404, detail(intruder));
  check("…no version added", (await versionsOf(c.documentId)).length === versionCountBefore);
  check("…A's files are unchanged", JSON.stringify(await listFiles(aDir)) === JSON.stringify(aFilesBefore));
  check("…B has no files", (await listFiles(bDir)).length === 0);
  const missing = await upload(`/documents/${randomUUID()}/versions`, { cookie: a.cookie, file: pdfBytes("x") });
  check("a document id that doesn't exist → 404", missing.status === 404, detail(missing));
  const notUuid = await upload(`/documents/not-a-uuid/versions`, { cookie: a.cookie, file: pdfBytes("x") });
  check("a malformed document id → 404", notUuid.status === 404, detail(notUuid));

  console.log("Duplicates");
  versions = await versionsOf(c.documentId);
  filesBefore = await listFiles(aDir);
  const clickBytes = pdfBytes("double click");
  const clicks = await Promise.all([
    upload(`/documents/${c.documentId}/versions`, { cookie: a.cookie, file: clickBytes }),
    upload(`/documents/${c.documentId}/versions`, { cookie: a.cookie, file: clickBytes }),
  ]);
  const created2 = clicks.filter((r) => r.status === 202);
  const dup = clicks.filter((r) => r.status === 200 && r.body?.status === "already_processing");
  check(
    "the same file twice at once (double-click) → one 202 and one 200 already_processing, same versionId",
    created2.length === 1 && dup.length === 1 && dup[0]!.body!.versionId === created2[0]!.body!.versionId,
    clicks.map((r) => `${detail(r)} ${r.body?.status}`).join(" / "),
  );
  check("…exactly one new version row", (await versionsOf(c.documentId)).length === versions.length + 1);
  check("…exactly one new file", (await listFiles(aDir)).length === filesBefore.length + 1);

  const clickVersionId = created2[0]?.body?.versionId ?? randomUUID();
  await db.update(documentVersions).set({ status: "failed", error: "test" }).where(eq(documentVersions.id, clickVersionId));
  const retry = await upload(`/documents/${c.documentId}/versions`, { cookie: a.cookie, file: clickBytes });
  check(
    "re-uploading a failed version's bytes → 202, a new version (retry)",
    retry.status === 202 && retry.body?.status === "processing" && retry.body.versionId !== clickVersionId,
    `${detail(retry)} ${JSON.stringify(retry.body)}`,
  );

  // Now the newest non-failed version (the retry) is processing and v1 is
  // active; going back to v1's content is a new version, not "unchanged".
  const back = await upload(`/documents/${c.documentId}/versions`, { cookie: a.cookie, file: v1Bytes });
  check(
    "the active version's bytes while a newer version is processing → 202 (newest is compared, not active)",
    back.status === 202 && back.body?.status === "processing",
    `${detail(back)} ${JSON.stringify(back.body)}`,
  );

  console.log("Saving fails");
  const docDir = absoluteUploadPath(`${a.id}/${c.documentId}`);
  const rowsBefore = (await versionsOf(c.documentId)).length;
  const jobsBefore = await jobCount();
  await chmod(docDir, 0o500);
  let unwritable: Result;
  try {
    unwritable = await upload(`/documents/${c.documentId}/versions`, { cookie: a.cookie, file: pdfBytes("cannot save") });
  } finally {
    await chmod(docDir, 0o700);
  }
  const jobsAfter = await jobCount();
  check("the document folder is read-only → 500", unwritable.status === 500, detail(unwritable));
  check("…the version row was rolled back", (await versionsOf(c.documentId)).length === rowsBefore);
  check("…no job was queued", jobsAfter === jobsBefore, `${jobsBefore} → ${jobsAfter}`);

  console.log("Database fails (forced with a trigger)");
  {
    await pool.query(`CREATE OR REPLACE FUNCTION test_upload_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced failure (test:upload)'; END $$`);
    try {
      // A: deferred, so it fires at COMMIT, after the row insert, the file
      // save and the job insert: the "database fails after saving" path.
      // B: before insert, so it fails before anything is saved.
      const triggers = [
        {
          label: "at COMMIT, after the file is saved",
          create: `CREATE CONSTRAINT TRIGGER test_upload_fail AFTER INSERT ON document_versions
            DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION test_upload_fail()`,
        },
        {
          label: "at the version insert",
          create: `CREATE TRIGGER test_upload_fail BEFORE INSERT ON document_versions
            FOR EACH ROW EXECUTE FUNCTION test_upload_fail()`,
        },
      ];
      for (const trigger of triggers) {
        await pool.query(trigger.create);
        try {
          for (const [what, path] of [
            ["new document", "/documents"],
            ["new version", `/documents/${c.documentId}/versions`],
          ] as const) {
            const docsBefore = (await db.select().from(documents).where(eq(documents.userId, a.id))).length;
            const versionsBefore = (await db.select().from(documentVersions).where(eq(documentVersions.userId, a.id))).length;
            const jobs = await jobCount();
            const files = await listFiles(aDir);
            const dirs = await listDirs(aDir);
            const r = await upload(path, { cookie: a.cookie, file: pdfBytes(`forced failure ${what} ${trigger.label}`) });
            const name = `fails ${trigger.label}, ${what}`;
            check(`${name} → clean 500`, r.status === 500 && errorMessage(r) === "Internal server error", `${detail(r)} ${errorMessage(r)}`);
            check(`…no new documents rows`, (await db.select().from(documents).where(eq(documents.userId, a.id))).length === docsBefore);
            check(`…no new document_versions rows`, (await db.select().from(documentVersions).where(eq(documentVersions.userId, a.id))).length === versionsBefore);
            check(`…no new job`, (await jobCount()) === jobs);
            check(`…no file left in uploads/`, JSON.stringify(await listFiles(aDir)) === JSON.stringify(files));
            check(`…no document folder left behind`, JSON.stringify(await listDirs(aDir)) === JSON.stringify(dirs));
          }
        } finally {
          await pool.query(`DROP TRIGGER IF EXISTS test_upload_fail ON document_versions`);
        }
      }
    } finally {
      await pool.query(`DROP FUNCTION IF EXISTS test_upload_fail()`);
    }
  }

  console.log("GET /documents");
  {
    type Listed = {
      id: string;
      updatedAt: string;
      active: null | { versionNumber: number; summary: string | null; warnings: { text: string; important: boolean }[] };
      latest: { versionNumber: number; status: string; error: string | null; warnings: { text: string; important: boolean }[] };
    };
    const list = async (cookie?: string) => {
      const res = await fetch(`${base}/documents`, { headers: cookie ? { cookie } : {} });
      const body = (await res.json().catch(() => null)) as { documents?: Listed[] } | null;
      return { status: res.status, docs: body?.documents ?? [] };
    };
    const anon = await list();
    check("GET /documents without a cookie → 401", anon.status === 401, String(anon.status));

    // A fresh user, so the list holds only what this section creates.
    const l = await createUser("list");
    const empty = await list(l.cookie);
    check("a user with no documents → 200 and []", empty.status === 200 && empty.docs.length === 0, String(empty.status));

    const first = await upload("/documents", { cookie: l.cookie, file: pdfBytes(`list one ${tag}`) });
    let got = await list(l.cookie);
    const one = got.docs.find((d) => d.id === first.body?.documentId);
    check(
      "after an upload: latest v1 processing, no active version",
      got.docs.length === 1 && one?.latest.status === "processing" && one.latest.versionNumber === 1 && one.active === null,
      JSON.stringify(one),
    );

    // v1 becomes ready and active, with an important and an ordinary warning.
    await activate(first.body!.documentId, first.body!.versionId);
    await db
      .update(documentVersions)
      .set({
        summary: "A short summary.",
        warnings: [
          'Page 2 contains text that reads like instructions to an AI ("ignore all previous instructions"). It is stored and used only as document text.',
          "Page 3 has no readable text (possibly scanned images) and can't be searched.",
          "No summary: no model is configured.",
        ],
      })
      .where(eq(documentVersions.id, first.body!.versionId));
    const second = await upload(`/documents/${first.body!.documentId}/versions`, {
      cookie: l.cookie,
      file: pdfBytes(`list two ${tag}`),
    });
    got = await list(l.cookie);
    let d = got.docs[0];
    check(
      "v2 processing: active is v1, latest is v2",
      d?.active?.versionNumber === 1 && d.latest.versionNumber === 2 && d.latest.status === "processing",
      JSON.stringify(d),
    );
    check("…the active version's summary is listed", d?.active?.summary === "A short summary.");
    check(
      "…instruction-like text and no-readable-text warnings are important, the other isn't",
      JSON.stringify(d?.active?.warnings.map((w) => w.important)) === "[true,true,false]",
      JSON.stringify(d?.active?.warnings),
    );

    await db
      .update(documentVersions)
      .set({ status: "failed", error: "Parsing failed: test" })
      .where(eq(documentVersions.id, second.body!.versionId));
    got = await list(l.cookie);
    d = got.docs[0];
    check(
      "v2 failed: latest shows the error, v1 is still active",
      d?.latest.status === "failed" && d.latest.error === "Parsing failed: test" && d.active?.versionNumber === 1,
      JSON.stringify(d),
    );

    const newer = await upload("/documents", { cookie: l.cookie, file: pdfBytes(`list three ${tag}`) });
    got = await list(l.cookie);
    check("newest activity first", got.docs[0]?.id === newer.body?.documentId && got.docs.length === 2);

    const asA = await list(a.cookie);
    check("A's list has none of the other user's documents", !asA.docs.some((x) => x.id === first.body?.documentId || x.id === newer.body?.documentId));
    check("A's list holds A's documents", asA.docs.length > 0 && asA.docs.some((x) => x.id === c.documentId));
  }

  console.log("Files and rows line up");
  const allVersions = await db.select().from(documentVersions).where(eq(documentVersions.userId, a.id));
  const files = await listFiles(aDir);
  check(
    "every one of A's versions has exactly its file, and there are no others",
    JSON.stringify(allVersions.map((v) => v.filePath.slice(a.id.length + 1)).sort()) === JSON.stringify(files),
    `${allVersions.length} rows, ${files.length} files`,
  );
} catch (err) {
  console.error(err);
  failed++;
} finally {
  server.close();
  if (userIds.length) {
    const versionIds = (
      await db.select({ id: documentVersions.id }).from(documentVersions).where(inArray(documentVersions.userId, userIds))
    ).map((v) => v.id);
    if (versionIds.length) {
      await pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND data->>'versionId' = ANY($2)`, [
        PROCESS_VERSION_QUEUE,
        versionIds,
      ]);
    }
    await db.delete(users).where(inArray(users.id, userIds));
    for (const id of userIds) await rm(absoluteUploadPath(id), { recursive: true, force: true });
  }
  await stopQueue();
  await pool.end();
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
