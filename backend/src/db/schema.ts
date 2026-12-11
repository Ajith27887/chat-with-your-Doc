import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp, uuid, vector } from "drizzle-orm/pg-core";
import { EMBEDDING_DIM } from "../embeddings/config.js";

// Embedding column sized from EMBEDDING_DIM. Use this for every vector column
// so the table always matches what the embedding calls return.
export const embeddingColumn = (name = "embedding") =>
  vector(name, { dimensions: EMBEDDING_DIM });

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Lowercase the email before inserting; the check rejects anything else,
    // so the unique constraint is effectively case-insensitive.
    email: text("email").notNull().unique(),
    passwordHash: text("password_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("users_email_lowercase", sql`${t.email} = lower(${t.email})`)],
);
