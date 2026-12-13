import { describe, expect, it } from "vitest";

import { createGettingStartedReader } from "../../src/hooks/gettingStarted.js";

describe("getting-started reader", () => {
  const reader = (respond: (url: string, init?: RequestInit) => Response) => {
    const seen: Array<{ url: string; headers: unknown }> = [];
    const read = createGettingStartedReader({
      brokerUrl: "http://broker/",
      path: "/tour/getting-started",
      headers: async () => ({ authorization: "Bearer sa" }),
      fetchImpl: (async (url: string, init?: RequestInit) => {
        seen.push({ url, headers: init?.headers });
        return respond(url, init);
      }) as typeof fetch,
    });
    return { read, seen };
  };

  it("asks the broker as the agent-host, for one conversation", async () => {
    const { read, seen } = reader(() => Response.json({ getting_started: true }));
    expect(await read("c 1")).toBe(true);
    expect(seen).toEqual([{ url: "http://broker/tour/getting-started?conversation_id=c%201", headers: { authorization: "Bearer sa" } }]);
  });

  it("is false unless the broker says true", async () => {
    expect(await reader(() => Response.json({ getting_started: false })).read("c")).toBe(false);
    expect(await reader(() => Response.json({})).read("c")).toBe(false);
  });

  it("throws on a refusal, so the bridge falls back to every hook", async () => {
    await expect(reader(() => new Response("no", { status: 403 })).read("c")).rejects.toThrow("403");
  });
});
