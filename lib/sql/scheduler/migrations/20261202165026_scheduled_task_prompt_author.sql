-- Modify "scheduled_tasks" table
ALTER TABLE "scheduled_tasks" ADD COLUMN "prompt_author" character varying NOT NULL DEFAULT 'owner';
