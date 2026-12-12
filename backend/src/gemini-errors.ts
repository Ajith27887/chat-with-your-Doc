import { ApiError } from "@google/genai";
import { HttpError } from "./errors.js";

// Reads Gemini API errors, so callers can tell a used-up daily quota (no
// retry can help until it resets) from a per-minute limit (a short wait can).

// The HTTP status of an API error, from @google/genai's ApiError or any error
// carrying a numeric `status` (fakes in tests).
export function statusOf(err: unknown): number | undefined {
  if (err instanceof ApiError) return err.status;
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

// How long the API asked us to wait: Gemini puts a RetryInfo "retryDelay"
// (e.g. "30s") in a 429's error body; fakes may set `retryAfter` (seconds).
export function retryAfterMs(err: unknown): number | undefined {
  const explicit = (err as { retryAfter?: unknown } | null)?.retryAfter;
  if (typeof explicit === "number" && explicit >= 0) return explicit * 1000;
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(messageOf(err));
  return m ? Number(m[1]) * 1000 : undefined;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type GeminiErrorKind = "daily" | "minute" | "other";

// A 429 is "daily" when its QuotaFailure names a per-day quota (e.g.
// "GenerateRequestsPerDayPerProjectPerModel-FreeTier"); any other 429 (a
// per-minute quota, or none named) is "minute". Everything else is "other".
export function classifyGeminiError(err: unknown): { kind: GeminiErrorKind; retryAfterMs?: number } {
  if (statusOf(err) !== 429) return { kind: "other" };
  const quotaIds = [...messageOf(err).matchAll(/"quotaId"\s*:\s*"([^"]+)"/g)].map((m) => m[1]!);
  const kind = quotaIds.some((id) => /PerDay/i.test(id)) ? "daily" : "minute";
  return { kind, retryAfterMs: retryAfterMs(err) };
}

// What the user sees when Gemini's quota stops a question. The README's "AI
// models and limits" section quotes these; the frontend shows them by `code`.
export const AI_DAILY_LIMIT =
  "The AI provider's daily limit has been reached. Try again later or use an API key with higher limits.";
export const AI_RATE_LIMITED = "The AI provider is rate-limiting requests right now. Wait a minute and try again.";

export function aiQuotaError(kind: "daily" | "minute"): HttpError {
  return kind === "daily"
    ? new HttpError(429, AI_DAILY_LIMIT, { code: "ai_daily_limit" })
    : new HttpError(429, AI_RATE_LIMITED, { code: "ai_rate_limited" });
}
