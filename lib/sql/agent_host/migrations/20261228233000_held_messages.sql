-- Modify "conversation_author_clears" table
ALTER TABLE "conversation_author_clears" DROP CONSTRAINT "conversation_author_clears_via_check", ADD CONSTRAINT "conversation_author_clears_via_check" CHECK (via = ANY (ARRAY['ui'::text, 'agent'::text, 'held'::text, 'automated'::text]));
-- Create "held_messages" table
CREATE TABLE "held_messages" (
  "id" text NOT NULL,
  "conversation_id" text NOT NULL,
  "created_at" bigint NOT NULL,
  "text" text NOT NULL,
  "attachments" jsonb NOT NULL DEFAULT '{}',
  "source" text NULL,
  "provider" text NULL,
  "author_kind" text NOT NULL,
  "author" text NOT NULL,
  "sender_level" integer NULL,
  "state" text NOT NULL,
  "decided_at" bigint NULL,
  "decided_by" text NULL,
  PRIMARY KEY ("id"),
  CONSTRAINT "held_messages_author_kind_check" CHECK (author_kind = ANY (ARRAY['identity'::text, 'user'::text, 'unknown'::text])),
  CONSTRAINT "held_messages_state_check" CHECK (state = ANY (ARRAY['held'::text, 'approved'::text, 'untrusted'::text, 'dropped'::text, 'delivered'::text]))
);
-- Create index "held_messages_by_conversation" to table: "held_messages"
CREATE INDEX "held_messages_by_conversation" ON "held_messages" ("conversation_id", "created_at");
-- Create "user_privacy_settings" table
CREATE TABLE "user_privacy_settings" (
  "owner" text NOT NULL,
  "automated_senders" text NOT NULL,
  "updated_at" bigint NOT NULL,
  PRIMARY KEY ("owner"),
  CONSTRAINT "user_privacy_settings_automated_senders_check" CHECK (automated_senders = ANY (ARRAY['trust'::text, 'hold'::text, 'untrusted'::text, 'drop'::text]))
);
