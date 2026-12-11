import { EMBEDDING_MODEL } from "../embeddings/config.js";
import { claudePdfParser, claudeSummarizer } from "../ingest/claude.js";
import { geminiEmbedder } from "../ingest/embed.js";
import { processVersion } from "../ingest/process-version.js";
import type { ProcessDeps } from "../ingest/types.js";
import { sweepOrphanFiles } from "./orphan-sweep.js";
import { boss, PROCESS_VERSION_QUEUE, type ProcessVersionJob, startQueue, SWEEP_ORPHANS_QUEUE } from "./queue.js";

export const realProcessDeps: ProcessDeps = {
  pdfLlmParser: claudePdfParser,
  embedder: geminiEmbedder,
  summarizer: claudeSummarizer,
  embeddingModel: EMBEDDING_MODEL,
};

// Starts the job workers in this process. `deps` is for tests.
export async function startWorkers(deps: ProcessDeps = realProcessDeps) {
  await startQueue();
  await boss.work<ProcessVersionJob>(PROCESS_VERSION_QUEUE, { localConcurrency: 2 }, async (jobs) => {
    for (const job of jobs) {
      const outcome = await processVersion(job.data.versionId, deps);
      console.log(`process-version ${job.data.versionId}: ${JSON.stringify(outcome)}`);
    }
  });
  await boss.work(SWEEP_ORPHANS_QUEUE, async () => {
    const result = await sweepOrphanFiles();
    console.log(`sweep-orphan-files: ${JSON.stringify(result)}`);
  });
}
