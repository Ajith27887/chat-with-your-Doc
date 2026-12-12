import { GoogleGenAI } from "@google/genai";
import { EMBEDDING_CONFIG, EMBEDDING_DIM, EMBEDDING_MODEL, EMBEDDING_PACE } from "../embeddings/config.js";
import { env } from "../env.js";
import { classifyGeminiError, retryAfterMs, statusOf } from "../gemini-errors.js";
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
  // Keeps the calls under per-minute limits; every call (retries too)
  // reserves its texts and estimated tokens first.
  pacer?: RatePacer;
};

export function estimateTokens(text: string, charsPerToken: number = EMBEDDING_PACE.charsPerToken): number {
  return Math.ceil(text.length / charsPerToken);
}

export type PacerOptions = {
  maxTextsPerMinute: number;
  maxTokensPerMinute: number;
  windowMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

// A sliding one-minute window over texts and tokens sent. reserve() waits
// until a batch fits under both limits, then records it. Reservations are
// served in order, so concurrent batches can't both slip into the last room.
// A batch bigger than a whole window's limit is let through alone, once the
// window is empty (nothing better is possible).
export class RatePacer {
  private sent: { at: number; texts: number; tokens: number }[] = [];
  private queue: Promise<void> = Promise.resolve();
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: PacerOptions) {
    this.windowMs = opts.windowMs ?? 60_000;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? realSleep;
  }

  reserve(texts: number, tokens: number): Promise<void> {
    const turn = this.queue.then(() => this.waitAndRecord(texts, tokens));
    this.queue = turn.catch(() => {});
    return turn;
  }

  // Texts and tokens recorded in the current window (for tests and logs).
  usage(): { texts: number; tokens: number } {
    this.prune(this.now());
    return {
      texts: this.sent.reduce((n, e) => n + e.texts, 0),
      tokens: this.sent.reduce((n, e) => n + e.tokens, 0),
    };
  }

  private prune(now: number) {
    this.sent = this.sent.filter((e) => now - e.at < this.windowMs);
  }

  private async waitAndRecord(texts: number, tokens: number) {
    for (;;) {
      const now = this.now();
      this.prune(now);
      const used = this.usage();
      const empty = this.sent.length === 0;
      if (empty || (used.texts + texts <= this.opts.maxTextsPerMinute && used.tokens + tokens <= this.opts.maxTokensPerMinute)) {
        this.sent.push({ at: now, texts, tokens });
        return;
      }
      // Wait until the oldest batch leaves the window, then check again.
      await this.sleep(Math.max(1, this.sent[0]!.at + this.windowMs - now));
    }
  }
}

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export function isRetryable(err: unknown) {
  const status = statusOf(err);
  // A used-up daily quota won't come back for hours: waiting only delays the failure.
  if (classifyGeminiError(err).kind === "daily") return false;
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
    pacer,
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
        await pacer?.reserve(batch.length, batch.reduce((n, t) => n + estimateTokens(t), 0));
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

// Ingestion: paced under the free tier's per-minute limits (EMBEDDING_PACE).
export const geminiEmbedder: Embedder = createBatchedEmbedder(geminiBatchCall, {
  batchSize: EMBEDDING_PACE.batchSize,
  pacer: new RatePacer({
    maxTextsPerMinute: EMBEDDING_PACE.textsPerMinute,
    maxTokensPerMinute: EMBEDDING_PACE.tokensPerMinute,
  }),
});

// For a question someone is waiting on: one retry, after at most 5 s, instead
// of the ingest embedder's five retries of up to a minute each. Not paced, so
// chat never waits behind an upload; the pace leaves room for it.
export const geminiQuestionEmbedder: Embedder = createBatchedEmbedder(geminiBatchCall, { retries: 1, maxDelayMs: 5_000 });
