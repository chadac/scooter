-- Create "permission_grants" table
CREATE TABLE "permission_grants" (
  "id" character varying NOT NULL,
  "conversation_id" character varying NOT NULL,
  "provider" character varying NOT NULL,
  "capability" character varying NOT NULL,
  "scope" text NOT NULL,
  "once_key" character varying NULL,
  "request_id" character varying NOT NULL,
  "approved_by" character varying NOT NULL,
  "created_at" bigint NOT NULL,
  "expires_at" bigint NOT NULL,
  "used_at" bigint NULL,
  "revoked_at" bigint NULL,
  "revoked_by" character varying NULL,
  "parent_id" character varying NULL,
  PRIMARY KEY ("id")
);
-- Create index "ix_permission_grants_conversation" to table: "permission_grants"
CREATE INDEX "ix_permission_grants_conversation" ON "permission_grants" ("conversation_id", "provider");
