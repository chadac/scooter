-- Modify "resource_links" table
ALTER TABLE "resource_links" ADD COLUMN "state" text NULL;

-- Re-create the UPDATE trigger (20261015170000_notify_resource_links.sql) so a state change
-- pushes the links live like a title does. Triggers aren't in schema.sql: Atlas Community
-- doesn't diff them, so this migration is their source of truth.
DROP TRIGGER IF EXISTS "resource_links_notify_upd" ON "resource_links";
CREATE TRIGGER "resource_links_notify_upd" AFTER UPDATE ON "resource_links"
  FOR EACH ROW WHEN (
    OLD."conversation_id" IS DISTINCT FROM NEW."conversation_id" OR
    OLD."source"          IS DISTINCT FROM NEW."source"          OR
    OLD."resource_type"   IS DISTINCT FROM NEW."resource_type"   OR
    OLD."url"             IS DISTINCT FROM NEW."url"             OR
    OLD."title"           IS DISTINCT FROM NEW."title"           OR
    OLD."state"           IS DISTINCT FROM NEW."state"
  ) EXECUTE FUNCTION "resource_links_notify"();
