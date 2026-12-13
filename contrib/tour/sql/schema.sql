-- contrib_tour database — declarative end-state schema (SOURCE OF TRUTH).
--
-- This contrib's OWN database (`contribs.tour.db`), owned by the broker's role
-- because the store runs inside the broker. Atlas writes ./migrations from this
-- file (`just db-migrate tour`). The row models in scooter_contrib_tour/store.py
-- mirror it, and tests/test_db.py holds them together.

-- One row per user and step the user finished or skipped; `status` is 'done' or 'skipped'.
CREATE TABLE "tour_progress" (
  "user_id" character varying NOT NULL,
  "step_id" character varying NOT NULL,
  "status"  character varying NOT NULL,
  "at"      character varying NOT NULL,
  PRIMARY KEY ("user_id", "step_id")
);

-- Each user's "Getting started" conversation, whether they dismissed the checklist,
-- whether they were an admin when their browser last read the tour (the agent's tools can't tell),
-- and whether that conversation is a rehearsal, where nothing the tour does is saved.
CREATE TABLE "tour_users" (
  "user_id"         character varying NOT NULL,
  "conversation_id" character varying NULL,
  "dismissed_at"    character varying NULL,
  "created_at"      character varying NOT NULL,
  "admin"           boolean NOT NULL DEFAULT false,
  "rehearsal"       boolean NOT NULL DEFAULT false,
  PRIMARY KEY ("user_id")
);
