-- Create "user_hooks" table
CREATE TABLE "user_hooks" (
  "owner" text NOT NULL,
  "name" text NOT NULL,
  "description" text NOT NULL,
  "event" text NOT NULL,
  "matcher" text NOT NULL,
  "command" text NOT NULL,
  "timeout_sec" integer NOT NULL,
  "enabled" boolean NOT NULL DEFAULT true,
  "created_at" bigint NOT NULL,
  "updated_at" bigint NOT NULL,
  PRIMARY KEY ("owner", "name"),
  CONSTRAINT "user_hooks_event_check" CHECK (event = ANY (ARRAY['SessionStart'::text, 'UserPromptSubmit'::text, 'PreToolUse'::text, 'PostToolUse'::text, 'Stop'::text]))
);
