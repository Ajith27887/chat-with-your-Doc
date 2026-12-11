import { readdir, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import { pool } from "../db/client.js";
import { env } from "../env.js";
import { checkStorageBinding, INSTANCE_FILE } from "../documents/storage-binding.js";

// Files newer than this are left alone: their upload's transaction may not
// have committed yet, so a missing row doesn't yet mean the file is orphaned.
export const ORPHAN_MIN_AGE_MS = 15 * 60 * 1000;
const LOOKUP_BATCH = 500;

export type SweepResult = { refused: boolean; reason?: string; removed: number; kept: number; removedDirs: number };

// Deletes every file under `root` that has no document_versions row and is
// older than `minAgeMs`, then any folder left empty. This covers a crash
// between saving an upload and rolling its transaction back, and anything a
// delete missed.
//
// `root` must be the upload folder of the database this process is connected
// to: a sweep of another database's folder would delete all of its files.
export async function sweepOrphanFiles({
  root = env.UPLOAD_DIR,
  minAgeMs = ORPHAN_MIN_AGE_MS,
  now = Date.now(),
}: { root?: string; minAgeMs?: number; now?: number } = {}): Promise<SweepResult> {
  const base = path.resolve(root);
  // Refuse unless this folder provably belongs to this database: sweeping
  // another database's folder would delete all of its files.
  try {
    await checkStorageBinding(base);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`sweep-orphan-files refused: ${reason}`);
    return { refused: true, reason, removed: 0, kept: 0, removedDirs: 0 };
  }
  let entries;
  try {
    entries = await readdir(base, { recursive: true, withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { refused: false, removed: 0, kept: 0, removedDirs: 0 };
    throw err;
  }
  const files = entries
    .filter((e) => e.isFile() && !(e.name === INSTANCE_FILE && path.resolve(e.parentPath) === base))
    .map((e) => path.relative(base, path.join(e.parentPath, e.name)).split(path.sep).join("/"));

  let removed = 0;
  let kept = 0;
  for (let i = 0; i < files.length; i += LOOKUP_BATCH) {
    const batch = files.slice(i, i + LOOKUP_BATCH);
    const { rows } = await pool.query<{ file_path: string }>(
      "SELECT file_path FROM document_versions WHERE file_path = ANY($1)",
      [batch],
    );
    const known = new Set(rows.map((r) => r.file_path));
    for (const rel of batch) {
      const abs = path.join(base, rel);
      if (known.has(rel)) {
        kept++;
        continue;
      }
      const info = await stat(abs).catch(() => null);
      if (!info) continue;
      if (now - info.mtimeMs < minAgeMs) {
        kept++;
        continue;
      }
      await rm(abs, { force: true });
      removed++;
    }
  }

  // Empty folders, deepest first (never the root itself).
  let removedDirs = 0;
  const dirs = (await readdir(base, { recursive: true, withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .map((e) => path.join(e.parentPath, e.name))
    .sort((a, b) => b.length - a.length);
  for (const dir of dirs) {
    try {
      await rmdir(dir);
      removedDirs++;
    } catch {
      // Not empty.
    }
  }
  return { refused: false, removed, kept, removedDirs };
}
