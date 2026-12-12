// Embedding settings shared by the schema, ingestion and retrieval.
// Keep this file free of runtime imports (env, db, SDKs): drizzle-kit loads it
// through src/db/schema.ts.

export const EMBEDDING_MODEL = "gemini-embedding-2";

// gemini-embedding-2 returns 3072 dims by default; outputDimensionality accepts
// 128–3072 (Google recommends 768, 1536 or 3072). pgvector's HNSW index on
// `vector` supports at most 2000 dims, so we use 768. Reduced sizes come back
// already normalized, so cosine search needs no extra step.
// Changing this requires a schema migration and re-embedding every chunk.
export const EMBEDDING_DIM = 768;

// Pass as `config` in every embedContent call so the size always matches the column.
export const EMBEDDING_CONFIG = { outputDimensionality: EMBEDDING_DIM } as const;

// Max input per text, in tokens.
export const EMBEDDING_MAX_INPUT_TOKENS = 8192;

// gemini-embedding-2 has no taskType setting; the task is given as a text prefix.
export function formatDocumentForEmbedding(title: string, chunk: string): string {
  return `title: ${title} | text: ${chunk}`;
}

export function formatQueryForEmbedding(question: string): string {
  return `task: search result | query: ${question}`;
}

// Ingestion embeds at a steady pace under the free tier's per-minute limits
// (100 requests and 30K tokens a minute; each text seems to count as one
// request, even inside a batch), instead of firing batches and waiting for
// 429s. The margin leaves room for question embeddings, which aren't paced so
// chat never waits behind an upload. Tokens are estimated as chars / 3, not
// the usual / 4 for prose: financial tables (numbers, pipes, short labels)
// use more tokens per character, and ingestion once reached 36.9K a minute.
// The pacer lives in memory, so each process has its own (README).
export const EMBEDDING_PACE = {
  textsPerMinute: 80,
  tokensPerMinute: 22_000,
  charsPerToken: 3,
  // Texts per API call while paced.
  batchSize: 10,
} as const;
