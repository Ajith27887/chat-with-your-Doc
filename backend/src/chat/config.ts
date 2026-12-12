// Step 12 settings for the chat API.

// The fixed reply when the documents don't support an answer. Saved as an
// assistant message with status "not_found" and no citations.
export const REFUSAL = "I couldn't find this in your documents.";

// The title a conversation has until its first question renames it.
export const DEFAULT_TITLE = "New conversation";
export const TITLE_MAX_CHARS = 80;

// Earlier user/assistant pairs sent to the model as plain-text context.
export const HISTORY_TURNS = 3;

// Questions per user per window, so one account can't run up the AI bill.
// Below the chat model's own limit (Flash-Lite: 15 a minute per project), so a
// user sees the app's "Too many questions, wait a moment" before any provider
// 429.
export const RATE_LIMIT = { max: 10, windowMs: 60_000 };

// A citation's quote must be at least this long (after normalizing), so a
// quote like "the" can't pass as evidence.
export const MIN_QUOTE_CHARS = 8;

// Time limits for one question, so a slow or rate-limited model can't keep
// the user waiting. The frontend gives up after 90 s, so the server must
// finish (answer, refusal or error) well before that.
export const CHAT_DEADLINE_MS = 75_000;
// One answer-model request; the SDK aborts it after this.
export const MODEL_TIMEOUT_MS = 25_000;
// The longest wait before the one retry after a per-minute 429.
export const RATE_RETRY_MAX_WAIT_MS = 5_000;
