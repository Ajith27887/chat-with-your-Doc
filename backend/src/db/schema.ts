import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";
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
  (t) => [
    index("documents_user_id_idx").on(t.userId),
    // Target of document_versions' (document_id, user_id) FK, so a version's
    // user_id always matches its document's owner.
    unique("documents_id_user_id_unique").on(t.id, t.userId),
  ],
);

export const documentVersionStatus = pgEnum("document_version_status", [
  "processing",
  "ready",
  "failed",
]);

// How the file's text was extracted: by an LLM reading the pages, or from the
// file's own text layer.
export const parseMethod = pgEnum("parse_method", ["llm", "text"]);

// One upload of a document. At most one version per document is active (the
// partial unique index), and only a ready version can be active (the check).
// To switch versions, in one transaction: set the old one's is_active = false,
// then the new one's is_active = true. The index can't be deferred, so the
// order matters. A failed upload never touches the active version.
export const documentVersions = pgTable(
  "document_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    documentId: uuid("document_id").notNull(),
    // Same as the document's owner (enforced by the composite FK below).
    // Stored here so chunks can reference (id, user_id).
    userId: uuid("user_id").notNull(),
    // 1, 2, 3… per document; shown in citations.
    versionNumber: integer("version_number").notNull(),
    filePath: text("file_path").notNull(),
    contentSha256: text("content_sha256").notNull(),
    status: documentVersionStatus("status").notNull().default("processing"),
    error: text("error"),
    isActive: boolean("is_active").notNull().default(false),
    summary: text("summary"),
    pageCount: integer("page_count"),
    parseMethod: parseMethod("parse_method"),
    embeddingModel: text("embedding_model"),
    // Shown to the user before they rely on the file, e.g. "text looks like
    // instructions to an AI", "pages 4–6 failed to parse".
    warnings: jsonb("warnings").$type<string[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "document_versions_document_fk",
      columns: [t.documentId, t.userId],
      foreignColumns: [documents.id, documents.userId],
    }).onDelete("cascade"),
    unique("document_versions_document_id_version_number_unique").on(
      t.documentId,
      t.versionNumber,
    ),
    // Target of 4f's (version_id, user_id) FK.
    unique("document_versions_id_user_id_unique").on(t.id, t.userId),
    uniqueIndex("document_versions_one_active_per_document")
      .on(t.documentId)
      .where(sql`${t.isActive}`),
    index("document_versions_user_id_idx").on(t.userId),
    check("document_versions_version_number_positive", sql`${t.versionNumber} > 0`),
    check("document_versions_active_is_ready", sql`NOT ${t.isActive} OR ${t.status} = 'ready'`),
    check("document_versions_sha256_hex", sql`${t.contentSha256} ~ '^[0-9a-f]{64}$'`),
    check(
      "document_versions_page_count_nonnegative",
      sql`${t.pageCount} IS NULL OR ${t.pageCount} >= 0`,
    ),
    check(
      "document_versions_warnings_is_array",
      sql`jsonb_typeof(${t.warnings}) = 'array'`,
    ),
  ],
);
