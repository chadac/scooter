/** Rejected history resets the session, then retries or resumes once. */

import { describe, it, expect } from "vitest";

import { createSessionBridge, providerRejectionReason, rejectsSessionHistory, RESUME_AFTER_SESSION_RESET } from "../../src/bridge.js";
import type { AguiEvent } from "../../src/bridge.js";
import { createFakeAcpAgent } from "../fakes/fakeAcpAgent.js";
import { createFakeSandboxApi } from "../fakes/fakeSandboxApi.js";
import { createWorkspaceExecBackend } from "../../src/exec/workspaceExec.js";
import { acpClientFromTransport } from "../fakes/acpClientFromTransport.js";

const BRIDGE_CONFIG = {
  cwd: "/workspace",
  skillsDir: "/skills",
  agent: { command: "fake", args: [], env: {} },
  sandbox: { name: "s", namespace: "ns" },
};

const REJECTED =
  "Execution error: Bedrock validation error: ValidationException { message: Some(\"1 validation error detected: " +
  "Value at 'messages.6.content.2.member.toolUse.name' failed to satisfy constraint\") }: {\"reason\":\"turn_failed\"}";
const TOO_LONG =
  "Context length exceeded: Failed to call Bedrock: ValidationException { message: Some(\"Input is too long for requested model.\") }";

const priorLog: AguiEvent[] = [
  { type: "TEXT_MESSAGE_START", messageId: "u1", role: "user" } as never,
  { type: "TEXT_MESSAGE_CONTENT", messageId: "u1", delta: "the earlier work" } as never,
  { type: "TEXT_MESSAGE_END", messageId: "u1" } as never,
];

type Behaviour = "ok" | "reject" | "work-then-reject";

/** One client per session; `behave` picks its prompt outcome. */
function makeAgents(behave: (generation: number, error: string) => Behaviour, error = REJECTED) {
  const exec = createWorkspaceExecBackend(createFakeSandboxApi());
  let instances = 0;
  let closed = 0;
  const prompts: Array<{ generation: number; text: string }> = [];
  const createClient = () => {
    instances += 1;
    const generation = instances;
    const agent = createFakeAcpAgent();
    agent.setScript([
      { emit: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } } },
      { finish: { stopReason: "end_turn" } },
    ]);
    const client = acpClientFromTransport(agent.transport, exec);
    return new Proxy(client, {
      get(target, prop, recv) {
        if (prop === "close") {
          return async () => {
            closed += 1;
          };
        }
        if (prop === "prompt") {
          return async (params: { prompt: Array<{ text?: string }> }) => {
            prompts.push({ generation, text: params.prompt.map((b) => b.text ?? "").join("\n") });
            const how = behave(generation, error);
            if (how === "reject") throw new Error(error);
            const res = await target.prompt(params as never);
            if (how === "work-then-reject") throw new Error(error);
            return res;
          };
        }
        return Reflect.get(target, prop, recv);
      },
    });
  };
  const bridge = createSessionBridge({
    config: BRIDGE_CONFIG,
    exec,
    acpClient: () => Promise.resolve(createClient()),
    loadHistory: async () => priorLog,
    firstActivityTimeoutMs: 0,
    deathRetryBaseMs: 5,
    deathRetryCapMs: 20,
  });
  const events: AguiEvent[] = [];
  bridge.onEvent((e) => events.push(e));
  return { bridge, events, prompts, counts: () => ({ instances, closed }) };
}

const errors = (events: AguiEvent[]) =>
  events.filter((e) => e.type === "RUN_ERROR") as Array<{ message: string }>;

describe("a provider-rejected session history", () => {
  it("is recognized from goose's Bedrock validation error, but not from a too-long prompt", () => {
    expect(rejectsSessionHistory(REJECTED)).toBe(true);
    expect(rejectsSessionHistory(TOO_LONG)).toBe(false);
    expect(rejectsSessionHistory("model overloaded")).toBe(false);
  });

  it("extracts Bedrock's reason from the error, when there is one", () => {
    expect(providerRejectionReason(REJECTED)).toBe(
      "1 validation error detected: Value at 'messages.6.content.2.member.toolUse.name' failed to satisfy constraint",
    );
    expect(providerRejectionReason('ValidationException { message: Some("a \\"quoted\\" name") }')).toBe('a "quoted" name');
    expect(providerRejectionReason("Execution error: Bedrock validation error: ValidationException { message: None }")).toBeUndefined();
  });

  it("closes the session and retries the turn on a fresh one seeded from the log", async () => {
    const a = makeAgents((generation) => (generation === 1 ? "reject" : "ok"));
    await a.bridge.prompt({ threadId: "t1", text: "continue please" });

    expect(a.counts()).toEqual({ instances: 2, closed: 1 });
    const retry = a.prompts.find((p) => p.generation === 2);
    expect(retry?.text).toContain("the earlier work");
    expect(retry?.text).toContain("continue please");
    expect(errors(a.events)[0].message).toContain(
      "The model provider rejected the request: 1 validation error detected: Value at 'messages.6",
    );
    expect(errors(a.events)[0].message).toContain("rebuilt from the conversation log");
    expect(a.events.at(-1)?.type).toBe("RUN_FINISHED");
    await a.bridge.stop();
  });

  it("retries a turn only once when every fresh session rejects it too", async () => {
    const a = makeAgents(() => "reject");
    await a.bridge.prompt({ threadId: "t1", text: "a prompt the provider rejects" }).catch(() => undefined);

    // One retry, not the full transient-failure budget.
    expect(a.prompts.length).toBe(2);
    expect(errors(a.events).at(-1)?.message).toContain("send a message to continue");
    // The next message gets a session without the rejected history.
    await a.bridge.prompt({ threadId: "t1", text: "next" }).catch(() => undefined);
    expect(a.prompts[2]?.generation).toBe(3);
    await a.bridge.stop();
  });

  it("resumes a turn that had started working, once, on the fresh session", async () => {
    const a = makeAgents((generation) => (generation === 1 ? "work-then-reject" : "ok"));
    await a.bridge.prompt({ threadId: "t1", text: "do the task" });

    expect(a.counts().instances).toBe(2);
    const resumed = a.prompts.find((p) => p.generation === 2);
    expect(resumed?.text).toContain(RESUME_AFTER_SESSION_RESET);
    expect(resumed?.text).toContain("the earlier work");
    expect(errors(a.events)[0].message).toContain("check its work and continue.");
    expect(a.events.at(-1)?.type).toBe("RUN_FINISHED");
    await a.bridge.stop();
  });

  it("keeps the session for a too-long prompt, which a fresh session would resend", async () => {
    const a = makeAgents(() => "work-then-reject", TOO_LONG);
    await a.bridge.prompt({ threadId: "t1", text: "do the task" });

    expect(a.counts()).toEqual({ instances: 1, closed: 0 });
    expect(a.prompts.length).toBe(1);
    await a.bridge.stop();
  });
});
