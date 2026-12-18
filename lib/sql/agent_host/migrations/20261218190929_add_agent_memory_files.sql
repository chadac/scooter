-- Create "agent_memory_files" table
CREATE TABLE "agent_memory_files" (
  "owner" text NOT NULL,
  "agent" text NOT NULL,
  "path" text NOT NULL,
  "content" text NOT NULL,
  "version" bigint NOT NULL,
  "updated_at" bigint NOT NULL,
  PRIMARY KEY ("owner", "agent", "path")
);
