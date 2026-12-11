import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { conversations, messageCitations, messages } from "../db/schema.js";
import { env } from "../env.js";
import { searchChunks, type SearchOptions, type SearchResponse } from "../search/retrieve.js";
import { type AnswerModel, geminiAnswerModel, getStructuredAnswer } from "./answer-model.js";
import { DEFAULT_TITLE, HISTORY_TURNS, RATE_LIMIT, REFUSAL, TITLE_MAX_CHARS } from "./config.js";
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
};

export const defaultChatDeps: ChatDeps = {
  search: (userId, question, opts) => searchChunks(userId, question, opts),
  model: geminiAnswerModel,
  minSimilarity: env.MIN_SIMILARITY,
  rateLimit: RATE_LIMIT.max,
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

export type AskResult = { userMessageId: string; message: AssistantMessage };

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
  const history = await loadHistory(userId, conversationId);

  // Search with the current question only. Joining it with the previous one
  // would let an off-topic question borrow the previous question's similarity
  // and slip past Gate 1. Earlier turns reach the model as <history> instead.
  progress("searching");
  const search = await deps.search(userId, question, { documentIds });

  let checked: CheckedReply;
  let model: string | null = null;
  if (!shouldAnswer(search, deps.minSimilarity)) {
    // Gate 1: weak evidence never reaches the model.
    checked = { status: "not_found", answer: REFUSAL, citations: [] };
  } else {
    progress("answering");
    const { prompt, refs } = buildPrompt({ chunks: search.results, history, question });
    const out = await getStructuredAnswer(deps.model, SYSTEM_PROMPT, prompt);
    model = out.model;
    progress("checking");
    checked = checkCitations(out.reply, refs);
  }

  return save({ userId, conversationId, question, checked, model });
}

// Step 12g: the question, the reply and its citations in one transaction.
// clock_timestamp() (not now(), the transaction's start time) so the reply is
// always ordered after the question.
async function save({
  userId,
  conversationId,
  question,
  checked,
  model,
}: {
  userId: string;
  conversationId: string;
  question: string;
  checked: CheckedReply;
  model: string | null;
}): Promise<AskResult> {
  return db.transaction(async (tx) => {
    const [userMsg] = await tx
      .insert(messages)
      .values({ conversationId, userId, role: "user", content: question, createdAt: sql`clock_timestamp()` })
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
