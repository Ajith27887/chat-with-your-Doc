import { vector } from "drizzle-orm/pg-core";
import { EMBEDDING_DIM } from "../embeddings/config.js";

// Embedding column sized from EMBEDDING_DIM. Use this for every vector column
// so the table always matches what the embedding calls return.
export const embeddingColumn = (name = "embedding") =>
  vector(name, { dimensions: EMBEDDING_DIM });
