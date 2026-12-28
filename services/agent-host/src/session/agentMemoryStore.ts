// Extra ACP agents' per-owner files; the table is in schema.sql.

import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { agent_host } from "@scooter/schema";

import type { AgentMemoryStore, StoredUserFile } from "../acp/acpAgents.js";

const { agentMemoryFiles: t } = agent_host;

export function createPgAgentMemoryStore(config: { db: NodePgDatabase; now?: () => number }): AgentMemoryStore {
  const { db } = config;
  const now = config.now ?? (() => Date.now());
  return {
    async load(owner, agent) {
      const rows = await db
        .select({ path: t.path, content: t.content, version: t.version })
        .from(t)
        .where(and(eq(t.owner, owner), eq(t.agent, agent)));
      return new Map<string, StoredUserFile>(rows.map((r) => [r.path, { content: r.content, version: Number(r.version) }]));
    },

    async save(owner, agent, path, content, expected) {
      if (expected === 0) {
        const inserted = await db
          .insert(t)
          .values({ owner, agent, path, content, version: 1, updatedAt: now() })
          .onConflictDoNothing()
          .returning({ v: t.version });
        return inserted.length === 1;
      }
      const updated = await db
        .update(t)
        .set({ content, version: expected + 1, updatedAt: now() })
        .where(and(eq(t.owner, owner), eq(t.agent, agent), eq(t.path, path), eq(t.version, expected)))
        .returning({ v: t.version });
      return updated.length === 1;
    },
  };
}
