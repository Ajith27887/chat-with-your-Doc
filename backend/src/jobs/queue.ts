import { PgBoss } from "pg-boss";
import type { PoolClient } from "pg";
import { env } from "../env.js";

// Background jobs run on pg-boss, in the same Postgres (schema "pgboss").
// QUEUE_PREFIX is empty normally; the test launcher sets one so test jobs and
// dev workers never meet, even on the same database.
export const PROCESS_VERSION_QUEUE = `${env.QUEUE_PREFIX}process-version`;
// Removes upload files that have no version row (see orphan-sweep.ts).
export const SWEEP_ORPHANS_QUEUE = `${env.QUEUE_PREFIX}sweep-orphan-files`;

// A long PDF is transcribed in many model calls; give a job an hour before
// pg-boss considers it lost and hands it to another worker.
const PROCESS_VERSION_EXPIRE_SECONDS = 60 * 60;

// Payload of a process-version job: Step 8 parses, chunks and embeds this
// version, then makes it the active one.
export type ProcessVersionJob = { versionId: string; documentId: string; userId: string };

export const boss = new PgBoss(env.DATABASE_URL);
boss.on("error", (err) => console.error("pg-boss error:", err));

let started: Promise<void> | null = null;

// Creates the pgboss schema on first run and the queue if it doesn't exist.
// Safe to call more than once.
export function startQueue(): Promise<void> {
  started ??= (async () => {
    await boss.start();
    // createQueue is a plain insert and fails if the queue exists already.
    if (!(await boss.getQueue(PROCESS_VERSION_QUEUE))) {
      await boss.createQueue(PROCESS_VERSION_QUEUE, { expireInSeconds: PROCESS_VERSION_EXPIRE_SECONDS });
    } else {
      await boss.updateQueue(PROCESS_VERSION_QUEUE, { expireInSeconds: PROCESS_VERSION_EXPIRE_SECONDS });
    }
    if (!(await boss.getQueue(SWEEP_ORPHANS_QUEUE))) {
      await boss.createQueue(SWEEP_ORPHANS_QUEUE);
    }
  })();
  return started;
}

export async function stopQueue(): Promise<void> {
  if (!started) return;
  await boss.stop({ graceful: false });
  started = null;
}

// Queues the job on the caller's connection, so it commits or rolls back with
// the version row it refers to.
export async function enqueueProcessVersion(job: ProcessVersionJob, client: PoolClient) {
  await startQueue();
  const id = await boss.send(PROCESS_VERSION_QUEUE, job, {
    db: { executeSql: (text, values) => client.query(text, values) },
  });
  if (!id) throw new Error("pg-boss did not queue the process-version job");
  return id;
}

// Asks a worker to sweep orphaned upload files. Called at startup and, from
// Step 10, after a document is deleted.
export async function enqueueOrphanSweep() {
  await startQueue();
  return boss.send(SWEEP_ORPHANS_QUEUE, {});
}
