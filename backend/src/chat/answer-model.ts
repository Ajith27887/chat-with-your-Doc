import { FinishReason, GoogleGenAI, ThinkingLevel } from "@google/genai";
import { z } from "zod";
import { env } from "../env.js";
import { HttpError } from "../errors.js";
import { aiQuotaError, classifyGeminiError, type GeminiErrorKind } from "../gemini-errors.js";
import { BLOCKED } from "../ingest/gemini.js";
import { ModelUnavailableError } from "../ingest/types.js";
import { MODEL_TIMEOUT_MS, RATE_RETRY_MAX_WAIT_MS } from "./config.js";

// Step 12d: the answer model and its structured output. The server, not the
// model's formatting, decides what counts as an answer: the reply must parse
// as JSON and match this schema, then pass Gate 3.

export const CHAT_MODEL = env.GEMINI_CHAT_MODEL;

// The answer model's own client: the SDK's automatic retries are off, so the
// only retries are getStructuredAnswer's (bounded by the question's
// deadline), and each request is aborted after MODEL_TIMEOUT_MS.
let client: GoogleGenAI | null = null;
function chatClient() {
  if (!env.GEMINI_API_KEY) throw new ModelUnavailableError("GEMINI_API_KEY is not set");
  client ??= new GoogleGenAI({
    apiKey: env.GEMINI_API_KEY,
    httpOptions: { retryOptions: { attempts: 1 }, timeout: MODEL_TIMEOUT_MS },
  });
  return client;
}

export const modelReplySchema = z.object({
  status: z.enum(["answered", "not_found"]),
  answer: z.string(),
  citations: z.array(z.object({ ref: z.string(), quote: z.string() })).max(50),
});
export type ModelReply = z.infer<typeof modelReplySchema>;

// The same schema for Gemini's structured output.
const RESPONSE_JSON_SCHEMA = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["answered", "not_found"] },
    answer: { type: "string" },
    citations: {
      type: "array",
      items: {
        type: "object",
        properties: { ref: { type: "string" }, quote: { type: "string" } },
        required: ["ref", "quote"],
      },
    },
  },
  required: ["status", "answer", "citations"],
};

// Returns the model's raw text. Throws only when the model can't be reached or
// rejects the call (bad key, quota, outage); output that is blocked, cut off
// or malformed comes back as text that won't parse.
export type AnswerModel = (system: string, prompt: string) => Promise<ModelOutput>;

export type ModelOutput = {
  text: string;
  model: string;
  // Token counts from the API, for the timing log (fakes leave them out).
  usage?: { thoughtTokens: number; outputTokens: number; promptTokens: number };
};

// One model call, for the per-question timing log.
export type AttemptTiming = { ms: number; valid: boolean; usage?: ModelOutput["usage"]; error?: GeminiErrorKind };

export const geminiAnswerModel: AnswerModel = async (system, prompt) => {
  const res = await chatClient().models.generateContent({
    model: CHAT_MODEL,
    contents: prompt,
    config: {
      systemInstruction: system,
      responseMimeType: "application/json",
      responseJsonSchema: RESPONSE_JSON_SCHEMA,
      maxOutputTokens: 8192,
      temperature: 0,
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
    },
  });
  const usage = {
    thoughtTokens: res.usageMetadata?.thoughtsTokenCount ?? 0,
    outputTokens: res.usageMetadata?.candidatesTokenCount ?? 0,
    promptTokens: res.usageMetadata?.promptTokenCount ?? 0,
  };
  const reason = res.candidates?.[0]?.finishReason;
  if (res.promptFeedback?.blockReason || (reason && BLOCKED.has(reason)) || reason === FinishReason.MAX_TOKENS) {
    return { text: "", model: CHAT_MODEL, usage };
  }
  return { text: res.text ?? "", model: CHAT_MODEL, usage };
};

export function parseReply(text: string): ModelReply | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = modelReplySchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export const MAX_ATTEMPTS = 2;

export type AnswerOptions = {
  // Epoch ms by which the question must be finished. A retry is only made if
  // a whole request (MODEL_TIMEOUT_MS) still fits before it.
  deadline?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Calls the model and parses its reply. `reply` is null when the output was
// invalid and no retry was left (the caller refuses).
//   - Invalid output: retried once, if it fits before the deadline.
//   - A daily-quota 429: no retry (it won't reset for hours); a 429 with
//     code ai_daily_limit and a message the user can act on.
//   - A per-minute 429: one retry after at most RATE_RETRY_MAX_WAIT_MS, if it
//     fits; otherwise a 429 with code ai_rate_limited.
//   - Any other model error (bad key, timeout, outage): logged, and a 503
//     with no details for the client.
export async function getStructuredAnswer(
  model: AnswerModel,
  system: string,
  prompt: string,
  { deadline = Number.POSITIVE_INFINITY, now = Date.now, sleep = realSleep }: AnswerOptions = {},
): Promise<{ reply: ModelReply | null; model: string | null; attempts: AttemptTiming[] }> {
  let modelName: string | null = null;
  const attempts: AttemptTiming[] = [];
  const fits = (waitMs = 0) => now() + waitMs + MODEL_TIMEOUT_MS <= deadline;
  let rateRetried = false;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1 && !fits()) {
      console.warn("chat model: no time left before the deadline for another attempt");
      break;
    }
    let out: ModelOutput;
    const start = performance.now();
    try {
      out = await model(system, prompt);
    } catch (err) {
      const ms = Math.round(performance.now() - start);
      const { kind, retryAfterMs } = classifyGeminiError(err);
      attempts.push({ ms, valid: false, error: kind });
      if (kind === "daily") {
        console.warn(`chat model: daily quota reached for ${CHAT_MODEL} (${ms} ms)`);
        throw aiQuotaError("daily");
      }
      if (kind === "minute") {
        const wait = Math.min(retryAfterMs ?? 2_000, RATE_RETRY_MAX_WAIT_MS);
        if (!rateRetried && fits(wait)) {
          console.warn(`chat model: per-minute limit hit; retrying once in ${wait} ms`);
          rateRetried = true;
          await sleep(wait);
          attempt--; // A rate-limited call produced no output: it isn't one of the output attempts.
          continue;
        }
        console.warn(`chat model: per-minute limit hit again or no time to retry (${ms} ms)`);
        throw aiQuotaError("minute");
      }
      console.error(`chat model call failed after ${ms} ms:`, err);
      throw new HttpError(503, "Chat is temporarily unavailable");
    }
    modelName = out.model;
    const reply = parseReply(out.text);
    attempts.push({ ms: Math.round(performance.now() - start), valid: reply !== null, usage: out.usage });
    if (reply) return { reply, model: modelName, attempts };
    console.warn(`chat model returned invalid output (attempt ${attempt} of ${MAX_ATTEMPTS})`);
  }
  return { reply: null, model: modelName, attempts };
}
