import { ApiError, GoogleGenAI } from "@google/genai";
import { EMBEDDING_CONFIG, EMBEDDING_DIM, EMBEDDING_MODEL } from "../embeddings/config.js";
import { env } from "../env.js";
import type { Embedder } from "./types.js";

// Embeds one batch of texts in one API call; returns one vector per text.
export type BatchCall = (texts: string[]) => Promise<number[][]>;

export type BatchOptions = {
  // Texts per API call (gemini-embedding-2 takes up to 100).
  batchSize?: number;
  // Batch calls in flight at once, across every caller of this embedder
  // (the worker processes several documents at the same time).
  concurrency?: number;
  // Attempts after the first, for errors that can pass (429, 5xx, network).
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

// The HTTP status of an API error, from @google/genai's ApiError or any error
// carrying a numeric `status` (fakes in tests).
function statusOf(err: unknown): number | undefined {
  if (err instanceof ApiError) return err.status;
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

// How long the API asked us to wait: Gemini puts a RetryInfo "retryDelay"
// (e.g. "30s") in a 429's error body; fakes may set `retryAfter` (seconds).
function retryAfterMs(err: unknown): number | undefined {
  const explicit = (err as { retryAfter?: unknown } | null)?.retryAfter;
  if (typeof explicit === "number" && explicit >= 0) return explicit * 1000;
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(err instanceof Error ? err.message : "");
  return m ? Number(m[1]) * 1000 : undefined;
}

export function isRetryable(err: unknown) {
  const status = statusOf(err);
  if (status !== undefined) return RETRYABLE_STATUS.has(status);
  // No status: a network failure (fetch TypeError, reset socket).
  return err instanceof TypeError || /ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(String(err));
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Wraps a single-batch call into an Embedder that splits the texts into
// batches, runs at most `concurrency` of them at once (shared by all calls to
// the returned embedder, so concurrent documents share it), and retries a batch on
// rate limits and server errors with exponential backoff and jitter. Results
// keep the input order. Other errors (400, 401, 403…) fail at once.
export function createBatchedEmbedder(call: BatchCall, opts: BatchOptions = {}): Embedder {
  const {
    batchSize = 100,
    concurrency = 5,
    retries = 5,
    baseDelayMs = 1000,
    maxDelayMs = 60_000,
    sleep = realSleep,
  } = opts;

  // A process-wide limit: a slot is held only while a call is in flight, not
  // during a retry's backoff sleep.
  let active = 0;
  const waiting: (() => void)[] = [];
  async function limited<T>(run: () => Promise<T>): Promise<T> {
    if (active >= concurrency) await new Promise<void>((r) => waiting.push(r));
    else active++;
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }

  async function withRetry(batch: string[]): Promise<number[][]> {
    for (let attempt = 0; ; attempt++) {
      try {
        const vectors = await limited(() => call(batch));
        if (vectors.length !== batch.length) {
          throw new Error(`expected ${batch.length} embeddings, got ${vectors.length}`);
        }
        return vectors;
      } catch (err) {
        if (attempt >= retries || !isRetryable(err)) throw err;
        const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
        const delay = Math.min(maxDelayMs, retryAfterMs(err) ?? backoff / 2 + Math.random() * (backoff / 2));
        await sleep(delay);
      }
    }
  }

  return async (texts) => {
    const batches: string[][] = [];
    for (let i = 0; i < texts.length; i += batchSize) batches.push(texts.slice(i, i + batchSize));
    // Every batch is started at once; `limited` lets `concurrency` run.
    const settled = await Promise.allSettled(batches.map(withRetry));
    const failure = settled.find((r) => r.status === "rejected");
    if (failure) throw failure.reason;
    const results = settled.map((r) => (r as PromiseFulfilledResult<number[][]>).value);
    const out = results.flat();
    for (const v of out) {
      if (v.length !== EMBEDDING_DIM) throw new Error(`expected ${EMBEDDING_DIM} dimensions, got ${v.length}`);
    }
    return out;
  };
}

let client: GoogleGenAI | null = null;

// One gemini-embedding-2 call for a batch. Texts must already carry the
// formatDocumentForEmbedding prefix.
export const geminiBatchCall: BatchCall = async (batch) => {
  if (!env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is not set");
  // Retries happen in createBatchedEmbedder, so the SDK's own are turned off.
  client ??= new GoogleGenAI({ apiKey: env.GEMINI_API_KEY, httpOptions: { retryOptions: { attempts: 1 } } });
  const res = await client.models.embedContent({
    model: EMBEDDING_MODEL,
    // One Content per text. A plain string[] is merged into a single
    // multi-part content for multimodal models like gemini-embedding-2,
    // which would return one embedding for the whole batch.
    contents: batch.map((text) => ({ role: "user", parts: [{ text }] })),
    config: EMBEDDING_CONFIG,
  });
  return (res.embeddings ?? []).map((e) => e.values ?? []);
};

export const geminiEmbedder: Embedder = createBatchedEmbedder(geminiBatchCall);
