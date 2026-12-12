import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { conversations, documents, messageCitations, messages } from "../db/schema.js";
import { env } from "../env.js";
import { searchChunks, type SearchOptions, type SearchResponse } from "../search/retrieve.js";
import { type AnswerModel, type AttemptTiming, geminiAnswerModel, getStructuredAnswer } from "./answer-model.js";
import { CHAT_DEADLINE_MS, DEFAULT_TITLE, HISTORY_TURNS, RATE_LIMIT, REFUSAL, TITLE_MAX_CHARS } from "./config.js";
import { shouldAnswer } from "./gate1.js";
import { type CheckedCitation, type CheckedReply, checkCitations } from "./gate3.js";
import { buildPrompt, type HistoryTurn, SYSTEM_PROMPT } from "./prompt.js";

// Step 12: one question → a checked answer or a refusal, saved with the
// question in one transaction.

export type SearchFn = (
  userId: string,
  question: string,
  opts: Pick<SearchOptions, "documentIds">,
) => Promise<SearchResponse>;

export type ChatDeps = {
  search: SearchFn;
  model: AnswerModel;
  minSimilarity: number;
  // Questions per user per minute.
  rateLimit: number;
  // Time from the start of a question until it must be finished.
  deadlineMs: number;
};

export const defaultChatDeps: ChatDeps = {
  search: (userId, question, opts) => searchChunks(userId, question, opts),
  model: geminiAnswerModel,
  minSimilarity: env.MIN_SIMILARITY,
  rateLimit: RATE_LIMIT.max,
  deadlineMs: CHAT_DEADLINE_MS,
};

export type Stage = "searching" | "answering" | "checking";

export type AssistantMessage = {
  id: string;
  role: "assistant";
  content: string;
  status: "answered" | "not_found";
  model: string | null;
  createdAt: Date;
  citations: CheckedCitation[];
};

// The documents a question was limited to, by title. Null means all
// documents. Deleted documents are left out.
export type SearchedIn = { id: string; title: string }[] | null;

export type AskResult = { userMessageId: string; searchedIn: SearchedIn; message: AssistantMessage };

// Titles for the documentIds saved on user messages (Step 13e), the user's own
// documents only.
export async function documentTitles(userId: string, ids: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: documents.id, title: documents.title })
    .from(documents)
    .where(and(eq(documents.userId, userId), inArray(documents.id, [...new Set(ids)])));
  return new Map(rows.map((r) => [r.id, r.title]));
}

export function searchedIn(ids: readonly string[] | null, titles: ReadonlyMap<string, string>): SearchedIn {
  if (ids === null) return null;
  return ids.flatMap((id) => {
    const title = titles.get(id);
    return title === undefined ? [] : [{ id, title }];
  });
}

// The last HISTORY_TURNS user/assistant pairs, oldest first.
async function loadHistory(userId: string, conversationId: string): Promise<HistoryTurn[]> {
  const rows = await db
    .select({ role: messages.role, content: messages.content })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.userId, userId)))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(HISTORY_TURNS * 2);
  return rows.reverse();
}

export async function ask({
  userId,
  conversationId,
  question,
  documentIds,
  deps,
  progress,
}: {
  userId: string;
  conversationId: string;
  // Already normalized (normalizeQuestion) by the route.
  question: string;
  documentIds?: string[];
  deps: ChatDeps;
  progress: (stage: Stage) => void;
}): Promise<AskResult> {
  const started = performance.now();
  const deadline = Date.now() + deps.deadlineMs;
  const history = await loadHistory(userId, conversationId);

  // Search with the current question only. Joining it with the previous one
  // would let an off-topic question borrow the previous question's similarity
  // and slip past Gate 1. Earlier turns reach the model as <history> instead.
  progress("searching");
  const search = await deps.search(userId, question, { documentIds });

  let checked: CheckedReply;
  let model: string | null = null;
  let attempts: AttemptTiming[] = [];
  let checkMs = 0;
  if (!shouldAnswer(search, deps.minSimilarity)) {
    // Gate 1: weak evidence never reaches the model.
    checked = { status: "not_found", answer: REFUSAL, citations: [] };
  } else {
    progress("answering");
    const { prompt, refs } = buildPrompt({ chunks: search.results, history, question });
    const out = await getStructuredAnswer(deps.model, SYSTEM_PROMPT, prompt, { deadline });
    model = out.model;
    attempts = out.attempts;
    progress("checking");
    const checkStart = performance.now();
    checked = checkCitations(out.reply, refs);
    checkMs = Math.round(performance.now() - checkStart);
  }

  const saveStart = performance.now();
  const result = await save({ userId, conversationId, question, documentIds, checked, model });
  logTiming({ search, attempts, checkMs, saveMs: Math.round(performance.now() - saveStart), totalMs: Math.round(performance.now() - started), status: checked.status });
  return documentIds === undefined ? result : { ...result, searchedIn: searchedIn(documentIds, await documentTitles(userId, documentIds)) };
}

// One line per question saying where its time went. The model line shows each
// attempt (a second one means the first reply was invalid JSON) with its
// thinking and output tokens.
function logTiming({
  search,
  attempts,
  checkMs,
  saveMs,
  totalMs,
  status,
}: {
  search: SearchResponse;
  attempts: AttemptTiming[];
  checkMs: number;
  saveMs: number;
  totalMs: number;
  status: CheckedReply["status"];
}) {
  const t = search.timings;
  const model =
    attempts.length === 0
      ? "model skipped (gate 1)"
      : attempts
          .map((a, i) => {
            const tokens = a.usage ? ` thinking=${a.usage.thoughtTokens} out=${a.usage.outputTokens} prompt=${a.usage.promptTokens}` : "";
            return `model#${i + 1}=${a.ms}ms${a.valid ? "" : " (invalid)"}${tokens}`;
          })
          .join(" ");
  console.log(
    `ask timing: embed=${t?.embedMs ?? "-"}ms search=${t?.searchMs ?? "-"}ms ${model} check=${checkMs}ms save=${saveMs}ms total=${totalMs}ms → ${status}`,
  );
}

// Step 12g: the question, the reply and its citations in one transaction.
// clock_timestamp() (not now(), the transaction's start time) so the reply is
// always ordered after the question.
async function save({
  userId,
  conversationId,
  question,
  documentIds,
  checked,
  model,
}: {
  userId: string;
  conversationId: string;
  question: string;
  documentIds?: string[];
  checked: CheckedReply;
  model: string | null;
}): Promise<AskResult> {
  return db.transaction(async (tx) => {
    const [userMsg] = await tx
      .insert(messages)
      .values({
        conversationId,
        userId,
        role: "user",
        content: question,
        documentIds: documentIds ?? null,
        createdAt: sql`clock_timestamp()`,
      })
      .returning({ id: messages.id });
    const [reply] = await tx
      .insert(messages)
      .values({
        conversationId,
        userId,
        role: "assistant",
        content: checked.answer,
        status: checked.status,
        model,
        createdAt: sql`clock_timestamp()`,
      })
      .returning({ id: messages.id, createdAt: messages.createdAt });
    if (checked.citations.length > 0) {
      await tx.insert(messageCitations).values(
        checked.citations.map((c, i) => ({ messageId: reply!.id, chunkId: c.chunkId, userId, quote: c.quote, position: i + 1 })),
      );
    }
    // The first question names the conversation.
    await tx
      .update(conversations)
      .set({ title: question.slice(0, TITLE_MAX_CHARS) })
      .where(and(eq(conversations.id, conversationId), eq(conversations.userId, userId), eq(conversations.title, DEFAULT_TITLE)));

    return {
      userMessageId: userMsg!.id,
      searchedIn: null,
      message: {
        id: reply!.id,
        role: "assistant",
        content: checked.answer,
        status: checked.status,
        model,
        createdAt: reply!.createdAt,
        citations: checked.citations,
      },
    };
  });
}
