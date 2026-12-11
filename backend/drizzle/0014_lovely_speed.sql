ALTER TABLE "message_citations" ADD COLUMN "quote" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "status" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "model" text;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_status_valid" CHECK ("messages"."status" IS NULL OR "messages"."status" IN ('answered', 'not_found'));