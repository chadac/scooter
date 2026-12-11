/** Published topics, so subscribe rejects what will never fire. */

import { globMatch } from "./match.js";

export interface TopicSpec {
  topic: string;
  description: string;
  /** Accepted resource kinds, as prefixes like `github:repo:`. */
  resources: string[];
  /** Which kinds are scopes, like a repo, not one item. */
  scopes?: string[];
  /** Data fields a subscription may filter on. */
  filters?: string[];
}

export const CORE_TOPICS: TopicSpec[] = [
  {
    topic: "job.exited",
    description: "A background job started with run_background exits or is killed.",
    resources: ["job:"],
    filters: ["exit_code", "died"],
  },
  {
    topic: "subagent.finished",
    description: "A subagent you spawned ends its run; the body is its final message.",
    resources: ["subagent:"],
  },
  {
    topic: "broker.*",
    description: "The broker answers an approval you asked for, or a grant you hold changes.",
    resources: ["broker:"],
  },
  {
    topic: "sandbox.*",
    description: "An event your own scripts or services publish with `scooter-notify --topic sandbox.<name>`.",
    resources: ["sandbox:"],
  },
];

/** The topic registry: core topics plus those enabled contribs declare. */
export interface TopicRegistry {
  list(): TopicSpec[];
  /** The registered topics a topic glob covers. */
  matching(topicGlob: string): TopicSpec[];
}

export function createTopicRegistry(extra: TopicSpec[] = []): TopicRegistry {
  const all = [...CORE_TOPICS, ...extra];
  return {
    list: () => all,
    // Either side may be a glob, e.g. sandbox.* covers sandbox.build.
    matching: (glob) => all.filter((t) => globMatch(glob, t.topic) || globMatch(t.topic, glob)),
  };
}

/** Topics from TOPICS_JSON, dropping malformed rows. */
export function parseTopics(raw: string | undefined, warn?: (msg: string) => void): TopicSpec[] {
  if (!raw?.trim()) return [];
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    warn?.("TOPICS_JSON is not valid JSON; no contrib topics are registered");
    return [];
  }
  if (!Array.isArray(doc)) return [];
  return doc.filter((t): t is TopicSpec => {
    const ok = typeof t?.topic === "string" && typeof t?.description === "string" && Array.isArray(t?.resources);
    if (!ok) warn?.(`TOPICS_JSON: dropping a malformed topic ${JSON.stringify(t?.topic ?? t)}`);
    return ok;
  });
}
