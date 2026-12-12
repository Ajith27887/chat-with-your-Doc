import "dotenv/config";
import { fileURLToPath } from "node:url";
import { z } from "zod";

// backend/uploads, whether running from src/ (tsx) or dist/.
const defaultUploadDir = fileURLToPath(new URL("../uploads", import.meta.url));

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  FRONTEND_URL: z.url().default("http://localhost:3000"),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(1),
  // OAuth client ID from Google Cloud. Optional so scripts and the dev server
  // start without it; POST /auth/google returns 503 until it is set.
  GOOGLE_CLIENT_ID: z.string().optional(),
  // Google AI Studio key: the one AI key, for reading PDFs, summaries and
  // embeddings. Optional so the server starts without it; processing a
  // document fails with a clear reason until it's set.
  GEMINI_API_KEY: z.string().optional(),
  // One model per task, so each task uses its own free-tier daily quota (see
  // README, "AI models and limits").
  // The model that reads PDFs and writes summaries. Unset: GEMINI_MODEL, then
  // gemini-3.8-flash.
  GEMINI_PARSE_MODEL: z.string().min(1).optional(),
  // The model that answers chat questions. A Flash-Lite model: it answered
  // the sample questions in 0.6–1.4 s with valid citations, where Flash took
  // about a minute (README, "AI models and limits").
  GEMINI_CHAT_MODEL: z.string().min(1).default("gemini-3.5-flash-lite"),
  // Older name for the parse model, still read when GEMINI_PARSE_MODEL is unset.
  GEMINI_MODEL: z.string().min(1).optional(),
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
  GEMINI_PARSE_MODEL: parsed.data.GEMINI_PARSE_MODEL ?? parsed.data.GEMINI_MODEL ?? "gemini-3.8-flash",
};
