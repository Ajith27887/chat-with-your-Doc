import type { ChatMessage, SearchedIn } from "./api";

// Asks a question and reads the Server-Sent Events from the response body.
// The browser's EventSource can only GET, so this uses fetch (POST) and parses
// the stream itself. It resolves only with the server's final event: the UI
// never shows an answer the server didn't send.

const API_URL = process.env.NEXT_PUBLIC_API_URL;
// The server finishes every question within 75 s (CHAT_DEADLINE_MS), so this
// only fires if the server or the network stops responding.
const TIMEOUT_MS = 90_000;

export type Stage = "searching" | "answering" | "checking";

export type AskResult = {
  userMessageId: string;
  searchedIn: SearchedIn;
  message: ChatMessage;
};

export const GENERIC_ERROR = "Something went wrong, please try again";

// Shown for the server's error codes when the AI provider's quota stops a
// question (backend/src/gemini-errors.ts), so it isn't mistaken for a bug.
const CODE_MESSAGES: Record<string, string> = {
  ai_daily_limit: "The AI provider's daily limit has been reached. Try again later or use an API key with higher limits.",
  ai_rate_limited: "The AI provider is rate-limiting requests right now. Wait a minute and try again.",
};

export class AskError extends Error {
  constructor(
    // The HTTP status of a refusal sent before the stream opened; 0 for a
    // failure during or after it.
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "AskError";
  }
}

type ErrorBody = { error?: { message?: string; details?: unknown } } | null;

// A plain JSON error, sent before the stream opened.
async function refusal(res: Response): Promise<AskError> {
  const body = (await res.json().catch(() => null)) as ErrorBody;
  switch (res.status) {
    case 401:
      return new AskError(401, "Signed out");
    case 429:
      return new AskError(429, "Too many questions, wait a moment");
    case 404:
      return new AskError(404, "Conversation not found");
    case 400: {
      // A ZodError's first issue says more than "Validation failed".
      const issues = body?.error?.details;
      const first = Array.isArray(issues) ? (issues[0] as { message?: unknown } | undefined) : undefined;
      const detail = typeof first?.message === "string" ? first.message : null;
      const message = body?.error?.message ?? "Invalid question";
      return new AskError(400, detail ? `${message}: ${detail}` : message);
    }
    default:
      return new AskError(res.status, GENERIC_ERROR);
  }
}

// One "event: x\ndata: {...}" block.
function parseBlock(block: string): { event: string; data: unknown } | null {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  if (data.length === 0) return null;
  try {
    return { event, data: JSON.parse(data.join("\n")) };
  } catch {
    return null;
  }
}

export async function askQuestion(
  conversationId: string,
  question: string,
  documentIds: string[] | undefined,
  onProgress: (stage: Stage) => void,
): Promise<AskResult> {
  if (!API_URL) throw new AskError(0, "NEXT_PUBLIC_API_URL is not set (see frontend/.env.local)");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    let res: Response;
    try {
      res = await fetch(`${API_URL}/conversations/${encodeURIComponent(conversationId)}/messages`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify(documentIds ? { question, documentIds } : { question }),
        signal: controller.signal,
      });
    } catch {
      throw new AskError(0, GENERIC_ERROR);
    }
    if (!res.ok) throw await refusal(res);
    if (!res.body) throw new AskError(0, GENERIC_ERROR);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        // A dropped connection or the timeout.
        throw new AskError(0, GENERIC_ERROR);
      }
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n?/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const parsed = parseBlock(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
        if (!parsed) continue;
        if (parsed.event === "progress") {
          const stage = (parsed.data as { stage?: Stage }).stage;
          if (stage) onProgress(stage);
        } else if (parsed.event === "answer" || parsed.event === "refused") {
          void reader.cancel().catch(() => {});
          return parsed.data as AskResult;
        } else if (parsed.event === "error") {
          const code = (parsed.data as { code?: unknown } | null)?.code;
          throw new AskError(0, (typeof code === "string" && CODE_MESSAGES[code]) || GENERIC_ERROR);
        }
      }
    }
    // The stream ended without a final event.
    throw new AskError(0, GENERIC_ERROR);
  } finally {
    clearTimeout(timer);
  }
}
