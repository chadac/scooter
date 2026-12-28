-- webhooks database — declarative end-state schema (SOURCE OF TRUTH).
--
-- Atlas owns this file; `atlas migrate diff` writes migrations/ from it and the
-- ORM bindings (@scooter/schema, scooter_schema) are GENERATED from it via
-- `just db-generate`. Edit tables HERE, never in a service's inline DDL.
--
-- Consumers: webhooks (writes all tables) and agent-host, which connects to THIS
-- database for identity enrichment (user_identity) and the conversation_map fallback
-- lookup. The remote-agent badge is NOT here — it lives on byoc.remote_agents, which
-- agent-host and byoc-controller both write. Column types mirror production: the
-- SQLAlchemy tables are `character varying`, the agent-host raw-DDL tables `text`.
-- See todo/draft/DECLARATIVE_SCHEMA_ATLAS.md.

-- External resource (issue/MR/ticket/thread) -> conversation mapping.
CREATE TABLE "conversation_map" (
  "id"              serial NOT NULL,
  "source"          character varying NOT NULL,
  "resource_type"   character varying NOT NULL,
  "resource_id"     character varying NOT NULL,
  "conversation_id" character varying NOT NULL,
  "project_id"      integer NULL,
  "noteable_type"   character varying NULL,
  "noteable_iid"    integer NULL,
  "note_id"         integer NULL,
  "last_status"     character varying NULL,
  "slack_channel"   character varying NULL,
  "slack_ts"        character varying NULL,
  "created_at"      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("id"),
  CONSTRAINT "conversation_map_source_resource_type_resource_id_key" UNIQUE ("source", "resource_type", "resource_id")
);

-- Generic cross-platform resource linking. The UNIQUE below is GLOBAL (one
-- conversation per (source, resource_type, resource_id)); #381's open question is
-- whether to scope it per-conversation — that decision is made HERE, in one place.
--
-- resource_id here is the resource's URL (what agent-host writes) while
-- conversation_map.resource_id is "owner/repo#n" — that column is matched EXACTLY to
-- route an incoming webhook, so it is not rewritten. Readers translate instead:
-- webhooks/resources.py and agent-host's agent/resourceRef.ts. Why: issue #563.
CREATE TABLE "resource_links" (
  "id"              serial NOT NULL,
  "conversation_id" character varying NOT NULL,
  "source"          character varying NOT NULL,
  "resource_type"   character varying NOT NULL,
  "resource_id"     character varying NOT NULL,
  -- agent-host writes these three; webhooks posts a bare link and they stay NULL.
  -- Nullable so a webhooks-written row is still valid.
  "url"             text NULL,
  "title"           text NULL,
  "ref"             jsonb NULL,
  -- A PR/MR's lifecycle as the forge last reported it: open, draft, merged or closed. NULL
  -- when no webhook has said yet, so the UI shows the plain link rather than guessing.
  "state"           text NULL,
  "created_at"      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("id"),
  -- GLOBAL, not per-conversation: webhooks' get_conversation_for_resource routes an
  -- incoming Slack/GitHub/Jira event to THE conversation for a resource and reads with
  -- scalar_one_or_none(), which raises on a second row. Scoping this per-conversation
  -- would let one resource map to several conversations and break that routing.
  CONSTRAINT "resource_links_source_resource_type_resource_id_key" UNIQUE ("source", "resource_type", "resource_id")
);
-- Per-conversation link reads by router, agent-host and webhooks.
CREATE INDEX "resource_links_conversation_id" ON "resource_links" ("conversation_id");

-- Hidden per-conversation state for services; never shown to the agent or UI.
-- No foreign key reaches conversations, so agent-host deletes these with one.
CREATE TABLE "conversation_vars" (
  "conversation_id" character varying NOT NULL,
  -- The contrib or service that owns the key, e.g. "github".
  "namespace"       character varying NOT NULL,
  "key"             character varying NOT NULL,
  "value"           jsonb NOT NULL,
  "updated_at"      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("conversation_id", "namespace", "key")
);

-- Buffered messages for conversations still being created.
CREATE TABLE "pending_messages" (
  "id"            serial NOT NULL,
  "source"        character varying NOT NULL,
  "resource_type" character varying NOT NULL,
  "resource_id"   character varying NOT NULL,
  "message"       text NOT NULL,
  -- The Sender payload, so a message queued before its conversation exists keeps it.
  "sender"        jsonb NULL,
  "created_at"    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("id")
);

-- Claimed inbound deliveries, so any replica drops a retry.
CREATE TABLE "processed_events" (
  -- Provider and scope, e.g. "slack:event" or "slack:message".
  "source"     character varying NOT NULL,
  "event_id"   character varying NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("source", "event_id")
);
-- Pruning by age.
CREATE INDEX "processed_events_created_at" ON "processed_events" ("created_at");

-- Learned sub->email identity enrichment (agent-host auth/identityStore.ts).
CREATE TABLE "user_identity" (
  "id"         text NOT NULL,
  "email"      text NULL,
  "name"       text NULL,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("id")
);
CREATE INDEX "user_identity_email_lower" ON "user_identity" ((lower(email)));
