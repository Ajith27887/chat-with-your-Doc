CREATE TABLE "app_instance" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"instance_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_instance_singleton" CHECK ("app_instance"."singleton")
);
--> statement-breakpoint
ALTER TABLE "document_versions" ADD COLUMN "parse_model" text;