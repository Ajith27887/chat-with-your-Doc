import { Router, type Response } from "express";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { requireAuth } from "../auth/require-auth.js";
import { db } from "../db/client.js";
import { conversations, messages } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { validateDocumentIds } from "../search/filter.js";
import { normalizeQuestion } from "../search/retrieve.js";
import { DEFAULT_TITLE, RATE_LIMIT, TITLE_MAX_CHARS } from "./config.js";
import { RateLimiter } from "./rate-limit.js";
import { classifyWarnings } from "../documents/warnings.js";
import { ask, type ChatDeps, defaultChatDeps, documentTitles, searchedIn } from "./service.js";

// Step 12a: conversations and questions. Every route needs a session, and
// every lookup filters by user_id: someone else's conversation is a 404, the
// same as one that doesn't exist.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const createBody = z.object({ title: z.string().trim().min(1).max(TITLE_MAX_CHARS).optional() });
const askBody = z.object({
  question: z.string(),
  documentIds: z.array(z.string()).max(100).optional(),
});

async function findConversation(userId: string, id: string) {
  if (!UUID.test(id)) throw new HttpError(404, "Conversation not found");
  const [conv] = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.id, id.toLowerCase()), eq(conversations.userId, userId)));
  if (!conv) throw new HttpError(404, "Conversation not found");
  return conv;
}

// Server-Sent Events.
function openStream(res: Response) {
  res.status(200).set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    // Don't let a proxy buffer the progress events.
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  return (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
}

export function createChatRouter(overrides: Partial<ChatDeps> = {}) {
  const deps: ChatDeps = { ...defaultChatDeps, ...overrides };
  const limiter = new RateLimiter(deps.rateLimit, RATE_LIMIT.windowMs);
  const router = Router();

  router.use(requireAuth);

  // Step 13d: one cited chunk, for the citation panel. Filtered by user_id, so
  // another user's chunk is a 404, the same as a deleted one. isActive says
  // whether the cited version still answers questions; activeVersionNumber is
  // the one that does now (null if none is ready).
  router.get("/citations/:chunkId", async (req, res) => {
    const userId = req.user!.id;
    const id = req.params.chunkId;
    if (!UUID.test(id)) throw new HttpError(404, "Source not found");
    const [row] = (
      await db.execute(sql`
        SELECT c.id, c.kind, c.content, c.section_title, c.page_start, c.page_end,
               v.version_number, v.is_active, v.warnings,
               d.id AS document_id, d.title AS document_title,
               (SELECT a.version_number FROM document_versions a
                 WHERE a.document_id = d.id AND a.user_id = ${userId} AND a.is_active) AS active_version_number
        FROM chunks c
        JOIN document_versions v ON v.id = c.version_id AND v.user_id = c.user_id
        JOIN documents d ON d.id = v.document_id AND d.user_id = c.user_id
        WHERE c.id = ${id.toLowerCase()} AND c.user_id = ${userId}
      `)
    ).rows;
    if (!row) throw new HttpError(404, "Source not found");
    res.json({
      chunkId: row.id,
      kind: row.kind,
      content: row.content,
      sectionTitle: row.section_title,
      pageStart: row.page_start,
      pageEnd: row.page_end,
      documentId: row.document_id,
      documentTitle: row.document_title,
      versionNumber: row.version_number,
      isActive: row.is_active,
      activeVersionNumber: row.active_version_number ?? null,
      warnings: classifyWarnings((row.warnings as string[] | null) ?? []),
    });
  });

  router.post("/", async (req, res) => {
    const { title } = createBody.parse(req.body ?? {});
    const [conv] = await db
      .insert(conversations)
      .values({ userId: req.user!.id, title: title ?? DEFAULT_TITLE })
      .returning({ id: conversations.id, title: conversations.title, createdAt: conversations.createdAt });
    res.status(201).json(conv);
  });

  router.get("/", async (req, res) => {
    const rows = await db
      .select({ id: conversations.id, title: conversations.title, createdAt: conversations.createdAt })
      .from(conversations)
      .where(eq(conversations.userId, req.user!.id))
      .orderBy(desc(conversations.createdAt), desc(conversations.id));
    res.json({ conversations: rows });
  });

  router.get("/:id/messages", async (req, res) => {
    const userId = req.user!.id;
    const conv = await findConversation(userId, req.params.id);
    const rows = await db
      .select({
        id: messages.id,
        role: messages.role,
        content: messages.content,
        status: messages.status,
        model: messages.model,
        documentIds: messages.documentIds,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(and(eq(messages.conversationId, conv.id), eq(messages.userId, userId)))
      .orderBy(asc(messages.createdAt), asc(messages.id));

    // Citations with their source, read from the chunk (so a deleted document
    // simply has no citation rows left).
    const ids = rows.filter((m) => m.role === "assistant").map((m) => m.id);
    const cites =
      ids.length === 0
        ? []
        : (
            await db.execute(sql`
              SELECT mc.message_id, mc.chunk_id, mc.quote, c.page_start, c.page_end,
                     v.version_number, d.id AS document_id, d.title AS document_title
              FROM message_citations mc
              JOIN chunks c ON c.id = mc.chunk_id AND c.user_id = mc.user_id
              JOIN document_versions v ON v.id = c.version_id
              JOIN documents d ON d.id = v.document_id
              WHERE mc.user_id = ${userId}
                AND mc.message_id = ANY(${`{${ids.join(",")}}`}::uuid[])
              ORDER BY mc.message_id, mc.position
            `)
          ).rows;
    const byMessage = new Map<string, unknown[]>();
    for (const c of cites) {
      const list = byMessage.get(c.message_id as string) ?? [];
      list.push({
        chunkId: c.chunk_id,
        quote: c.quote,
        documentId: c.document_id,
        documentTitle: c.document_title,
        versionNumber: c.version_number,
        pageStart: c.page_start,
        pageEnd: c.page_end,
      });
      byMessage.set(c.message_id as string, list);
    }
    const titles = await documentTitles(userId, rows.flatMap((m) => m.documentIds ?? []));
    res.json({
      messages: rows.map(({ documentIds, ...m }) => ({
        ...m,
        // User messages: the documents the question was limited to (null = all).
        ...(m.role === "user" ? { searchedIn: searchedIn(documentIds, titles) } : {}),
        citations: byMessage.get(m.id) ?? [],
      })),
    });
  });

  // Ask a question. Everything that can be refused with a status code (rate
  // limit, bad input, unknown conversation) is checked before the stream
  // opens. After that, the result is sent as events: progress (searching →
  // answering → checking), then one final answer or refused event, which
  // carries the checked answer. A failure after the stream opened is sent as
  // an error event with its status (503 when Gemini is unavailable).
  router.post("/:id/messages", async (req, res) => {
    const userId = req.user!.id;
    limiter.hit(userId);
    const body = askBody.parse(req.body ?? {});
    const question = normalizeQuestion(body.question);
    const documentIds = body.documentIds === undefined ? undefined : validateDocumentIds(body.documentIds);
    const conv = await findConversation(userId, req.params.id);

    const send = openStream(res);
    try {
      const result = await ask({
        userId,
        conversationId: conv.id,
        question,
        documentIds,
        deps,
        progress: (stage) => send("progress", { stage }),
      });
      send(result.message.status === "answered" ? "answer" : "refused", result);
    } catch (err) {
      if (err instanceof HttpError) {
        // `code` (e.g. ai_daily_limit) lets the page show a specific message.
        const code = (err.details as { code?: unknown } | undefined)?.code;
        send("error", { status: err.status, message: err.message, ...(typeof code === "string" ? { code } : {}) });
      } else {
        console.error("ask failed:", err);
        send("error", { status: 500, message: "Internal server error" });
      }
    }
    res.end();
  });

  router.delete("/:id", async (req, res) => {
    const conv = await findConversation(req.user!.id, req.params.id);
    await db.delete(conversations).where(and(eq(conversations.id, conv.id), eq(conversations.userId, req.user!.id)));
    res.status(204).end();
  });

  return router;
}

