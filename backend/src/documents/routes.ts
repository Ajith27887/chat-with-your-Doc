import { randomUUID } from "node:crypto";
import { Router, type Request, type RequestHandler } from "express";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import multer from "multer";
import type { PoolClient } from "pg";
import { requireAuth } from "../auth/require-auth.js";
import { db, pool } from "../db/client.js";
import { documents, documentVersions } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { enqueueOrphanSweep, enqueueProcessVersion } from "../jobs/queue.js";
import { detectKind, type FileKind } from "./file-kind.js";
import { removeDocumentFiles, removeUpload, saveUpload, sha256Hex, versionFilePath } from "./storage.js";
import { checkStorageBinding, StorageMismatchError } from "./storage-binding.js";
import { titleFromFileName } from "./title.js";
import { classifyWarnings } from "./warnings.js";

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
// What a cited assistant message becomes when its source is deleted.
export const SOURCE_DELETED = "Source deleted";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Files are held in memory (at most 25 MB) so the type can be checked and the
// hash computed before anything touches the disk.
const multerSingle = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
}).single("file");

// multer's errors carry no HTTP status; give them one.
const receiveFile: RequestHandler = (req, res, next) => {
  multerSingle(req, res, (err: unknown) => {
    if (!err) return next();
    // The rest of the request body is unread, so this connection can't carry
    // another request: tell the client not to reuse it (otherwise its next
    // request on the socket can fail with ECONNRESET).
    res.set("Connection", "close");
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return next(new HttpError(413, "File is too large (max 25 MB)"));
      }
      return next(new HttpError(400, `Bad upload: ${err.message}`));
    }
    next(err);
  });
};

type Upload = { kind: FileKind; buf: Buffer; sha: string; title: string };

async function readUpload(req: Request): Promise<Upload> {
  const file = req.file;
  if (!file || file.size === 0) throw new HttpError(400, 'No file uploaded (send it as the "file" field)');
  const kind = await detectKind(file.buffer);
  if (!kind) throw new HttpError(415, "Unsupported file type: upload a PDF, DOCX or UTF-8 text file");
  return { kind, buf: file.buffer, sha: sha256Hex(file.buffer), title: titleFromFileName(file.originalname) };
}

type Tx = NodePgDatabase;

type Accepted = { documentId: string; versionId: string; versionNumber: number; status: "processing" };
// Nothing was written: the upload matches the newest version that isn't
// failed. "unchanged" if that version is ready (the active one),
// "already_processing" if it's still being processed (e.g. a double-click).
type Duplicate = {
  documentId: string;
  versionId: string;
  versionNumber: number;
  status: "unchanged" | "already_processing";
};

// Runs work in one transaction on one connection. `saved` collects files the
// work wrote; they are deleted if the transaction doesn't commit, so a failed
// database step never leaves a file behind (and a failed save rolls back).
async function inTransaction<T>(
  work: (tx: Tx, client: PoolClient, saved: string[]) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  const saved: string[] = [];
  try {
    await client.query("BEGIN");
    const result = await work(drizzle({ client }), client, saved);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    await Promise.all(saved.map((p) => removeUpload(p).catch(() => {})));
    throw err;
  } finally {
    client.release();
  }
}

// Inserts a processing version, saves its file and queues the processing job.
async function addVersion(
  tx: Tx,
  client: PoolClient,
  saved: string[],
  userId: string,
  documentId: string,
  versionNumber: number,
  upload: Upload,
): Promise<Accepted> {
  const versionId = randomUUID();
  const filePath = versionFilePath(userId, documentId, versionId, upload.kind.ext);
  await tx.insert(documentVersions).values({
    id: versionId,
    documentId,
    userId,
    versionNumber,
    filePath,
    mimeType: upload.kind.mime,
    contentSha256: upload.sha,
    status: "processing",
    isActive: false,
  });
  try {
    await saveUpload(filePath, upload.buf);
  } catch (err) {
    if (err instanceof StorageMismatchError) {
      // The details (both instance ids, the path) are for the server log only.
      console.error(err.message);
      throw new HttpError(503, "Upload storage is misconfigured");
    }
    throw err;
  }
  saved.push(filePath);
  await enqueueProcessVersion({ versionId, documentId, userId }, client);
  return { documentId, versionId, versionNumber, status: "processing" };
}

export function createDocumentsRouter() {
  const router = Router();
  // Before multer, so nobody can upload without signing in.
  router.use(requireAuth);

  // The caller's documents, each with its active version (the one that
  // answers questions; null until a version is ready) and its newest version
  // (whose status the list shows). Newest activity first.
  router.get("/", async (req, res) => {
    const userId = req.user!.id;
    const docs = await db
      .select({ id: documents.id, title: documents.title, mimeType: documents.mimeType, updatedAt: documents.updatedAt })
      .from(documents)
      .where(eq(documents.userId, userId));
    const versions = docs.length
      ? await db
          .select({
            id: documentVersions.id,
            documentId: documentVersions.documentId,
            versionNumber: documentVersions.versionNumber,
            status: documentVersions.status,
            error: documentVersions.error,
            isActive: documentVersions.isActive,
            summary: documentVersions.summary,
            pageCount: documentVersions.pageCount,
            parseMethod: documentVersions.parseMethod,
            warnings: documentVersions.warnings,
            createdAt: documentVersions.createdAt,
          })
          .from(documentVersions)
          .where(
            and(
              eq(documentVersions.userId, userId),
              inArray(
                documentVersions.documentId,
                docs.map((d) => d.id),
              ),
            ),
          )
          .orderBy(asc(documentVersions.versionNumber))
      : [];

    const list = docs.flatMap((doc) => {
      const own = versions.filter((v) => v.documentId === doc.id);
      const latest = own.at(-1);
      if (!latest) return []; // can't happen: a document is created with v1
      const active = own.find((v) => v.isActive) ?? null;
      return [
        {
          id: doc.id,
          title: doc.title,
          mimeType: doc.mimeType,
          updatedAt: latest.createdAt > doc.updatedAt ? latest.createdAt : doc.updatedAt,
          active: active && {
            versionId: active.id,
            versionNumber: active.versionNumber,
            summary: active.summary,
            warnings: classifyWarnings(active.warnings),
            pageCount: active.pageCount,
            parseMethod: active.parseMethod,
            createdAt: active.createdAt,
          },
          latest: {
            versionId: latest.id,
            versionNumber: latest.versionNumber,
            status: latest.status,
            error: latest.error,
            warnings: classifyWarnings(latest.warnings),
            createdAt: latest.createdAt,
          },
        },
      ];
    });
    list.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    res.json({ documents: list });
  });

  // New document: the documents row plus version 1.
  router.post("/", receiveFile, async (req, res) => {
    const userId = req.user!.id;
    const upload = await readUpload(req);
    const result = await inTransaction(async (tx, client, saved) => {
      const [doc] = await tx
        .insert(documents)
        .values({ userId, title: upload.title, mimeType: upload.kind.mime })
        .returning({ id: documents.id });
      return addVersion(tx, client, saved, userId, doc!.id, 1, upload);
    });
    res.status(202).json(result);
  });

  // New version of one of the caller's documents. The active version keeps
  // answering until Step 8 makes the new one ready and active.
  router.post("/:id/versions", receiveFile, async (req, res) => {
    const userId = req.user!.id;
    // Lowercased so the folder name matches v1's (Postgres compares uuids
    // case-insensitively, the file system doesn't).
    const documentId = String(req.params.id).toLowerCase();
    // Same 404 for a malformed id, a missing document and someone else's.
    if (!UUID.test(documentId)) throw new HttpError(404, "Document not found");
    const upload = await readUpload(req);

    const result: Accepted | Duplicate = await inTransaction(async (tx, client, saved) => {
      // Ownership is part of the query. FOR UPDATE serialises concurrent
      // uploads to this document, so each gets its own version number.
      const [doc] = await tx
        .select({ id: documents.id })
        .from(documents)
        .where(and(eq(documents.id, documentId), eq(documents.userId, userId)))
        .for("update");
      if (!doc) throw new HttpError(404, "Document not found");

      // Compared with the newest version that isn't failed, not only the
      // active one, so a repeat upload while v_n is processing (a
      // double-click) doesn't create a copy. The lock above means a second
      // concurrent request sees the first one's row here. A failed version is
      // skipped so the same file can be retried.
      const [newest] = await tx
        .select({
          id: documentVersions.id,
          versionNumber: documentVersions.versionNumber,
          sha: documentVersions.contentSha256,
          status: documentVersions.status,
        })
        .from(documentVersions)
        .where(and(eq(documentVersions.documentId, documentId), ne(documentVersions.status, "failed")))
        .orderBy(desc(documentVersions.versionNumber))
        .limit(1);
      if (newest && newest.sha === upload.sha) {
        return {
          documentId,
          versionId: newest.id,
          versionNumber: newest.versionNumber,
          status: newest.status === "processing" ? "already_processing" : "unchanged",
        } satisfies Duplicate;
      }

      const [{ max }] = (await tx
        .select({ max: sql<number>`coalesce(max(${documentVersions.versionNumber}), 0)::int` })
        .from(documentVersions)
        .where(eq(documentVersions.documentId, documentId))) as [{ max: number }];

      await tx
        .update(documents)
        .set({ mimeType: upload.kind.mime })
        .where(and(eq(documents.id, documentId), eq(documents.userId, userId)));

      return addVersion(tx, client, saved, userId, documentId, max + 1, upload);
    });

    res.status(result.status === "processing" ? 202 : 200).json(result);
  });

  // Deletes one of the caller's documents: every version, chunk and citation
  // (the FKs cascade), then its folder of files.
  router.delete("/:id", async (req, res) => {
    const userId = req.user!.id;
    const documentId = String(req.params.id).toLowerCase();
    // Same 404 for a malformed id, a missing document and someone else's.
    if (!UUID.test(documentId)) throw new HttpError(404, "Document not found");
    // Never delete files from another database's upload folder.
    try {
      await checkStorageBinding();
    } catch (err) {
      if (err instanceof StorageMismatchError) {
        console.error(err.message);
        throw new HttpError(503, "Upload storage is misconfigured");
      }
      throw err;
    }

    await inTransaction(async (tx) => {
      // The lock orders this against a concurrent new-version upload and the
      // worker's final transaction (which re-checks its version after it).
      const [doc] = await tx
        .select({ id: documents.id })
        .from(documents)
        .where(and(eq(documents.id, documentId), eq(documents.userId, userId)))
        .for("update");
      if (!doc) throw new HttpError(404, "Document not found");

      // Before the delete: the cascade removes the citation rows, after which
      // nothing records which answers relied on this document.
      await tx.execute(sql`
        UPDATE messages SET content = ${SOURCE_DELETED}
        WHERE user_id = ${userId} AND role = 'assistant' AND id IN (
          SELECT mc.message_id FROM message_citations mc
          JOIN chunks c ON c.id = mc.chunk_id
          JOIN document_versions v ON v.id = c.version_id
          WHERE v.document_id = ${documentId}
        )`);

      await tx.delete(documents).where(and(eq(documents.id, documentId), eq(documents.userId, userId)));
    });

    // The rows are gone, so the delete has happened even if removing the files
    // fails; the orphan sweep removes anything left behind.
    await removeDocumentFiles(userId, documentId).catch((err) => {
      console.error(`delete ${documentId}: removing files failed: ${err instanceof Error ? err.message : err}`);
    });
    enqueueOrphanSweep().catch((err) => {
      console.error(`delete ${documentId}: queueing the orphan sweep failed: ${err instanceof Error ? err.message : err}`);
    });
    res.status(204).end();
  });

  return router;
}
