-- Modify "conversations" table
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_private_locked_is_private" CHECK ((NOT private_locked) OR (visibility = 'private'::text)), ADD COLUMN "private_locked" boolean NOT NULL DEFAULT false;
