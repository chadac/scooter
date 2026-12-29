/**
 * The fake agent names a conversation on its first reply, interrupt directives included,
 * so the name-conversation Stop hook never starts an extra turn after an answer.
 */

import {
  AgentSideConnection,
  ClientSideConnection,
  ndJsonStream,
  type Client,
} from "@zed-industries/agent-client-protocol";
import { describe, expect, it } from "vitest";

import { FakeAgent } from "../../src/fakeAgent.js";

/** A client wired to a FakeAgent, picking `optionId`. */
function connect(optionId: string) {
  const a = new TransformStream<Uint8Array, Uint8Array>();
  const b = new TransformStream<Uint8Array, Uint8Array>();
  let text = "";
  const client = new ClientSideConnection(
    () =>
      ({
        async sessionUpdate(n) {
          const u = n.update as { sessionUpdate: string; content?: { type: string; text?: string } };
          if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text += u.content.text;
        },
        async requestPermission() {
          return { outcome: { outcome: "selected", optionId } };
        },
      }) as Client,
    ndJsonStream(a.writable, b.readable),
  );
  new AgentSideConnection((conn) => new FakeAgent(conn), ndJsonStream(b.writable, a.readable));
  return { client, text: () => text };
}

async function promptOnce(directive: string, optionId: string): Promise<string> {
  const { client, text } = connect(optionId);
  await client.initialize({ protocolVersion: 1, clientCapabilities: {} } as never);
  const { sessionId } = await client.newSession({ cwd: "/tmp", mcpServers: [] } as never);
  await client.prompt({ sessionId, prompt: [{ type: "text", text: directive }] } as never);
  return text();
}

describe("fake agent titles interrupt directives", () => {
  it("names the conversation when a `?` choice is answered", async () => {
    const out = await promptOnce("?pick a color", "blue");
    expect(out).toContain("<title>?pick a color</title>");
    expect(out).toContain("you picked: blue");
  });

  it("names the conversation when a `??` question is answered", async () => {
    const out = await promptOnce("??Which database?", "answer");
    expect(out).toContain("<title>??Which database?</title>");
  });
});
