import { env } from "./env.js";
import { createApp } from "./app.js";
import { checkStorageBinding, StorageMismatchError } from "./documents/storage-binding.js";
import { enqueueOrphanSweep, startQueue } from "./jobs/queue.js";
import { startWorkers } from "./jobs/worker.js";

// Both keys are optional so the server can start without them; say plainly
// what won't work, since otherwise it only shows up later.
if (!env.GEMINI_API_KEY || env.GEMINI_API_KEY === "your-gemini-api-key") {
  console.warn("GEMINI_API_KEY is not set: uploads will fail to process and chat can't answer. Set it in .env (a Google AI Studio key) and restart.");
}
if (!env.GOOGLE_CLIENT_ID || env.GOOGLE_CLIENT_ID === "your-client-id.apps.googleusercontent.com") {
  console.warn("GOOGLE_CLIENT_ID is not set: Google sign-in is disabled. Set it in .env and restart.");
}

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
