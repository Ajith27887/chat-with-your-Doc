import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uuid, vector } from "drizzle-orm/pg-core";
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

// A document is the logical file; each upload of it is a row in document_versions.
// Owned by exactly one user. No soft delete: deleting a document (or its user)
// removes the row for real.
export const documents = pgTable(
  "documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    mimeType: text("mime_type").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [index("documents_user_id_idx").on(t.userId)],
);
