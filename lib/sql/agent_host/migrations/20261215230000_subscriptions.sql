-- Create "conversation_notifications" table
CREATE TABLE "conversation_notifications" (
  "id" bigint NOT NULL GENERATED ALWAYS AS IDENTITY,
  "conversation_id" text NOT NULL,
  "subscription_id" text NULL,
  "event_id" bigint NULL,
  "topic" text NOT NULL,
  "source" text NOT NULL,
  "resource" text NOT NULL,
  "title" text NOT NULL,
  "body" text NOT NULL,
  "data" jsonb NOT NULL DEFAULT '{}',
  "authored_by" jsonb NULL,
  "delivery" text NOT NULL,
  "dedupe_key" text NULL,
  "created_at" bigint NOT NULL,
  "delivered_at" bigint NULL,
  "seen_at" bigint NULL,
  PRIMARY KEY ("id"),
  CONSTRAINT "conversation_notifications_delivery_check" CHECK (delivery = ANY (ARRAY['wake'::text, 'inbox'::text]))
);
-- Create index "conversation_notifications_by_conv" to table: "conversation_notifications"
CREATE INDEX "conversation_notifications_by_conv" ON "conversation_notifications" ("conversation_id", "id" DESC);
-- Create index "conversation_notifications_dedupe" to table: "conversation_notifications"
CREATE UNIQUE INDEX "conversation_notifications_dedupe" ON "conversation_notifications" ("conversation_id", "dedupe_key");
-- Create index "conversation_notifications_undelivered" to table: "conversation_notifications"
CREATE INDEX "conversation_notifications_undelivered" ON "conversation_notifications" ("conversation_id", "id") WHERE (delivered_at IS NULL);
-- Create "conversation_subscriptions" table
CREATE TABLE "conversation_subscriptions" (
  "id" text NOT NULL,
  "conversation_id" text NOT NULL,
  "topic" text NOT NULL,
  "resource" text NOT NULL,
  "kind" text NOT NULL,
  "filter" jsonb NOT NULL DEFAULT '{}',
  "delivery" text NOT NULL,
  "once" boolean NOT NULL DEFAULT false,
  "created_by" text NOT NULL,
  "created_at" bigint NOT NULL,
  "expires_at" bigint NULL,
  "deadline_at" bigint NULL,
  PRIMARY KEY ("id"),
  CONSTRAINT "conversation_subscriptions_created_by_check" CHECK (created_by = ANY (ARRAY['agent'::text, 'implicit'::text])),
  CONSTRAINT "conversation_subscriptions_delivery_check" CHECK (delivery = ANY (ARRAY['wake'::text, 'inbox'::text, 'off'::text])),
  CONSTRAINT "conversation_subscriptions_kind_check" CHECK (kind = ANY (ARRAY['linked'::text, 'scope'::text]))
);
-- Create index "conversation_subscriptions_by_resource" to table: "conversation_subscriptions"
CREATE INDEX "conversation_subscriptions_by_resource" ON "conversation_subscriptions" ("resource");
-- Create index "conversation_subscriptions_deadlines" to table: "conversation_subscriptions"
CREATE INDEX "conversation_subscriptions_deadlines" ON "conversation_subscriptions" ("deadline_at") WHERE (deadline_at IS NOT NULL);
-- Create index "conversation_subscriptions_key" to table: "conversation_subscriptions"
CREATE UNIQUE INDEX "conversation_subscriptions_key" ON "conversation_subscriptions" ("conversation_id", "topic", "resource", "filter");
-- Create "event_queue" table
CREATE TABLE "event_queue" (
  "id" bigint NOT NULL GENERATED ALWAYS AS IDENTITY,
  "topic" text NOT NULL,
  "source" text NOT NULL,
  "resource" text NOT NULL,
  "scopes" text[] NOT NULL,
  "conversation_id" text NULL,
  "linked" text[] NOT NULL,
  "title" text NOT NULL,
  "body" text NOT NULL,
  "data" jsonb NOT NULL DEFAULT '{}',
  "authored_by" jsonb NULL,
  "dedupe_key" text NULL,
  "created_at" bigint NOT NULL,
  "matched_at" bigint NULL,
  PRIMARY KEY ("id")
);
-- Create index "event_queue_by_created" to table: "event_queue"
CREATE INDEX "event_queue_by_created" ON "event_queue" ("created_at");
-- Create index "event_queue_by_scope" to table: "event_queue"
CREATE INDEX "event_queue_by_scope" ON "event_queue" USING gin ("scopes");
-- Create index "event_queue_dedupe" to table: "event_queue"
CREATE UNIQUE INDEX "event_queue_dedupe" ON "event_queue" ("dedupe_key");
-- Create index "event_queue_unmatched" to table: "event_queue"
CREATE INDEX "event_queue_unmatched" ON "event_queue" ("id") WHERE (matched_at IS NULL);

-- The router LISTENs here to claim a host for a hostless conversation; payload is the id.
-- Hand-written: Atlas Community does not diff triggers (see schema.sql).
CREATE FUNCTION "conversation_notification_wake_notify"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('conversation_notification_wake', NEW.conversation_id);
  RETURN NULL;
END;
$$;

CREATE TRIGGER "conversation_notification_wake_ins" AFTER INSERT ON "conversation_notifications"
  FOR EACH ROW WHEN (NEW."delivery" = 'wake') EXECUTE FUNCTION "conversation_notification_wake_notify"();
