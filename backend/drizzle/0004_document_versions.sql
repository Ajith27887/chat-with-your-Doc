CREATE TYPE "public"."document_version_status" AS ENUM('processing', 'ready', 'failed');--> statement-breakpoint
CREATE TYPE "public"."parse_method" AS ENUM('llm', 'text');--> statement-breakpoint
CREATE TABLE "document_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"document_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"version_number" integer NOT NULL,
	"file_path" text NOT NULL,
	"content_sha256" text NOT NULL,
	"status" "document_version_status" DEFAULT 'processing' NOT NULL,
	"error" text,
	"is_active" boolean DEFAULT false NOT NULL,
	"summary" text,
	"page_count" integer,
	"parse_method" "parse_method",
	"embedding_model" text,
	"warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_versions_document_id_version_number_unique" UNIQUE("document_id","version_number"),
	CONSTRAINT "document_versions_id_user_id_unique" UNIQUE("id","user_id"),
	CONSTRAINT "document_versions_version_number_positive" CHECK ("document_versions"."version_number" > 0),
	CONSTRAINT "document_versions_active_is_ready" CHECK (NOT "document_versions"."is_active" OR "document_versions"."status" = 'ready'),
	CONSTRAINT "document_versions_sha256_hex" CHECK ("document_versions"."content_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "document_versions_page_count_nonnegative" CHECK ("document_versions"."page_count" IS NULL OR "document_versions"."page_count" >= 0),
	CONSTRAINT "document_versions_warnings_is_array" CHECK (jsonb_typeof("document_versions"."warnings") = 'array')
);
--> statement-breakpoint
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_document_fk" FOREIGN KEY ("document_id","user_id") REFERENCES "public"."documents"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "document_versions_one_active_per_document" ON "document_versions" USING btree ("document_id") WHERE "document_versions"."is_active";--> statement-breakpoint
CREATE INDEX "document_versions_user_id_idx" ON "document_versions" USING btree ("user_id");