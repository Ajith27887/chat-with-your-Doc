import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { db } from "../db/client.js";
import { appInstance } from "../db/schema.js";
import { env } from "../env.js";

// Name of the file in the upload folder that records which database owns it.
export const INSTANCE_FILE = ".instance";

// The upload folder belongs to another database, or can't be bound safely.
// Nothing may be written to or deleted from it.
export class StorageMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageMismatchError";
  }
}

let instanceId: Promise<string> | null = null;

// This database's instance id, creating the row if a migration run didn't.
// It never changes, so it's read once per process.
export function getInstanceId(): Promise<string> {
  instanceId ??= (async () => {
    await db.insert(appInstance).values({}).onConflictDoNothing();
    const [row] = await db.select({ id: appInstance.instanceId }).from(appInstance);
    return row!.id;
  })();
  instanceId.catch(() => {
    instanceId = null;
  });
  return instanceId;
}

// Makes sure `root` belongs to the database this process is connected to:
// - its .instance file holds this database's id → OK;
// - it holds another id → StorageMismatchError;
// - there's no .instance file and the folder is missing or empty → it's
//   bound now by writing the id;
// - there's no .instance file but the folder has other entries → refused, so
//   files of unknown origin are never adopted.
// The file is read on every call (it's tiny), so a folder that is swapped or
// remounted while the server runs is caught before the next write or sweep.
export function checkStorageBinding(root: string = env.UPLOAD_DIR): Promise<void> {
  return bind(path.resolve(root));
}

async function bind(root: string): Promise<void> {
  const id = await getInstanceId();
  const file = path.join(root, INSTANCE_FILE);
  const compare = (found: string) => {
    if (found.trim() !== id) {
      throw new StorageMismatchError(
        `UPLOAD_DIR ${root} belongs to database instance ${found.trim()}, but DATABASE_URL points at instance ${id}; refusing to write or delete files there. Point UPLOAD_DIR at this database's folder (or a new empty one).`,
      );
    }
  };
  const existing = await readFile(file, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (existing !== null) return compare(existing);

  const entries = await readdir(root).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [] as string[];
    throw err;
  });
  if (entries.length > 0) {
    throw new StorageMismatchError(
      `UPLOAD_DIR ${root} has files but no ${INSTANCE_FILE} file, so it can't be shown to belong to database instance ${id}; refusing to write or delete files there.`,
    );
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  try {
    await writeFile(file, `${id}\n`, { flag: "wx", mode: 0o600 });
  } catch (err) {
    // Another process bound it at the same moment: it must have used our id.
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    compare(await readFile(file, "utf8"));
  }
}
