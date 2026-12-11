import { readFile } from "node:fs/promises";
import { and, eq, gt, lt } from "drizzle-orm";
import { db } from "../db/client.js";
import { chunks, documents, documentVersions } from "../db/schema.js";
import { absoluteUploadPath } from "../documents/storage.js";
import { formatDocumentForEmbedding } from "../embeddings/config.js";
import { chunkPages } from "./chunk.js";
import { instructionLikeTextWarning } from "./injection-check.js";
import { parseFile } from "./parse.js";
import type { ProcessDeps } from "./types.js";

const INSERT_BATCH = 200;

export type ProcessOutcome =
  | { status: "skipped"; reason: string }
  | { status: "ready"; active: boolean; chunks: number }
  | { status: "failed"; error: string };

// An error whose message is safe to store on the version and show the user.
class StepError extends Error {}

async function step<T>(label: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof StepError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new StepError(`${label}: ${detail}`.slice(0, 500));
  }
}

// Processes one uploaded version: parse → chunk → embed → summary, then
// stores the chunks and activates the version in one transaction. On any
// error the version is marked failed with a reason and the active version is
// left alone. Never throws for a processing error, so the job isn't retried;
// the user can upload the file again.
export async function processVersion(versionId: string, deps: ProcessDeps): Promise<ProcessOutcome> {
  const [row] = await db
    .select({
      id: documentVersions.id,
      documentId: documentVersions.documentId,
      userId: documentVersions.userId,
      versionNumber: documentVersions.versionNumber,
      filePath: documentVersions.filePath,
      mimeType: documentVersions.mimeType,
      status: documentVersions.status,
      title: documents.title,
    })
    .from(documentVersions)
    .innerJoin(documents, and(eq(documents.id, documentVersions.documentId), eq(documents.userId, documentVersions.userId)))
    .where(eq(documentVersions.id, versionId));
  // Deleted while queued (Step 10), or already processed by an earlier run.
  if (!row) return { status: "skipped", reason: "version not found" };
  if (row.status !== "processing") return { status: "skipped", reason: `version is ${row.status}` };

  try {
    // mime_type was set at upload from the file's first bytes (Step 7a), and
    // so was the file's extension; neither comes from the client.
    const file = await step("Could not read the uploaded file", () => readFile(absoluteUploadPath(row.filePath)));
    const parsed = await step("Parsing failed", () => parseFile(row.mimeType, file, deps));
    const pieces = chunkPages(parsed.pages);
    if (pieces.length === 0) throw new StepError("The document has no text to index");
    const vectors = await step("Embedding failed", () =>
      deps.embedder(pieces.map((c) => formatDocumentForEmbedding(row.title, c.content))),
    );
    if (vectors.length !== pieces.length) {
      throw new StepError(`Embedding failed: expected ${pieces.length} embeddings, got ${vectors.length}`);
    }

    const warnings = [...parsed.warnings];
    const injection = instructionLikeTextWarning(parsed.pages);
    if (injection) warnings.push(injection);
    let summary: string | null = null;
    if (deps.summarizer) {
      try {
        summary = await deps.summarizer(row.title, parsed.pages.map((p) => p.markdown).join("\n\n"));
      } catch (err) {
        console.error(`version ${versionId}: summary failed: ${err instanceof Error ? err.message : err}`);
        warnings.push("No summary: the model couldn't summarize this document.");
      }
    } else {
      warnings.push("No summary: no model is configured.");
    }

    return await db.transaction(async (tx) => {
      // The document lock orders this against other versions of the same
      // document finishing at the same time, and against new uploads.
      await tx
        .select({ id: documents.id })
        .from(documents)
        .where(eq(documents.id, row.documentId))
        .for("update");
      const [current] = await tx
        .select({ status: documentVersions.status })
        .from(documentVersions)
        .where(eq(documentVersions.id, versionId))
        .for("update");
      if (!current || current.status !== "processing") {
        return { status: "skipped", reason: current ? `version is ${current.status}` : "version not found" } as const;
      }

      await tx.delete(chunks).where(eq(chunks.versionId, versionId));
      const rows = pieces.map((c, i) => ({
        userId: row.userId,
        versionId,
        chunkIndex: i,
        kind: c.kind,
        sectionTitle: c.sectionTitle,
        pageStart: c.pageStart,
        pageEnd: c.pageEnd,
        content: c.content,
        embedding: vectors[i]!,
      }));
      for (let i = 0; i < rows.length; i += INSERT_BATCH) {
        await tx.insert(chunks).values(rows.slice(i, i + INSERT_BATCH));
      }

      // An older version that finishes after a newer one has gone live must
      // not replace it: it becomes ready but stays inactive.
      const [newer] = await tx
        .select({ id: documentVersions.id })
        .from(documentVersions)
        .where(
          and(
            eq(documentVersions.documentId, row.documentId),
            eq(documentVersions.isActive, true),
            gt(documentVersions.versionNumber, row.versionNumber),
          ),
        );
      const activate = !newer;
      if (activate) {
        // Deactivate first: the one-active-per-document index can't be deferred.
        await tx
          .update(documentVersions)
          .set({ isActive: false })
          .where(
            and(
              eq(documentVersions.documentId, row.documentId),
              eq(documentVersions.isActive, true),
              lt(documentVersions.versionNumber, row.versionNumber),
            ),
          );
      }
      await tx
        .update(documentVersions)
        .set({
          status: "ready",
          isActive: activate,
          error: null,
          summary,
          pageCount: parsed.pageCount,
          parseMethod: parsed.parseMethod,
          parseModel: parsed.parseModel,
          embeddingModel: deps.embeddingModel,
          warnings,
        })
        .where(eq(documentVersions.id, versionId));
      return { status: "ready", active: activate, chunks: rows.length } as const;
    });
  } catch (err) {
    const error = err instanceof StepError ? err.message : "Processing failed: internal error";
    console.error(`version ${versionId}: ${error}`, err instanceof StepError ? "" : err);
    await db
      .update(documentVersions)
      .set({ status: "failed", error, isActive: false })
      .where(and(eq(documentVersions.id, versionId), eq(documentVersions.status, "processing")));
    return { status: "failed", error };
  }
}

