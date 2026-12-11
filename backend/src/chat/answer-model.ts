import { FinishReason, ThinkingLevel } from "@google/genai";
import { z } from "zod";
import { env } from "../env.js";
import { HttpError } from "../errors.js";
import { BLOCKED, gemini } from "../ingest/gemini.js";

// Step 12d: the answer model and its structured output. The server, not the
// model's formatting, decides what counts as an answer: the reply must parse
// as JSON and match this schema, then pass Gate 3.

export const CHAT_MODEL = env.GEMINI_CHAT_MODEL ?? env.GEMINI_MODEL;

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
export type AnswerModel = (system: string, prompt: string) => Promise<{ text: string; model: string }>;

export const geminiAnswerModel: AnswerModel = async (system, prompt) => {
  const res = await gemini().models.generateContent({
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
  const reason = res.candidates?.[0]?.finishReason;
  if (res.promptFeedback?.blockReason || (reason && BLOCKED.has(reason)) || reason === FinishReason.MAX_TOKENS) {
    return { text: "", model: CHAT_MODEL };
  }
  return { text: res.text ?? "", model: CHAT_MODEL };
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

// Calls the model and parses its reply, retrying once on invalid output.
// `reply` is null when both attempts were invalid (the caller refuses).
// A model error is logged and becomes a 503 with no details for the client.
export async function getStructuredAnswer(
  model: AnswerModel,
  system: string,
  prompt: string,
): Promise<{ reply: ModelReply | null; model: string | null }> {
  let modelName: string | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let out: { text: string; model: string };
    try {
      out = await model(system, prompt);
    } catch (err) {
      console.error("chat model call failed:", err);
      throw new HttpError(503, "Chat is temporarily unavailable");
    }
    modelName = out.model;
    const reply = parseReply(out.text);
    if (reply) return { reply, model: modelName };
    console.warn(`chat model returned invalid output (attempt ${attempt} of ${MAX_ATTEMPTS})`);
  }
  return { reply: null, model: modelName };
}
