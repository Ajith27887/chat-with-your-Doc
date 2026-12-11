DROP INDEX "chunks_user_id_idx";--> statement-breakpoint
CREATE INDEX "chunks_user_id_version_id_idx" ON "chunks" USING btree ("user_id","version_id");