-- Modify "conversation_notifications" table
ALTER TABLE "conversation_notifications" ADD COLUMN "claimed_until" bigint NULL;
