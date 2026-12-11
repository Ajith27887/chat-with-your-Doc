import { createHash } from "node:crypto";
import { mkdir, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { env } from "../env.js";
import { checkStorageBinding } from "./storage-binding.js";

const root = path.resolve(env.UPLOAD_DIR);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Path of a version's file, relative to UPLOAD_DIR:
// {userId}/{documentId}/{versionId}.{ext}. Built only from server-made ids, so
// nothing from the client (like the original file name) can reach it. All of
// a document's files share one folder, so deleting the document removes them
// together.
export function versionFilePath(userId: string, documentId: string, versionId: string, ext: string) {
  for (const id of [userId, documentId, versionId]) {
    if (!UUID.test(id)) throw new Error(`Not a UUID: ${id}`);
  }
  if (!/^[a-z0-9]+$/.test(ext)) throw new Error(`Bad extension: ${ext}`);
  return `${userId}/${documentId}/${versionId}.${ext}`;
}

// Absolute path for a path stored in the database. Refuses anything that
// would resolve outside UPLOAD_DIR.
export function absoluteUploadPath(relative: string) {
  const abs = path.resolve(root, relative);
  if (!abs.startsWith(root + path.sep)) throw new Error("Path escapes UPLOAD_DIR");
  return abs;
}

export const documentDir = (userId: string, documentId: string) =>
  absoluteUploadPath(`${userId}/${documentId}`);

export function sha256Hex(buf: Uint8Array) {
  return createHash("sha256").update(buf).digest("hex");
}

// Writes a new file readable only by the server's user. Never overwrites.
export async function saveUpload(relative: string, buf: Uint8Array) {
  // Never write into another database's upload folder.
  await checkStorageBinding(root);
  const abs = absoluteUploadPath(relative);
  await mkdir(path.dirname(abs), { recursive: true, mode: 0o700 });
  await writeFile(abs, buf, { flag: "wx", mode: 0o600 });
}

// Removes a document's whole folder (every version's file). Refuses if the
// upload folder belongs to another database.
export async function removeDocumentFiles(userId: string, documentId: string) {
  await checkStorageBinding(root);
  await rm(documentDir(userId, documentId), { recursive: true, force: true });
}

// Removes a saved file, and its document folder if that's now empty.
export async function removeUpload(relative: string) {
  const abs = absoluteUploadPath(relative);
  await rm(abs, { force: true });
  await rmdir(path.dirname(abs)).catch(() => {});
}
