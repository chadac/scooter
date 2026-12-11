-- Modify "conversations" table
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_sealed_is_private" CHECK ((sealed_at IS NULL) OR (visibility = 'private'::text)), ADD COLUMN "sealed_at" bigint NULL, ADD COLUMN "sealed_reason" text NULL;

-- Push a seal to the sidebar even when the tree was already private. Replaces the function and
-- UPDATE trigger from 20261025172400.
CREATE OR REPLACE FUNCTION "conversations_notify"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  change_kind text := 'meta';
  went_private boolean := false;
BEGIN
  -- Every sidebar column except last_activity_at unchanged; an INSERT or DELETE is never 'activity'.
  IF TG_OP = 'UPDATE'
     AND OLD."title"          IS NOT DISTINCT FROM NEW."title"
     AND OLD."starred"        IS NOT DISTINCT FROM NEW."starred"
     AND OLD."user_titled"    IS NOT DISTINCT FROM NEW."user_titled"
     AND OLD."owner"          IS NOT DISTINCT FROM NEW."owner"
     AND OLD."phase"          IS NOT DISTINCT FROM NEW."phase"
     AND OLD."run_started_at" IS NOT DISTINCT FROM NEW."run_started_at"
     AND OLD."last_reply_at"  IS NOT DISTINCT FROM NEW."last_reply_at"
     AND OLD."visibility"     IS NOT DISTINCT FROM NEW."visibility"
     AND OLD."sealed_at"      IS NOT DISTINCT FROM NEW."sealed_at"
  THEN
    change_kind := 'activity';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."visibility" = 'shared' AND NEW."visibility" = 'private' THEN
    went_private := true;
  END IF;
  PERFORM pg_notify('conversations_changed',
    json_build_object('id', COALESCE(NEW.id, OLD.id),
                      'op', CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END,
                      'kind', change_kind,
                      -- NULL for an unowned conversation, which the router treats as it does an unowned upsert.
                      'owner', COALESCE(NEW.owner, OLD.owner),
                      -- A deleted row's visibility, like its owner, survives only here.
                      'visibility', COALESCE(NEW.visibility, OLD.visibility),
                      'went_private', went_private)::text);
  RETURN NULL; -- AFTER trigger: the return value is ignored.
END;
$$;

DROP TRIGGER IF EXISTS "conversations_notify_upd" ON "conversations";

CREATE TRIGGER "conversations_notify_upd" AFTER UPDATE ON "conversations"
  FOR EACH ROW WHEN (
    OLD."title"            IS DISTINCT FROM NEW."title"            OR
    OLD."starred"          IS DISTINCT FROM NEW."starred"          OR
    OLD."user_titled"      IS DISTINCT FROM NEW."user_titled"      OR
    OLD."owner"            IS DISTINCT FROM NEW."owner"            OR
    OLD."phase"            IS DISTINCT FROM NEW."phase"            OR
    OLD."run_started_at"   IS DISTINCT FROM NEW."run_started_at"   OR
    OLD."last_reply_at"    IS DISTINCT FROM NEW."last_reply_at"    OR
    OLD."last_activity_at" IS DISTINCT FROM NEW."last_activity_at" OR
    OLD."visibility"       IS DISTINCT FROM NEW."visibility"       OR
    OLD."sealed_at"        IS DISTINCT FROM NEW."sealed_at"
  ) EXECUTE FUNCTION "conversations_notify"();
