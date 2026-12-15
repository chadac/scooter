/** agent-host trusts identity headers only from an authenticated router or controller. */

import { describe, it, expect } from "vitest";
import { request, type IncomingMessage } from "node:http";
import { connect } from "node:net";

import { createAguiServer } from "../../src/agui/server.js";
import {
  CALLER_TOKEN_HEADER,
  callerAuthExempt,
  createCallerAuth,
  parseCallerAuthMode,
  type CallerAuthMode,
  type CallerVerdict,
} from "../../src/auth/callerAuth.js";

const ROUTER = "system:serviceaccount:agent-sandbox:conversation-router";
const SANDBOX = "system:serviceaccount:agent-sandbox:sandbox-abc";

/** An unsigned JWT-shaped token expiring at `expSec`; the fake reviewer decides validity. */
function token(name: string, expSec = 2_000_000_000): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "RS256" })}.${b64({ exp: expSec, sub: name })}.sig-${name}`;
}

/** A reviewer that knows `users` by token, and throws while `down` is set. */
function fakeReview(users: Record<string, string>) {
  const state = { down: false, calls: 0 };
  const review = async (t: string) => {
    state.calls++;
    if (state.down) throw new Error("apiserver unreachable");
    const username = users[t];
    return username ? { ok: true, username } : { ok: false };
  };
  return { review, state };
}

function req(headers: Record<string, string> = {}): IncomingMessage {
  return { headers: { ...headers }, method: "GET", url: "/x", socket: {} } as unknown as IncomingMessage;
}

describe("createCallerAuth", () => {
  const routerTok = token("router");
  const sandboxTok = token("sandbox");

  const build = (mode: CallerAuthMode = "enforce", now = () => 1_000_000) => {
    const fake = fakeReview({ [routerTok]: ROUTER, [sandboxTok]: SANDBOX });
    const auth = createCallerAuth({ mode, serviceAccounts: ROUTER, review: fake.review, now });
    return { auth, fake };
  };

  it("accepts an allowlisted SA and strips the header", async () => {
    const { auth } = build();
    const r = req({ [CALLER_TOKEN_HEADER]: routerTok });
    expect(await auth.check(r)).toBe("ok");
    expect(r.headers[CALLER_TOKEN_HEADER]).toBeUndefined();
  });

  it("rejects a missing token, an unknown token and a non-allowlisted SA", async () => {
    const { auth } = build();
    expect(await auth.check(req())).toBe("missing");
    expect(await auth.check(req({ [CALLER_TOKEN_HEADER]: token("forged") }))).toBe("invalid");
    expect(await auth.check(req({ [CALLER_TOKEN_HEADER]: sandboxTok }))).toBe("not-allowed");
  });

  it("serves a previously accepted token while TokenReview is down, until it expires", async () => {
    let now = 1_000_000;
    const shortTok = token("router-short", 1_000_100);
    const fake = fakeReview({ [shortTok]: ROUTER, [routerTok]: ROUTER });
    const auth = createCallerAuth({ mode: "enforce", serviceAccounts: ROUTER, review: fake.review, now: () => now });
    expect(await auth.check(req({ [CALLER_TOKEN_HEADER]: shortTok }))).toBe("ok");
    fake.state.down = true;
    now += 61_000;
    expect(await auth.check(req({ [CALLER_TOKEN_HEADER]: shortTok }))).toBe("ok");
    now = 1_000_100_000;
    expect(await auth.check(req({ [CALLER_TOKEN_HEADER]: shortTok }))).toBe("unavailable");
    expect(await auth.check(req({ [CALLER_TOKEN_HEADER]: routerTok }))).toBe("unavailable");
  });

  it("off mode checks nothing but still strips the header", async () => {
    const { auth, fake } = build("off");
    const r = req({ [CALLER_TOKEN_HEADER]: sandboxTok });
    expect(await auth.check(r)).toBe("ok");
    expect(r.headers[CALLER_TOKEN_HEADER]).toBeUndefined();
    expect(fake.state.calls).toBe(0);
  });

  it("reports every verdict", async () => {
    const seen: CallerVerdict[] = [];
    const fake = fakeReview({ [routerTok]: ROUTER });
    const auth = createCallerAuth({ mode: "log", serviceAccounts: ROUTER, review: fake.review, onVerdict: (v) => seen.push(v) });
    await auth.check(req());
    await auth.check(req({ [CALLER_TOKEN_HEADER]: routerTok }));
    expect(seen).toEqual(["missing", "ok"]);
  });

  it("parses the mode strictly", () => {
    expect(parseCallerAuthMode(undefined)).toBe("off");
    expect(parseCallerAuthMode(" Enforce ")).toBe("enforce");
    expect(() => parseCallerAuthMode("on")).toThrow(/CALLER_AUTH_MODE/);
  });
});

describe("agent-host server with caller auth", () => {
  const routerTok = token("router");

  async function withServer(mode: CallerAuthMode, fn: (port: number) => Promise<void>) {
    const fake = fakeReview({ [routerTok]: ROUTER });
    const server = createAguiServer();
    server.useCallerAuth(createCallerAuth({ mode, serviceAccounts: ROUTER, review: fake.review }));
    await server.listen(0);
    try {
      await fn(server.port()!);
    } finally {
      await server.close();
    }
  }

  function get(port: number, path: string, headers: Record<string, string> = {}): Promise<number> {
    return new Promise((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port, path, headers }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      r.on("error", reject);
      r.end();
    });
  }

  function upgrade(port: number, headers: Record<string, string> = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      const s = connect(port, "127.0.0.1", () => {
        const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
        s.write(`GET /c/x/svc/ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${extra}\r\n`);
      });
      let got = "";
      s.on("data", (d) => (got += d.toString()));
      s.on("close", () => resolve(got));
      s.on("error", reject);
    });
  }

  it("enforce: rejects an unauthenticated caller before any route runs", async () => {
    await withServer("enforce", async (port) => {
      expect(await get(port, "/no-such-route", { "x-auth-user": "victim" })).toBe(401);
      expect(await get(port, "/no-such-route", { [CALLER_TOKEN_HEADER]: routerTok })).toBe(404);
      expect(await get(port, "/healthz")).toBe(200);
      expect(await get(port, "/mcp")).toBe(404);
    });
  });

  it("exempts the conversation-token MCP routes, and only those", () => {
    for (const path of ["/mcp", "/broker-mcp", "/workspace-tools-mcp", "/workspace-mcp/fetch"]) {
      expect(callerAuthExempt("POST", path)).toBe(true);
      expect(callerAuthExempt("GET", path)).toBe(true);
    }
    for (const path of ["/mcpx", "/workspace-mcp/a/b", "/c/x/mcp", "/internal/revive"]) {
      expect(callerAuthExempt("POST", path)).toBe(false);
    }
  });

  it("enforce: refuses an unauthenticated WebSocket upgrade", async () => {
    await withServer("enforce", async (port) => {
      expect(await upgrade(port)).toMatch(/^HTTP\/1\.1 401/);
    });
  });

  it("log: still serves an unauthenticated caller", async () => {
    await withServer("log", async (port) => {
      expect(await get(port, "/no-such-route")).toBe(404);
    });
  });
});
