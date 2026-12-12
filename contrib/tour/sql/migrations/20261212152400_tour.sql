-- Create "tour_progress" table
CREATE TABLE "tour_progress" (
  "user_id" character varying NOT NULL,
  "step_id" character varying NOT NULL,
  "status" character varying NOT NULL,
  "at" character varying NOT NULL,
  PRIMARY KEY ("user_id", "step_id")
);
-- Create "tour_users" table
CREATE TABLE "tour_users" (
  "user_id" character varying NOT NULL,
  "conversation_id" character varying NULL,
  "dismissed_at" character varying NULL,
  "created_at" character varying NOT NULL,
  PRIMARY KEY ("user_id")
);
