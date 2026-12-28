/** Reports a finished subagent to its parent, then ends it. */

import type { AguiEvent } from "../bridge.js";
import { logger } from "../log.js";
import type { BusEvent } from "../notify/types.js";
import type { SessionId } from "../types.js";
import { lastAssistantText, subagentDoneNotice } from "../agent/subagentTools.js";
import { lastRunCompleted } from "./danglingRun.js";
import type { SubagentConversation } from "./subagentManager.js";

const log = logger("subagent-completion");

/** The bits of SessionManager the reporter drives (narrowed for testing). */
export interface CompletionSessions {
  get(id: SessionId): SubagentConversation | undefined;
  beginFinishing(id: SessionId): boolean;
  end(id: SessionId): Promise<void>;
}

export interface CompletionStore {
  flush?(id: SessionId): Promise<void>;
  readEvents(id: SessionId): AsyncIterable<AguiEvent>;
  readEventsTail?(id: SessionId, runs: number): Promise<AguiEvent[]>;
}

export interface SubagentReporter {
  /** Notifies the parent and ends the child, once; skips busy ones. */
  report(subagentId: SessionId, parentId: SessionId): Promise<void>;
  /** Whether this process already reported the subagent. */
  reported(subagentId: SessionId): boolean;
}

async function collect(it: AsyncIterable<AguiEvent>): Promise<AguiEvent[]> {
  const out: AguiEvent[] = [];
  try {
    for await (const e of it) out.push(e);
  } catch {
    /* a partial read is fine */
  }
  return out;
}

export function createSubagentReporter(deps: {
  sessions: CompletionSessions;
  store: CompletionStore;
  bus: { publish(event: BusEvent): Promise<boolean> };
}): SubagentReporter {
  const { sessions, store, bus } = deps;
  // In memory: a restart forgets it, so the notice is deduped.
  const notified = new Set<SessionId>();
  return {
    reported: (id) => notified.has(id),
    async report(subagentId, parentId) {
      if (notified.has(subagentId)) return;
      notified.add(subagentId); // mark before the async work
      // Appends are fire-and-forget; the read must see RUN_FINISHED.
      await store.flush?.(subagentId).catch(() => {});
      // The backstop re-reads idle subagents each sweep; tail suffices.
      let events = store.readEventsTail
        ? await store.readEventsTail(subagentId, 1).catch(() => [])
        : await collect(store.readEvents(subagentId));
      const child = sessions.get(subagentId);
      // A busy child was preempted; a finishing one takes no prompts.
      if (!lastRunCompleted(events) || (child && !sessions.beginFinishing(subagentId))) {
        notified.delete(subagentId);
        return;
      }
      // A reply-less last run reports an earlier reply.
      if (!lastAssistantText(events)) events = await collect(store.readEvents(subagentId));
      if (sessions.get(parentId)) {
        await bus
          .publish({
            topic: "subagent.finished",
            source: "subagent",
            resource: `subagent:${subagentId}`,
            conversationId: parentId,
            title: child?.title ? `Subagent "${child.title}" finished` : `Subagent ${subagentId} finished`,
            body: subagentDoneNotice(subagentId, child?.title, lastAssistantText(events)),
            data: { subagent_id: subagentId },
            // A restart before end() reports it again.
            dedupeKey: `subagent.finished:${subagentId}`,
          })
          .catch((e) => log.errorWith("subagent-completion publish failed", e, { parent_id: parentId }));
      }
      // end() leaves the shared pod up.
      await sessions.end(subagentId).catch((e) => log.errorWith("subagent cleanup (end) failed", e, { subagent_id: subagentId }));
    },
  };
}
