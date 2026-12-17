-- Modify "conversations" table
ALTER TABLE "conversations" ADD COLUMN "keep_awake_until" bigint NULL;
-- Modify "user_ui_settings" table
ALTER TABLE "user_ui_settings" ADD COLUMN "keep_awake_hours" integer[] NULL;
