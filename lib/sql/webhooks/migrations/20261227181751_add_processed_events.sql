-- Create "processed_events" table
CREATE TABLE "processed_events" (
  "source" character varying NOT NULL,
  "event_id" character varying NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("source", "event_id")
);
-- Create index "processed_events_created_at" to table: "processed_events"
CREATE INDEX "processed_events_created_at" ON "processed_events" ("created_at");
