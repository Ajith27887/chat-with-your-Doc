import { env } from "./env.js";
import { createApp } from "./app.js";
import { checkStorageBinding, StorageMismatchError } from "./documents/storage-binding.js";
import { enqueueOrphanSweep, startQueue } from "./jobs/queue.js";
import { startWorkers } from "./jobs/worker.js";

// Refuse to start against an upload folder that belongs to another database.
try {
  await checkStorageBinding();
} catch (err) {
  if (err instanceof StorageMismatchError) {
    console.error(`Not starting: ${err.message}`);
    process.exit(1);
  }
  throw err;
}

await startQueue();
await startWorkers();
// Clean up files left by a crash between saving an upload and rolling back.
await enqueueOrphanSweep();

createApp().listen(env.PORT, () => {
  console.log(`backend listening on http://localhost:${env.PORT}`);
});
