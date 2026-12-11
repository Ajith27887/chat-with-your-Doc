CREATE TYPE "public"."chunk_kind" AS ENUM('text', 'table');--> statement-breakpoint
CREATE TABLE "chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"chunk_index" integer NOT NULL,
	"kind" "chunk_kind" DEFAULT 'text' NOT NULL,
	"section_title" text,
	"page_start" integer,
	"page_end" integer,
	"content" text NOT NULL,
	"embedding" vector(768) NOT NULL,
	"tsv" "tsvector" GENERATED ALWAYS AS (to_tsvector('english', content)) STORED NOT NULL,
	CONSTRAINT "chunks_version_id_chunk_index_unique" UNIQUE("version_id","chunk_index"),
	CONSTRAINT "chunks_chunk_index_nonnegative" CHECK ("chunks"."chunk_index" >= 0),
	CONSTRAINT "chunks_page_range" CHECK (("chunks"."page_start" IS NULL AND "chunks"."page_end" IS NULL) OR ("chunks"."page_start" >= 1 AND "chunks"."page_end" >= "chunks"."page_start"))
);
--> statement-breakpoint
ALTER TABLE "chunks" ADD CONSTRAINT "chunks_version_fk" FOREIGN KEY ("version_id","user_id") REFERENCES "public"."document_versions"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chunks_user_id_idx" ON "chunks" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "chunks_embedding_hnsw_idx" ON "chunks" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "chunks_tsv_gin_idx" ON "chunks" USING gin ("tsv");