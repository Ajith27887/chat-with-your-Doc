import "dotenv/config";
import { fileURLToPath } from "node:url";
import { z } from "zod";

// backend/uploads, whether running from src/ (tsx) or dist/.
const defaultUploadDir = fileURLToPath(new URL("../uploads", import.meta.url));

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  // Whether the session cookie gets the Secure flag. Defaults to true in
  // production; set "false" only when serving over plain http (the Docker
  // setup on http://localhost).
  COOKIE_SECURE: z.enum(["true", "false"]).optional(),
  PORT: z.coerce.number().int().positive().default(4000),
  FRONTEND_URL: z.url().default("http://localhost:3000"),
  DATABASE_URL: z.string().min(1),
  // Signs session cookies. "change-me" is the value published in
  // .env.example, so cookies signed with it could be forged by anyone.
  // A short secret can be guessed, so require 32+ characters. The
  // example-value check aborts first so "change-me" gets only its own message.
  JWT_SECRET: z
    .string()
    .refine((v) => v !== "change-me", {
      message: "JWT_SECRET is still the example value. Generate one with: openssl rand -hex 32",
      abort: true,
    })
    .min(32, "JWT_SECRET must be at least 32 characters. Generate one with: openssl rand -hex 32"),
  // OAuth client ID from Google Cloud. Optional so scripts and the dev server
  // start without it; POST /auth/google returns 503 until it is set.
  GOOGLE_CLIENT_ID: z.string().optional(),
  // Google AI Studio key: the one AI key, for reading PDFs, summaries and
  // embeddings. Optional so the server starts without it; processing a
  // document fails with a clear reason until it's set.
  GEMINI_API_KEY: z.string().optional(),
  // One model per task, so each task uses its own free-tier daily quota (see
  // README, "AI models and limits").
  // The model that reads PDFs and writes summaries. A Flash-Lite model (500
  // requests a day on the free tier, against 3.8 Flash's 20) that is not the
  // chat model, so uploads never use up chat's quota. On the SEC tables test it
  // kept every number, header and footnote (README, "AI models and limits").
  // For harder documents set it to gemini-3.8-flash (20 a day).
  GEMINI_PARSE_MODEL: z.string().min(1).default("gemini-3.1-flash-lite"),
  // The model that answers chat questions. A Flash-Lite model: it answered
  // the sample questions in 0.6–1.4 s with valid citations, where Flash took
  // about a minute (README, "AI models and limits").
  GEMINI_CHAT_MODEL: z.string().min(1).default("gemini-3.5-flash-lite"),
  // No longer used (it was the parse model). Read only to warn at startup.
  GEMINI_MODEL: z.string().optional(),
  // Prepended to every pg-boss queue name. The test launcher sets it so test
  // jobs can never be picked up by a dev worker.
  QUEUE_PREFIX: z.string().regex(/^[a-z0-9-]*$/).default(""),
  // Step 12's refusal threshold on bestSimilarity (cosine, 0–1). 0.6 is a
  // starting point between the measured on-topic (0.70–0.78) and off-topic
  // (0.52–0.54) scores on the 3-page sample (see README, "Retrieval"); confirm
  // it on a large document, where off-topic scores run higher.
  MIN_SIMILARITY: z.coerce.number().min(0).max(1).default(0.6),
  // Where uploaded files are stored. Never served as static files.
  UPLOAD_DIR: z.string().min(1).default(defaultUploadDir),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:");
  for (const issue of parsed.error.issues) {
    console.error(`  ${issue.path.join(".")}: ${issue.message}`);
  }
  process.exit(1);
}

export const env = {
  ...parsed.data,
  COOKIE_SECURE: parsed.data.COOKIE_SECURE
    ? parsed.data.COOKIE_SECURE === "true"
    : parsed.data.NODE_ENV === "production",
};

// An old .env may still set GEMINI_MODEL, which once chose the parse model.
// Say it's ignored, so nobody thinks they're parsing with that model.
if (env.GEMINI_MODEL) {
  console.warn(`GEMINI_MODEL is no longer used; set GEMINI_PARSE_MODEL instead (now using ${env.GEMINI_PARSE_MODEL}).`);
}
