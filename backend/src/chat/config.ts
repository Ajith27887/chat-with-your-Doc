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
export const RATE_LIMIT = { max: 20, windowMs: 60_000 };

// A citation's quote must be at least this long (after normalizing), so a
// quote like "the" can't pass as evidence.
export const MIN_QUOTE_CHARS = 8;
