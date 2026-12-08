-- Modify "conversations" table
ALTER TABLE "conversations" ADD COLUMN "last_web_activity_at" bigint NULL, ADD COLUMN "last_web_service" text NULL;
