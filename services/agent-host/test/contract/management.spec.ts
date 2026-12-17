/**
 * Contract test for the management REST API: createManagementApi is driven over a
 * fake SessionManager, store and stub server through the router's handle() with
 * mock req/res, asserting the routes map to the right calls and response shapes.
 */

import { describe, it, expect, vi } from "vitest";
import { PassThrough } from "node:stream";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

import { createManagementApi, WORKSPACE_SOURCE, raiseApprovalInterrupt, fetchPendingApprovals, fetchPendingApprovalsByKeys, approvalAgentMessage, approvalWithdrawnNotice, canApproveFromBroker, parseByteRange, type CanApproveAnswer } from "../../src/api/management.js";
import { UserSkillError, type UserSkillStore } from "../../src/session/userSkillStore.js";
import { createMemoryUserHookSettingsStore, type UserHookSettingsStore } from "../../src/hooks/userHookSettingsStore.js";
import { createMemoryUserHookStore, type UserHookStore } from "../../src/hooks/userHookStore.js";
import type { HookDef } from "../../src/hooks/types.js";
import { createMemoryUserThemeStore, type UserThemeStore } from "../../src/theme/userThemeStore.js";
import { createMemoryKeepAwakeChoiceStore, keepAwakeFromEnv, type KeepAwakeChoiceStore } from "../../src/keepAwake/keepAwake.js";
import { parseContribUserApi } from "../../src/api/contribApi.js";
import { shortId } from "../../src/session/manager.js";
import { createMemoryIdentityRegistry } from "../../src/session/identityRegistry.js";
import { RoleDirectory, createMemoryRoleMemberStore, parseRoles } from "../../src/auth/roles.js";
import type { Conversation, SessionManager, ConversationStore, ConversationLink } from "../../src/session/manager.js";
import type { AguiServer } from "../../src/agui/server.js";
import type { NotificationBus } from "../../src/notify/bus.js";
import { createMemoryNotificationStore } from "../../src/notify/memoryStore.js";
import { PRIORITY_INTERRUPT, PRIORITY_NORMAL, type AguiEvent } from "../../src/bridge.js";

const conv = (over: Partial<Conversation> = {}): Conversation => ({
  id: "c1",
  threadId: "c1",
  sandbox: { name: "conv-c1", namespace: "ns" },
  status: "running",
  title: "Hello",
  createdAt: 1000,
  lastActivityAt: 1000,
  ...over,
});

/** The same short DNS-safe hash the manager's shortId computes, which the broker sends. */
function shortIdOf(threadId: string): string {
  let h = 0;
  for (let i = 0; i < threadId.length; i++) h = (h * 31 + threadId.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

function fakeSessions(): SessionManager {
  const store = new Map<string, Conversation>([["c1", conv()]]);
  return {
    start: vi.fn(async (threadId, model, owner, opts) => {
      const c = conv({ id: threadId, threadId, status: "running", title: "New chat", model, owner, oneshot: opts?.oneshot });
      store.set(threadId, c);
      return c;
    }),
    revive: vi.fn(async (id) => {
      const c = conv({ id, status: "running" });
      store.set(id, c);
      return c;
    }),
    // Read-only hydrate: true iff the conversation exists in the fake store.
    ensureReadable: vi.fn(async (id) => store.has(id)),
    reviveFromMirror: vi.fn(async () => {}),
    prompt: vi.fn(async () => {}),
    promptByThread: vi.fn(async () => {}),
    enqueueByThread: vi.fn(async () => {}),
    suspend: vi.fn(async (id) => {
      store.set(id, conv({ id, status: "suspended" }));
    }),
    end: vi.fn(async (id) => {
      store.set(id, conv({ id, status: "ended" }));
    }),
    get: (id) => store.get(id),
    // Resolve by the short DNS-safe hash of the threadId the broker sends.
    getByWorkspaceKey: vi.fn(async (shortHash) =>
      [...store.values()].find((c) => shortHash === shortIdOf(c.threadId)),
    ),
    list: () => [...store.values()],
    setTitle: vi.fn((id, title) => {
      const c = store.get(id);
      // Mirror the real no-op-once-user-titled behavior.
      if (c && !c.userTitled) store.set(id, conv({ ...c, title }));
      return Promise.resolve();
    }),
    refreshRouterMeta: vi.fn(async () => {}),
    setVisibility: vi.fn(async (id, visibility) => {
      const c = store.get(id);
      if (c) store.set(id, conv({ ...c, visibility }));
    }),
    sweepIdle: vi.fn(async () => []),
    sweepRetention: vi.fn(async () => []),
  };
}

function fakeStore(events: AguiEvent[]): ConversationStore {
  const links = new Map<string, ConversationLink[]>();
  return {
    appendEvent: async () => {},
    async *readEvents() {
      yield* events;
    },
    gooseStatePath: (id) => `/state/${id}`,
    async addLink(id, link) {
      links.set(id, [...(links.get(id) ?? []), link]);
    },
    async listLinks(id) {
      return links.get(id) ?? [];
    },
  };
}

const stubServer = { subscribeSSE: vi.fn(async () => {}), broadcast: vi.fn() } as unknown as AguiServer;

/** The caller headers for an admin, and roles that make them one. */
const ADMIN = { "x-auth-user": "u-admin", "x-auth-email": "Admin@Example.com" };
const adminRoles = (store = createMemoryRoleMemberStore()) =>
  new RoleDirectory(
    parseRoles(JSON.stringify({
      admin: { description: "Admins", members: ["admin@example.com"] },
      ops: { description: "Ops", members: ["user:u-ops", "role:admin"] },
    })),
    store,
  );

/** Drive a route through the router with a mock req/res and return {status, json}. */
async function call(
  api: ReturnType<typeof createManagementApi>,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: unknown }> {
  const req = new PassThrough() as unknown as IncomingMessage;
  (req as { method?: string }).method = method;
  (req as { url?: string }).url = path;
  (req as { headers?: Record<string, string> }).headers = headers;
  let status = 200;
  let chunks = "";
  const res = {
    writeHead: (s: number) => {
      status = s;
      return res;
    },
    end: (c?: string) => {
      if (c) chunks += c;
    },
    req,
  } as unknown as ServerResponse;

  const matched = api.handle(req, res);
  if (body !== undefined) {
    (req as PassThrough).write(JSON.stringify(body));
  }
  (req as PassThrough).end();
  await matched;
  return { status, json: chunks ? JSON.parse(chunks) : null };
}

/** Drive a route capturing the raw response (status, headers and Buffer body) for the binary assets route. */
async function callRaw(
  api: ReturnType<typeof createManagementApi>,
  method: string,
  path: string,
  reqHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const req = new PassThrough() as unknown as IncomingMessage;
  (req as { method?: string }).method = method;
  (req as { url?: string }).url = path;
  (req as { headers?: Record<string, string> }).headers = reqHeaders;
  let status = 200;
  let headers: Record<string, string> = {};
  const parts: Buffer[] = [];
  const res = {
    writeHead: (s: number, h?: Record<string, string>) => { status = s; if (h) headers = h; return res; },
    end: (c?: Buffer | string) => { if (c) parts.push(Buffer.from(c as Buffer)); },
    req,
  } as unknown as ServerResponse;
  const matched = api.handle(req, res);
  (req as PassThrough).end();
  await matched;
  return { status, headers, body: Buffer.concat(parts) };
}

describe("management API", () => {
  // POST /conversations exists here for single-replica and e2e; in multi-replica the conversation-router serves it itself.
  it("POST /conversations mints the id SERVER-side and returns 201", async () => {
    const sessions = fakeSessions();
    const api = createManagementApi({
      sessions,
      store: fakeStore([]),
      server: stubServer,
      answerInterrupt: async () => ({ ok: true }),
    });

    const res = await call(api, "POST", "/conversations", { title: "hello" });

    expect(res.status).toBe(201);
    expect((res.json as { id?: string }).id).toBeTruthy();
  });

  it("POST /conversations IGNORES a caller-supplied threadId", async () => {
    // A caller-chosen threadId must never become a conversation id, event-log key or k8s resource name.
    const sessions = fakeSessions();
    const api = createManagementApi({
      sessions,
      store: fakeStore([]),
      server: stubServer,
      answerInterrupt: async () => ({ ok: true }),
    });

    const res = await call(api, "POST", "/conversations", { threadId: "attacker-chosen-id" });

    expect(res.status).toBe(201);
    expect((res.json as { id?: string }).id).not.toBe("attacker-chosen-id");
  });

  it("POST /conversations takes oneshot and rejects a non-boolean", async () => {
    const sessions = fakeSessions();
    const api = createManagementApi({
      sessions,
      store: fakeStore([]),
      server: stubServer,
      answerInterrupt: async () => ({ ok: true }),
    });

    const ok = await call(api, "POST", "/conversations", { oneshot: true });
    expect(ok.status).toBe(201);
    expect((ok.json as { oneshot?: boolean }).oneshot).toBe(true);
    expect(sessions.start).toHaveBeenLastCalledWith(expect.any(String), undefined, undefined, expect.objectContaining({ oneshot: true }));

    const plain = await call(api, "POST", "/conversations", {});
    expect((plain.json as { oneshot?: boolean }).oneshot).toBeUndefined();

    const bad = await call(api, "POST", "/conversations", { oneshot: "yes" });
    expect(bad.status).toBe(400);
  });

  // A Slack button answers as the clicker's Scooter user: only the verified webhooks caller
  // may name the answerer, and only the conversation's owner may answer.
  describe("POST /conversations/:id/interrupts/:interruptId/answer", () => {
    const mk = (verified: boolean, outcome = { ok: true }) => {
      const answerInterrupt = vi.fn(async () => outcome);
      const api = createManagementApi({
        sessions: fakeSessions(),
        store: fakeStore([]),
        server: stubServer,
        answerInterrupt,
        ownerVerifier: async () => verified,
        conversationOwner: async (id) => (id === "c1" ? { owner: "chadac" } : undefined),
      });
      return { api, answerInterrupt };
    };
    const answer = (api: ReturnType<typeof createManagementApi>, by: string, path = "/conversations/c1/interrupts/i1/answer") =>
      call(api, "POST", path, { answeredBy: { id: by }, optionId: "answer", result: { answers: { Q: "A" } } });

    it("answers as the owner", async () => {
      const { api, answerInterrupt } = mk(true);
      const res = await answer(api, "chadac");
      expect(res.status).toBe(200);
      expect(answerInterrupt).toHaveBeenCalledWith(
        "c1",
        { interruptId: "i1", status: "resolved", payload: { optionId: "answer", result: { answers: { Q: "A" } } } },
        { id: "chadac" },
      );
    });

    it("refuses anyone but the owner", async () => {
      const { api, answerInterrupt } = mk(true);
      expect((await answer(api, "mallory")).status).toBe(403);
      expect(answerInterrupt).not.toHaveBeenCalled();
    });

    it("refuses an unverified caller naming the owner", async () => {
      const { api, answerInterrupt } = mk(false);
      expect((await answer(api, "chadac")).status).toBe(403);
      expect(answerInterrupt).not.toHaveBeenCalled();
    });

    it("refuses an unowned or unknown conversation", async () => {
      const { api } = mk(true);
      expect((await answer(api, "chadac", "/conversations/nope/interrupts/i1/answer")).status).toBe(403);
    });

    it("reports an interrupt no longer waiting", async () => {
      const { api } = mk(true, { ok: false, reason: "already answered" } as never);
      const res = await answer(api, "chadac");
      expect(res.status).toBe(409);
      expect(res.json).toEqual({ error: "already answered" });
    });
  });

  // The permission route answers through the same resume path as /agui, revive included.
  describe("POST /conversations/:id/permission/:toolCallId", () => {
    const mk = (outcome: { ok: boolean; reason?: string }) => {
      const answerInterrupt = vi.fn(async () => outcome);
      const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt });
      return { api, answerInterrupt };
    };

    it("answers as the requesting user", async () => {
      const { api, answerInterrupt } = mk({ ok: true });
      const res = await call(api, "POST", "/conversations/c1/permission/t1", { optionId: "allow" }, { "x-auth-user": "alice" });
      expect(res.status).toBe(204);
      expect(answerInterrupt).toHaveBeenCalledWith(
        "c1",
        { interruptId: "t1", status: "resolved", payload: { optionId: "allow" } },
        expect.objectContaining({ id: "alice" }),
      );
    });

    it("reports an answer nothing was waiting for", async () => {
      const { api } = mk({ ok: false, reason: "gone" });
      const res = await call(api, "POST", "/conversations/c1/permission/t1", { optionId: "allow" }, { "x-auth-user": "alice" });
      expect(res.status).toBe(409);
    });
  });

  // A body `owner` (webhooks' resolved user) is honored only for a caller the ownerVerifier accepts. Why: issue #897.
  describe("POST /conversations body owner", () => {
    const mk = (ownerVerifier?: (req: IncomingMessage) => Promise<boolean>) => {
      const sessions = fakeSessions();
      const api = createManagementApi({
        sessions,
        store: fakeStore([]),
        server: stubServer,
        answerInterrupt: async () => ({ ok: true }),
        ownerVerifier,
      });
      return { sessions, api };
    };
    const ownerOf = (sessions: SessionManager, res: { json: unknown }) =>
      sessions.get((res.json as { id: string }).id)?.owner;

    it("a verified caller's body owner owns the conversation", async () => {
      const verifier = vi.fn(async () => true);
      const { sessions, api } = mk(verifier);
      const res = await call(api, "POST", "/conversations", { owner: "chadac" }, { authorization: "Bearer sa" });
      expect(res.status).toBe(201);
      expect(verifier).toHaveBeenCalled();
      expect(ownerOf(sessions, res)).toBe("chadac");
    });

    it("a rejected caller's body owner is ignored (anonymous stays unowned)", async () => {
      const { sessions, api } = mk(async () => false);
      const res = await call(api, "POST", "/conversations", { owner: "chadac" });
      expect(res.status).toBe(201);
      expect(ownerOf(sessions, res)).toBeUndefined();
    });

    it("a verifier that throws counts as a rejection", async () => {
      const { sessions, api } = mk(async () => {
        throw new Error("tokenreview down");
      });
      const res = await call(api, "POST", "/conversations", { owner: "chadac" });
      expect(res.status).toBe(201);
      expect(ownerOf(sessions, res)).toBeUndefined();
    });

    it("with no verifier wired the header identity still wins over a body owner", async () => {
      const { sessions, api } = mk();
      const res = await call(api, "POST", "/conversations", { owner: "mallory" }, { "x-auth-user": "alice" });
      expect(ownerOf(sessions, res)).toBe("alice");
    });
  });

  // GET /conversations and the /conversations/events stream are served by the conversation-router and covered in its tests.

  // Star and title PATCHes are served by the conversation-router, which owns those columns.
  it("GET /conversations/:id serves the star the router wrote, not the stale memory copy", async () => {
    const sessions = fakeSessions();
    sessions.refreshRouterMeta = vi.fn(async (id: string) => {
      (sessions.get(id) as { starred?: boolean }).starred = true;
    });
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { status, json } = await call(api, "GET", "/conversations/c1");
    expect(status).toBe(200);
    expect((json as any).starred).toBe(true);
  });


  it("GET /conversations/:id/resources returns the workspace size when wired", async () => {
    const size = { requests: { cpu: "500m", memory: "1Gi" }, limits: { memory: "4Gi" } };
    const api = createManagementApi({
      sessions: fakeSessions(),
      store: fakeStore([]),
      server: stubServer,
      answerInterrupt: async () => ({ ok: true }),
      workspaceResources: async () => size,
    });
    const { status, json } = await call(api, "GET", "/conversations/c1/resources");
    expect(status).toBe(200);
    expect((json as any).resources).toEqual(size);
  });

  it("GET /conversations/:id/resources -> {resources:null} when unwired (fake/no-broker)", async () => {
    const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { status, json } = await call(api, "GET", "/conversations/c1/resources");
    expect(status).toBe(200);
    expect((json as any).resources).toBeNull();
  });

  it("GET /conversations/:id/resources -> null on a getter error (never 500s the tab)", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(),
      store: fakeStore([]),
      server: stubServer,
      answerInterrupt: async () => ({ ok: true }),
      workspaceResources: async () => {
        throw new Error("broker down");
      },
    });
    const { status, json } = await call(api, "GET", "/conversations/c1/resources");
    expect(status).toBe(200);
    expect((json as any).resources).toBeNull();
  });

  it("GET /conversations/:id/resources carries pendingRestart, null when nothing is pending", async () => {
    const sessions = fakeSessions();
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    expect((await call(api, "GET", "/conversations/c1/resources")).json).toMatchObject({ pendingRestart: null });
    sessions.pendingRestart = vi.fn(async () => ({ image: { from: "os:old", to: "os:new" } }));
    const { json } = await call(api, "GET", "/conversations/c1/resources");
    expect((json as any).pendingRestart).toEqual({ image: { from: "os:old", to: "os:new" } });
  });

  it("POST /conversations/:id/restart returns the restart result", async () => {
    const sessions = fakeSessions();
    const result = { fromImage: "os:old", toImage: "os:new", imageCurrent: true, sizeApplied: false, ready: true };
    sessions.restartWorkspace = vi.fn(async () => result);
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { status, json } = await call(api, "POST", "/conversations/c1/restart");
    expect(status).toBe(200);
    expect(json).toEqual(result);
  });

  it("POST /conversations/:id/restart maps a run in flight to 409", async () => {
    const sessions = fakeSessions();
    sessions.restartWorkspace = vi.fn(async () => {
      throw Object.assign(new Error("conversation c2 is running in this workspace"), { code: 409 });
    });
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { status, json } = await call(api, "POST", "/conversations/c1/restart");
    expect(status).toBe(409);
    expect((json as any).error).toContain("c2 is running");
  });

  it("POST /conversations/:id/restart 403s for another user's conversation", async () => {
    const sessions = fakeSessions();
    (sessions.get("c1") as any).owner = "bob";
    sessions.restartWorkspace = vi.fn();
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { status } = await call(api, "POST", "/conversations/c1/restart", undefined, { "x-auth-user": "alice" });
    expect(status).toBe(403);
    expect(sessions.restartWorkspace).not.toHaveBeenCalled();
  });

  it("POST /conversations/:id/restart lets an anonymous caller restart an owned conversation only in single-user mode", async () => {
    const restart = async (authEnforced: boolean) => {
      const sessions = fakeSessions();
      (sessions.get("c1") as any).owner = "bob";
      sessions.restartWorkspace = vi.fn(async () => ({}) as never);
      const api = createManagementApi({
        sessions,
        store: fakeStore([]),
        server: stubServer,
        answerInterrupt: async () => ({ ok: true }),
        authEnforced,
      });
      return (await call(api, "POST", "/conversations/c1/restart")).status;
    };
    expect(await restart(false)).toBe(200);
    expect(await restart(true)).toBe(403);
  });

  it("GET /whoami returns the caller's identity (header)", async () => {
    const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const me = await call(api, "GET", "/whoami", undefined, { "x-auth-user": "alice", "x-auth-email": "a@x.io" });
    expect(me.json).toEqual({ id: "alice", email: "a@x.io", anonymous: false, roles: [] });
  });

  it("GET /whoami is anonymous when no header is set", async () => {
    const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const me = await call(api, "GET", "/whoami");
    expect(me.json).toEqual({ id: "anonymous", email: null, anonymous: true, roles: [] });
  });

  it("GET /whoami carries the upload caps in a separate limits block", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(),
      store: fakeStore([]),
      server: stubServer,
      answerInterrupt: async () => ({ ok: true }),
      uploadLimits: { maxFileBytes: 100 * 1024 * 1024, maxFilesPerMessage: 2 },
    });
    const me = await call(api, "GET", "/whoami", undefined, { "x-auth-user": "alice" });
    expect(me.json).toEqual({
      id: "alice",
      email: null,
      anonymous: false,
      roles: [],
      limits: { maxFileBytes: 100 * 1024 * 1024, maxFilesPerMessage: 2 },
    });
  });

  it("GET /whoami carries the default conversation lifetime", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(),
      store: fakeStore([]),
      server: stubServer,
      answerInterrupt: async () => ({ ok: true }),
      defaultLifetimeHours: 720,
    });
    const me = await call(api, "GET", "/whoami", undefined, { "x-auth-user": "alice" });
    expect(me.json).toMatchObject({ retention: { defaultLifetimeHours: 720 } });
  });

  // --- GET /users/by-email (external-user identity mapping) --------------------

  const fakeIdentity = (byEmail: Record<string, string>) =>
    ({
      get: async () => undefined,
      put: async () => {},
      getByEmail: async (email: string) => {
        const id = byEmail[email.trim().toLowerCase()];
        return id ? { id } : undefined;
      },
      list: async (limit = 500, query = "") =>
        Object.entries(byEmail)
          .filter(([email]) => email.includes(query))
          .slice(0, limit)
          .map(([email, id]) => ({ id, email, name: undefined, updatedAt: undefined })),
      close: async () => {},
    }) as never;

  it("GET /users/by-email returns the Scooter user id for a matching email", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
      identityStore: fakeIdentity({ "alice@example.com": "user-alice" }),
    });
    const res = await call(api, "GET", "/users/by-email?email=Alice@Example.com");
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ id: "user-alice" });
  });

  it("GET /users/by-email 404s an unmatched email", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
      identityStore: fakeIdentity({ "alice@example.com": "user-alice" }),
    });
    expect((await call(api, "GET", "/users/by-email?email=bob@example.com")).status).toBe(404);
  });

  it("GET /users/by-email answers a platform service or an admin, not a signed-in user", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
      identityStore: fakeIdentity({ "alice@example.com": "user-alice" }), roles: adminRoles(),
      authEnforced: true, serviceCaller: async (req) => req.headers.authorization === "Bearer svc",
    });
    const q = "/users/by-email?email=alice@example.com";
    expect((await call(api, "GET", q, undefined, { "x-auth-user": "bob" })).status).toBe(403);
    expect((await call(api, "GET", q, undefined, { authorization: "Bearer svc" })).json).toEqual({ id: "user-alice" });
    expect((await call(api, "GET", q, undefined, ADMIN)).json).toEqual({ id: "user-alice" });
  });

  it("GET /users/by-email 400s a missing email, 404s when no store is wired", async () => {
    const noStore = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    expect((await call(noStore, "GET", "/users/by-email")).status).toBe(400);
    expect((await call(noStore, "GET", "/users/by-email?email=x@y.io")).status).toBe(404);
  });

  // --- GET /users (settings Users page) ----------------------------------------

  it("GET /users lists the learned users when an identity store is wired", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
      identityStore: fakeIdentity({ "alice@example.com": "user-alice", "bob@example.com": "user-bob" }),
      roles: adminRoles(),
    });
    const { status, json } = await call(api, "GET", "/users", undefined, ADMIN);
    expect(status).toBe(200);
    expect((json as { configured: boolean }).configured).toBe(true);
    expect((json as { users: Array<{ id: string }> }).users.map((u) => u.id).sort()).toEqual(["user-alice", "user-bob"]);
  });

  it("GET /users?q= returns only matching users for the role picker", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
      identityStore: fakeIdentity({ "alice@example.com": "user-alice", "bob@example.com": "user-bob" }),
      roles: adminRoles(),
    });
    const { json } = await call(api, "GET", "/users?q=bob", undefined, ADMIN);
    expect((json as { users: Array<{ id: string }> }).users.map((u) => u.id)).toEqual(["user-bob"]);
  });

  it("GET /users 501s (configured:false via the client) when no identity store is wired", async () => {
    const noStore = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), roles: adminRoles() });
    const res = await call(noStore, "GET", "/users", undefined, ADMIN);
    expect(res.status).toBe(501);
    expect((res.json as { error: string }).error).toMatch(/identity store not configured/);
  });


  // --- Roles: the admin gate and the Roles tab's member API -----------------------

  it("GET /users is for admins only", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
      identityStore: fakeIdentity({}), roles: adminRoles(),
    });
    expect((await call(api, "GET", "/users", undefined, { "x-auth-user": "bob" })).status).toBe(403);
    expect((await call(api, "GET", "/users")).status).toBe(403);
    const unwired = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
      identityStore: fakeIdentity({}),
    });
    expect((await call(unwired, "GET", "/users", undefined, ADMIN)).status).toBe(403);
  });

  it("GET /whoami lists the caller's roles, matched by email or id", async () => {
    const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), roles: adminRoles() });
    expect((await call(api, "GET", "/whoami", undefined, ADMIN)).json).toMatchObject({ roles: ["admin", "ops"] });
    expect((await call(api, "GET", "/whoami", undefined, { "x-auth-user": "u-ops" })).json).toMatchObject({ roles: ["ops"] });
  });

  it("admins add and remove members, but never the locked ones from config", async () => {
    const nudges: number[] = [];
    const store = createMemoryRoleMemberStore();
    const roles = adminRoles(store);
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
      roles, roleMembers: store, onRolesChanged: async () => void nudges.push(1),
    });
    const bob = { "x-auth-user": "bob", "x-auth-email": "bob@example.com" };

    expect((await call(api, "POST", "/roles/ops/members", { member: "bob@example.com" }, bob)).status).toBe(403);
    expect((await call(api, "POST", "/roles/ops/members", { member: "Bob@Example.com" }, ADMIN)).status).toBe(201);
    expect((await call(api, "POST", "/roles/ops/members", { member: "bob@example.com" }, ADMIN)).status).toBe(409);
    expect((await call(api, "POST", "/roles/ops/members", { member: "role:admin" }, ADMIN)).status).toBe(400);
    expect((await call(api, "POST", "/roles/nope/members", { member: "x@y.io" }, ADMIN)).status).toBe(404);
    expect((await call(api, "POST", "/roles/admin/members", { member: "admin@example.com" }, ADMIN)).status).toBe(409);
    expect(nudges).toHaveLength(1);
    // The new member takes effect at once.
    expect((await call(api, "GET", "/whoami", undefined, bob)).json).toMatchObject({ roles: ["ops"] });

    const listed = await call(api, "GET", "/roles", undefined, ADMIN);
    expect(listed.json).toMatchObject({
      configurable: true,
      roles: [
        { name: "admin", locked: ["admin@example.com"], added: [] },
        { name: "ops", locked: ["user:u-ops", "role:admin"], added: [{ member: "bob@example.com", addedBy: "u-admin" }] },
      ],
    });

    expect((await call(api, "DELETE", "/roles/admin/members/admin%40example.com", undefined, ADMIN)).status).toBe(409);
    expect((await call(api, "DELETE", "/roles/ops/members/bob%40example.com", undefined, ADMIN)).status).toBe(204);
    expect((await call(api, "DELETE", "/roles/ops/members/bob%40example.com", undefined, ADMIN)).status).toBe(404);
    expect((await call(api, "GET", "/whoami", undefined, bob)).json).toMatchObject({ roles: [] });
  });

  it("an empty admin role makes nobody admin", async () => {
    const roles = new RoleDirectory(parseRoles("{}"));
    const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), roles });
    expect((await call(api, "GET", "/roles", undefined, ADMIN)).status).toBe(403);
  });
  it("GET /models returns the catalog (default + available + hints)", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
      models: { default: "opus", available: ["opus", "sonnet"], hints: { sonnet: "fast/cheap" } },
    });
    const { status, json } = await call(api, "GET", "/models");
    expect(status).toBe(200);
    expect(json).toEqual({
      default: "opus", defaultProvider: null, available: ["opus", "sonnet"], hints: { sonnet: "fast/cheap" },
      providers: {}, // id -> provider tags offering it; {} when the deployment doesn't tag
      // id -> the providers it is the default for, so a UI marks "(default)" per group.
      defaultFor: {},
    });
  });

  it("GET /models is never cached, so a changed default shows on reload", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
      models: { default: "opus", available: ["opus", "sonnet"] },
    });
    const { status, headers } = await callRaw(api, "GET", "/models");
    expect(status).toBe(200);
    expect(headers["Cache-Control"]).toBe("no-store");
  });

  it("GET /models defaults hints to {} when unset", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
      models: { default: "opus", available: ["opus"] },
    });
    const { json } = await call(api, "GET", "/models");
    expect(json).toEqual({
      default: "opus", defaultProvider: null, available: ["opus"], hints: {}, providers: {}, defaultFor: {},
    });
  });

  it("GET /models carries defaultFor, so a UI can mark the default PER PROVIDER", async () => {
    // A model that is the default on one provider must not be labelled "(default)" under every group.
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
      models: {
        default: "opus",
        available: ["opus", "sonnet"],
        providers: { opus: ["byoc", "cloud"], sonnet: ["cloud"] },
        defaultFor: { opus: ["byoc"], sonnet: ["cloud"] },
      },
    });
    const { json } = await call(api, "GET", "/models");
    expect((json as { defaultFor: Record<string, string[]> }).defaultFor).toEqual({
      opus: ["byoc"],
      sonnet: ["cloud"],
    });
  });

  it("GET /models resolves the default for the caller and conversation", async () => {
    // A connected BYOC container serves the run, so its model is the default, not the floor's.
    const resolveDefault = vi.fn(async () => ({ model: "claude-opus-5-5", provider: "byoc" }));
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
      resolveUser: () => ({ id: "alice", anonymous: false }),
      models: { default: "grok", available: ["grok", "claude-opus-5-5"], resolveDefault },
    });
    const { json } = await call(api, "GET", "/models?conversation=c1");
    expect(resolveDefault).toHaveBeenCalledWith("alice", "c1");
    expect(json).toMatchObject({ default: "claude-opus-5-5", defaultProvider: "byoc" });
  });

  it("GET /models keeps the static default when resolving fails", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
      models: { default: "grok", available: ["grok", "opus"], resolveDefault: async () => { throw new Error("controller down"); } },
    });
    const { status, json } = await call(api, "GET", "/models");
    expect(status).toBe(200);
    expect(json).toMatchObject({ default: "grok", defaultProvider: null });
  });

  it("POST /conversations/:id/suspend + resume flip status", async () => {
    const sessions = fakeSessions();
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const s = await call(api, "POST", "/conversations/c1/suspend");
    expect((s.json as any).status).toBe("suspended");
    const r = await call(api, "POST", "/conversations/c1/resume");
    expect((r.json as any).status).toBe("running");
  });

  it("POST /conversations/:id/compact compacts (202) then revives", async () => {
    const sessions = fakeSessions();
    const compact = vi.fn(async () => ({ summarizedTurns: 8, keptRuns: 3 }));
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), compact });
    const { status, json } = await call(api, "POST", "/conversations/c1/compact");
    expect(status).toBe(202);
    expect((json as any).compacted).toBe(true);
    expect(compact).toHaveBeenCalledWith("c1");
    expect(sessions.revive).toHaveBeenCalledWith("c1"); // revive AFTER a successful compact
  });

  it("POST compact → 200 compacted:false when too short (no revive)", async () => {
    const sessions = fakeSessions();
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), compact: async () => null });
    const { status, json } = await call(api, "POST", "/conversations/c1/compact");
    expect(status).toBe(200);
    expect((json as any).compacted).toBe(false);
    expect(sessions.revive).not.toHaveBeenCalled();
  });

  it("POST compact → 502 on a summarizer failure, conversation untouched (no revive)", async () => {
    const sessions = fakeSessions();
    const api = createManagementApi({
      sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
      compact: async () => { throw new Error("LLM down"); },
    });
    const { status } = await call(api, "POST", "/conversations/c1/compact");
    expect(status).toBe(502);
    expect(sessions.revive).not.toHaveBeenCalled();
  });

  it("POST compact → 501 when compaction is unwired (no token)", async () => {
    const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    expect((await call(api, "POST", "/conversations/c1/compact")).status).toBe(501);
  });

  it("POST /conversations/:id/messages prompts the thread", async () => {
    const sessions = fakeSessions();
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { status } = await call(api, "POST", "/conversations/c1/messages", { text: "do it" });
    expect(status).toBe(202);
    expect(sessions.enqueueByThread).toHaveBeenCalledWith("c1", "do it", undefined, PRIORITY_INTERRUPT);
  });

  it("POST /conversations/:id/messages with a source queues a system event", async () => {
    const sessions = fakeSessions();
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { status } = await call(api, "POST", "/conversations/c1/messages", { text: "a remark", source: "files" });
    expect(status).toBe(202);
    expect(sessions.enqueueByThread).toHaveBeenCalledWith("c1", "a remark", "files", PRIORITY_INTERRUPT);
  });

  it("POST /conversations/:id/messages from a workspace gets the workspace source", async () => {
    const sessions = fakeSessions();
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { status } = await call(api, "POST", "/conversations/c1/messages", { text: "go on" }, { "x-scooter-caller": "sandbox" });
    expect(status).toBe(202);
    expect(sessions.enqueueByThread).toHaveBeenCalledWith("c1", "go on", WORKSPACE_SOURCE, PRIORITY_INTERRUPT);
  });

  it("POST /conversations/:id/messages from a workspace keeps its own source", async () => {
    const sessions = fakeSessions();
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    await call(api, "POST", "/conversations/c1/messages", { text: "a remark", source: "files" }, { "x-scooter-caller": "sandbox" });
    expect(sessions.enqueueByThread).toHaveBeenCalledWith("c1", "a remark", "files", PRIORITY_INTERRUPT);
  });

  it.each(["github", "slack", "ui", "resume", "Files", "", "a b"])(
    "POST /conversations/:id/messages refuses source %j",
    async (source) => {
      const sessions = fakeSessions();
      const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
      const { status } = await call(api, "POST", "/conversations/c1/messages", { text: "x", source });
      expect(status).toBe(400);
      expect(sessions.enqueueByThread).not.toHaveBeenCalled();
    },
  );

  describe("POST /conversations/:id/notifications", () => {
    const withBus = () => {
      const published: unknown[] = [];
      const notify = { publish: vi.fn(async (e: unknown) => (published.push(e), true)) } as unknown as NotificationBus;
      const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), notify });
      return { api, published };
    };

    it("publishes an event for the conversation, linked so it subscribes on first sight", async () => {
      const { api, published } = withBus();
      const { status } = await call(api, "POST", "/conversations/c1/notifications", { topic: "sandbox.build", title: "Build done", body: "ok", dedupe_key: "b1" });
      expect(status).toBe(202);
      expect(published).toEqual([
        expect.objectContaining({
          topic: "sandbox.build",
          source: "sandbox",
          resource: "sandbox:self",
          conversationId: "c1",
          linked: ["c1"],
          title: "Build done",
          body: "ok",
          dedupeKey: "c1:b1",
        }),
      ]);
    });

    it.each([
      [{ topic: "github.push", title: "x" }],
      [{ topic: "sandbox", title: "x" }],
      [{ topic: "Sandbox.x", title: "x" }],
      [{ topic: "sandbox.build", title: "" }],
      [{ topic: "sandbox.build", title: "x", resource: "github:repo:o/r" }],
      [{ topic: "sandbox.build", title: "x", data: [1] }],
    ])("refuses %j", async (body) => {
      const { api, published } = withBus();
      expect((await call(api, "POST", "/conversations/c1/notifications", body)).status).toBe(400);
      expect(published).toEqual([]);
    });

    it("404s an unknown conversation and 501s without a bus", async () => {
      const { api } = withBus();
      expect((await call(api, "POST", "/conversations/nope/notifications", { topic: "sandbox.x", title: "x" })).status).toBe(404);
      const bare = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
      expect((await call(bare, "POST", "/conversations/c1/notifications", { topic: "sandbox.x", title: "x" })).status).toBe(501);
    });
  });

  describe("the subscriptions panel", () => {
    const withStore = async () => {
      const store = createMemoryNotificationStore();
      const notify = { store, publish: vi.fn() } as unknown as NotificationBus;
      const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), notify });
      const base = { conversationId: "c1", kind: "linked" as const, filter: {}, delivery: "wake" as const, once: false };
      const implicit = await store.upsertSubscription({ ...base, topic: "github.*", resource: "github:pull_request:o/r#1", createdBy: "implicit" }, 0);
      const mine = await store.upsertSubscription({ ...base, topic: "github.push", resource: "github:repo:o/r", createdBy: "agent" }, 0);
      return { api, store, implicit, mine };
    };

    it("lists the conversation's subscriptions and unread count", async () => {
      const { api } = await withStore();
      const { status, json } = await call(api, "GET", "/conversations/c1/subscriptions");
      expect(status).toBe(200);
      expect((json as { subscriptions: unknown[]; unread: number }).subscriptions).toHaveLength(2);
      expect((json as { unread: number }).unread).toBe(0);
    });

    it("mutes an implicit subscription and removes the agent's own", async () => {
      const { api, store, implicit, mine } = await withStore();
      expect((await call(api, "DELETE", `/conversations/c1/subscriptions/${implicit.id}`)).status).toBe(200);
      expect((await store.getSubscription("c1", implicit.id))?.delivery).toBe("off");
      expect((await call(api, "DELETE", `/conversations/c1/subscriptions/${mine.id}`)).status).toBe(200);
      expect(await store.getSubscription("c1", mine.id)).toBeUndefined();
      expect((await call(api, "DELETE", "/conversations/c1/subscriptions/sub_nope")).status).toBe(404);
    });
  });

  it("GET /conversations/:id/history returns the event log", async () => {
    const events: AguiEvent[] = [
      { type: "RUN_STARTED", threadId: "c1", runId: "r" },
      { type: "RUN_FINISHED", threadId: "c1", runId: "r" },
    ];
    const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore(events), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { json } = await call(api, "GET", "/conversations/c1/history");
    expect((json as any).events).toHaveLength(2);
  });

  it("GET /conversations/:id/tail?runs=N windows the log to the last N runs", async () => {
    const mkRun = (n: number): AguiEvent[] => [
      { type: "RUN_STARTED", threadId: "c1", runId: `r${n}` },
      { type: "TEXT_MESSAGE_START", messageId: `m${n}`, role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: `m${n}`, delta: `t${n}` },
      { type: "TEXT_MESSAGE_END", messageId: `m${n}` },
      { type: "RUN_FINISHED", threadId: "c1", runId: `r${n}` },
    ];
    const events = [...mkRun(1), ...mkRun(2), ...mkRun(3)];
    const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore(events), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { json } = await call(api, "GET", "/conversations/c1/tail?runs=1");
    const body = json as any;
    expect(body.runs).toBe(1);
    // Only the last run's events, via the read-all + tailByRuns fallback since this store has no readEventsTail.
    expect(body.events[0]).toMatchObject({ type: "RUN_STARTED", runId: "r3" });
    expect(body.events.filter((e: any) => e.type === "RUN_STARTED")).toHaveLength(1);
  });

  // --- image assets route (multimodal replay) ---------------------------------

  function fakeAssets() {
    return {
      read: vi.fn(async (id: string, assetId: string) =>
        id === "c1" && assetId === "img1.png" ? { data: Buffer.from([1, 2, 3, 4]), mimeType: "image/png" } : null,
      ),
      put: vi.fn(),
      clear: vi.fn(),
      urlFor: (id: string, assetId: string) => `/conversations/${id}/assets/${assetId}`,
    } as never;
  }

  it("GET /conversations/:id/assets/:assetId streams the bytes with the right content-type", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), assets: fakeAssets(),
    });
    const { status, headers, body } = await callRaw(api, "GET", "/conversations/c1/assets/img1.png");
    expect(status).toBe(200);
    expect(headers["Content-Type"]).toBe("image/png");
    expect(body.equals(Buffer.from([1, 2, 3, 4]))).toBe(true);
  });

  it("GET assets serves a byte range so a video can seek", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), assets: fakeAssets(),
    });
    const full = await callRaw(api, "GET", "/conversations/c1/assets/img1.png");
    expect(full.headers["Accept-Ranges"]).toBe("bytes");
    const part = await callRaw(api, "GET", "/conversations/c1/assets/img1.png", { range: "bytes=1-2" });
    expect(part.status).toBe(206);
    expect(part.headers["Content-Range"]).toBe("bytes 1-2/4");
    expect(part.headers["Content-Length"]).toBe("2");
    expect(part.body.equals(Buffer.from([2, 3]))).toBe(true);
    const bad = await callRaw(api, "GET", "/conversations/c1/assets/img1.png", { range: "bytes=9-" });
    expect(bad.status).toBe(416);
    expect(bad.headers["Content-Range"]).toBe("bytes */4");
  });

  it("parseByteRange handles open, suffix, clamped and unsatisfiable ranges", () => {
    expect(parseByteRange("bytes=0-", 10)).toEqual([0, 9]);
    expect(parseByteRange("bytes=-3", 10)).toEqual([7, 9]);
    expect(parseByteRange("bytes=-30", 10)).toEqual([0, 9]);
    expect(parseByteRange("bytes=5-99", 10)).toEqual([5, 9]);
    expect(parseByteRange("bytes=10-", 10)).toBeNull();
    expect(parseByteRange("bytes=4-2", 10)).toBeNull();
    expect(parseByteRange("bytes=0-1,4-5", 10)).toBeNull();
    expect(parseByteRange("bytes=-", 10)).toBeNull();
    expect(parseByteRange("items=0-1", 10)).toBeNull();
  });

  it("GET assets 404s an unknown asset", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), assets: fakeAssets(),
    });
    const { status } = await callRaw(api, "GET", "/conversations/c1/assets/nope.png");
    expect(status).toBe(404);
  });

  it("GET assets 404s when assets are not enabled", async () => {
    const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { status } = await callRaw(api, "GET", "/conversations/c1/assets/img1.png");
    expect(status).toBe(404);
  });

  // The ?scope filter and list-level sources enrichment live in the conversation-router; the per-conversation links routes live here.

  it("POST then GET /conversations/:id/links round-trips an external link", async () => {
    const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const post = await call(api, "POST", "/conversations/c1/links", {
      source: "github",
      resourceType: "pull_request",
      url: "https://github.com/example-org/example-app/pull/203",
      title: "example-org/example-app #203",
    });
    expect(post.status).toBe(201);
    const { json } = await call(api, "GET", "/conversations/c1/links");
    expect((json as any).links).toHaveLength(1);
    expect((json as any).links[0]).toMatchObject({ source: "github", resourceType: "pull_request" });
  });

  it("POST /conversations/:id/links answers 409 when another conversation owns the resource", async () => {
    const store = { ...fakeStore([]), addLink: async () => ({ ownerConversationId: "c0" }) };
    const api = createManagementApi({ sessions: fakeSessions(), store, server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const post = await call(api, "POST", "/conversations/c1/links", {
      source: "slack",
      resourceType: "thread",
      ref: { channel: "C1", threadTs: "1.2" },
    });
    expect(post.status).toBe(409);
    expect(post.json).toMatchObject({ conversationId: "c0" });
  });

  it("POST /conversations/:id/links rejects a missing source/type", async () => {
    const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { status } = await call(api, "POST", "/conversations/c1/links", { url: "x" });
    expect(status).toBe(400);
  });

  it("links routes resolve the broker's SHORT id to the full conversation", async () => {
    // The broker identifies the conversation by the short DNS hash from the SA token, so a link posted under it must land on the full conversation.
    const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const short = shortIdOf("c1");
    const post = await call(api, "POST", `/conversations/${short}/links`, {
      source: "github",
      resourceType: "pr",
      url: "https://github.com/example-org/example-app/pull/7",
    });
    expect(post.status).toBe(201);
    // Readable back under both the short id and the full threadId.
    const viaShort = await call(api, "GET", `/conversations/${short}/links`);
    const viaFull = await call(api, "GET", "/conversations/c1/links");
    expect((viaShort.json as any).links).toHaveLength(1);
    expect((viaFull.json as any).links).toHaveLength(1);
    expect((viaFull.json as any).links[0].url).toBe("https://github.com/example-org/example-app/pull/7");
  });

  it("accepts a link for a NOT-YET-EXISTENT conversation (the Slack on_created pre-run flow)", async () => {
    // The Slack webhook registers the thread link before /agui creates the session, so the POST must be written under the raw id.
    const store = fakeStore([]);
    const api = createManagementApi({ sessions: fakeSessions(), store, server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const threadId = "brand-new-thread-uuid";
    const post = await call(api, "POST", `/conversations/${threadId}/links`, {
      source: "slack",
      resourceType: "thread",
      title: "#eng thread",
      ref: { channel: "C1", threadTs: "1700.5" },
    });
    expect(post.status).toBe(201);
    // Readable back under the id the conversation will be keyed by.
    const { json } = await call(api, "GET", `/conversations/${threadId}/links`);
    expect((json as any).links).toHaveLength(1);
    expect((json as any).links[0]).toMatchObject({ source: "slack", resourceType: "thread" });
  });

  describe("service-only routes under AUTH_ENFORCE", () => {
    const SVC = { authorization: "Bearer svc" };
    const enforced = (serviceCaller?: (req: IncomingMessage) => Promise<boolean>) => {
      const raiseInterrupt = vi.fn();
      const c = conv({ id: "c1", threadId: "c1", bridge: { raiseInterrupt, withdrawInterrupt: () => true } as never });
      const sessions = { ...fakeSessions(), get: (id: string) => (id === "c1" ? c : undefined) } as unknown as SessionManager;
      const api = createManagementApi({
        sessions,
        store: fakeStore([]),
        server: stubServer,
        answerInterrupt: async () => ({ ok: true }),
        authEnforced: true,
        serviceCaller,
        resourceLookup: { lookup: async () => ({ source: "slack" }) },
      });
      return { api, raiseInterrupt };
    };
    const isService = async (req: IncomingMessage) => req.headers.authorization === "Bearer svc";
    const link = { source: "github", resourceType: "pr", url: "https://example.com/pr/1" };
    const routes: Array<[string, string, unknown?]> = [
      ["POST", "/conversations/c1/links", link],
      ["POST", "/conversations/c1/approvals/aws", { request_id: "r1", message: "m" }],
      ["DELETE", "/conversations/c1/approvals/aws/r1"],
      ["GET", "/conversations/c1/resource-map"],
    ];

    it.each(routes)("%s %s refuses a caller without a service token", async (method, path, body) => {
      const { api, raiseInterrupt } = enforced(isService);
      expect((await call(api, method, path, body, { authorization: "Bearer user" })).status).toBe(403);
      expect(raiseInterrupt).not.toHaveBeenCalled();
    });

    it.each(routes)("%s %s accepts a verified service caller", async (method, path, body) => {
      const { api } = enforced(isService);
      expect((await call(api, method, path, body, SVC)).status).toBeLessThan(300);
    });

    it("refuses everyone when no service verifier is wired", async () => {
      const { api } = enforced();
      expect((await call(api, "POST", "/conversations/c1/links", link, SVC)).status).toBe(403);
    });

    it("a verifier that throws counts as not a service", async () => {
      const { api } = enforced(async () => {
        throw new Error("tokenreview down");
      });
      expect((await call(api, "POST", "/conversations/c1/links", link, SVC)).status).toBe(403);
    });
  });

  describe("identity links", () => {
    const BROKER = { authorization: "Bearer broker" };
    const linked = (brokerCaller?: (req: IncomingMessage) => Promise<boolean>) => {
      const identityRegistry = createMemoryIdentityRegistry();
      const api = createManagementApi({
        sessions: fakeSessions(),
        store: fakeStore([]),
        server: stubServer,
        answerInterrupt: async () => ({ ok: true }),
        authEnforced: true,
        // A service that may reach conversations is not thereby the broker.
        serviceCaller: async () => true,
        brokerCaller,
        identityRegistry,
      });
      return { api, identityRegistry };
    };
    const isBroker = async (req: IncomingMessage) => req.headers.authorization === "Bearer broker";
    const userOf = (reg: ReturnType<typeof createMemoryIdentityRegistry>, externalId: string) =>
      [...reg.rows.values()].find((r) => r.externalId === externalId)?.scooterUser;

    it("links an account to the user, freeing the user's previous account", async () => {
      const { api, identityRegistry } = linked(isBroker);
      await identityRegistry.upsert({ provider: "github", externalId: "7", handle: "octo" });
      const put = (id: string) =>
        call(api, "PUT", "/identity-links/github/alice", { externalId: id, handle: `h${id}` }, BROKER);
      expect((await put("7")).status).toBe(204);
      expect(userOf(identityRegistry, "7")).toBe("alice");
      expect((await put("8")).status).toBe(204);
      expect(userOf(identityRegistry, "7")).toBeUndefined();
      expect(userOf(identityRegistry, "8")).toBe("alice");
    });

    it("unlinks the user's account", async () => {
      const { api, identityRegistry } = linked(isBroker);
      await call(api, "PUT", "/identity-links/gitlab/alice", { externalId: "5", handle: "al" }, BROKER);
      expect((await call(api, "DELETE", "/identity-links/gitlab/alice", undefined, BROKER)).status).toBe(204);
      expect(userOf(identityRegistry, "5")).toBeUndefined();
    });

    it.each([
      ["PUT", { externalId: "7", handle: "octo" }],
      ["DELETE", undefined],
    ])("%s refuses any caller but the broker", async (method, body) => {
      const { api, identityRegistry } = linked(isBroker);
      const res = await call(api, method, "/identity-links/github/alice", body, { authorization: "Bearer svc" });
      expect(res.status).toBe(403);
      expect(identityRegistry.rows.size).toBe(0);
      expect((await call(linked().api, method, "/identity-links/github/alice", body, BROKER)).status).toBe(403);
    });

    it("keeps a named connection's account apart from the forge's", async () => {
      const { api, identityRegistry } = linked(isBroker);
      await call(api, "PUT", "/identity-links/github/alice", { externalId: "7", handle: "dotcom" }, BROKER);
      expect((await call(api, "PUT", "/identity-links/github%3Awork/alice", { externalId: "7", handle: "ghes" }, BROKER)).status).toBe(204);
      expect([...identityRegistry.rows.values()].map((r) => [r.provider, r.scooterUser]).sort()).toEqual([
        ["github", "alice"],
        ["github:work", "alice"],
      ]);
      expect((await call(api, "DELETE", "/identity-links/github%3Awork/alice", undefined, BROKER)).status).toBe(204);
      expect(userOf(identityRegistry, "7")).toBe("alice");
    });

    it("rejects an unknown provider or a missing id", async () => {
      const { api } = linked(isBroker);
      expect((await call(api, "PUT", "/identity-links/slack/alice", { externalId: "U1", handle: "a" }, BROKER)).status).toBe(400);
      expect((await call(api, "PUT", "/identity-links/github%3AWork/alice", { externalId: "U1", handle: "a" }, BROKER)).status).toBe(400);
      expect((await call(api, "PUT", "/identity-links/github/alice", { handle: "a" }, BROKER)).status).toBe(400);
    });
  });

  // --- workspace file I/O for contribs ------------------------------------------

  const baseDeps = () => ({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });

  it("POST /conversations/:id/files writes to the caller's dir and returns the path", async () => {
    const writeWorkspaceFile = vi.fn(async (_id: string, f: { dir: string; name: string }) => `${f.dir}/${f.name}`);
    const api = createManagementApi({ ...baseDeps(), writeWorkspaceFile });
    const { status, json } = await call(api, "POST", "/conversations/c1/files", { dir: "/workspace/out", name: "cat.png", data: "YWJj" });
    expect(status).toBe(201);
    expect((json as any).path).toBe("/workspace/out/cat.png");
    expect(writeWorkspaceFile).toHaveBeenCalledWith("c1", { dir: "/workspace/out", name: "cat.png", data: "YWJj" });
  });

  it("POST /conversations/:id/files rejects a missing field or a dir outside /workspace", async () => {
    const writeWorkspaceFile = vi.fn();
    const api = createManagementApi({ ...baseDeps(), writeWorkspaceFile });
    expect((await call(api, "POST", "/conversations/c1/files", { dir: "/workspace", name: "a" })).status).toBe(400);
    expect((await call(api, "POST", "/conversations/c1/files", { dir: "/workspace/../etc", name: "a", data: "YQ==" })).status).toBe(400);
    expect((await call(api, "POST", "/conversations/c1/files", { dir: "/tmp", name: "a", data: "YQ==" })).status).toBe(400);
    expect(writeWorkspaceFile).not.toHaveBeenCalled();
  });

  it("POST /conversations/:id/files 501s when no writer is wired (fake workspace)", async () => {
    const api = createManagementApi(baseDeps());
    const { status } = await call(api, "POST", "/conversations/c1/files", { dir: "/workspace/x", name: "a", data: "YQ==" });
    expect(status).toBe(501);
  });

  it("GET /conversations/:id/files?path=... reads through readWorkspaceFile", async () => {
    const readWorkspaceFile = vi.fn(async () => ({ data: "YWJj" }));
    const api = createManagementApi({ ...baseDeps(), readWorkspaceFile });
    const { status, json } = await call(api, "GET", "/conversations/c1/files?path=/workspace/uploads/cat.png");
    expect(status).toBe(200);
    expect((json as any).data).toBe("YWJj");
    expect(readWorkspaceFile).toHaveBeenCalledWith("c1", "/workspace/uploads/cat.png");
  });

  it("GET /conversations/:id/files refuses a path outside /workspace and 404s a reader error", async () => {
    const readWorkspaceFile = vi.fn(async () => ({ error: "no such file" }));
    const api = createManagementApi({ ...baseDeps(), readWorkspaceFile });
    expect((await call(api, "GET", "/conversations/c1/files?path=/etc/passwd")).status).toBe(400);
    expect((await call(api, "GET", "/conversations/c1/files?path=/workspace/nope.png")).status).toBe(404);
    expect(readWorkspaceFile).toHaveBeenCalledTimes(1);
  });

  it("GET /conversations/:id/files 501s when no reader is wired (fake workspace)", async () => {
    const api = createManagementApi(baseDeps());
    const { status } = await call(api, "GET", "/conversations/c1/files?path=/workspace/x.png");
    expect(status).toBe(501);
  });

  // --- web services (Services panel: list + start) ----------------------------

  function fakeWebServices(over: Partial<Record<string, unknown>> = {}) {
    const running = new Set<string>();
    return {
      list: async () => [{ name: "marimo", displayName: "marimo", port: 2718, basePath: "/c/c1/marimo", unit: "webservice-marimo" }],
      get: async (_id: string, name: string) =>
        name === "marimo" ? { name, displayName: "marimo", port: 2718, basePath: "/c/c1/marimo", unit: "webservice-marimo" } : null,
      isRunning: async (_id: string, name: string) => running.has(name),
      start: async (_id: string, name: string) => { running.add(name); },
      stop: async (_id: string, name: string) => { running.delete(name); },
      logs: async () => "",
      ready: async () => true,
      invalidate: () => {},
      ...over,
    } as never;
  }

  it("GET /conversations/:id/web-services lists services with a URL + running state", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer,
      answerInterrupt: async () => ({ ok: true }), webServices: fakeWebServices(),
    });
    const { status, json } = await call(api, "GET", "/conversations/c1/web-services");
    expect(status).toBe(200);
    const svc = (json as any).services[0];
    expect(svc).toMatchObject({ name: "marimo", running: false });
    expect(svc.url).toBe("/c/c1/marimo/"); // opens under the full threadId
  });

  it("GET web-services?refresh=1 forces a manifest re-read", async () => {
    // The Rescan button re-reads services the agent declared with `scooter-rebuild`.
    const seen: Array<boolean | undefined> = [];
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer,
      answerInterrupt: async () => ({ ok: true }),
      webServices: fakeWebServices({
        list: async (_id: string, opts?: { force?: boolean }) => {
          seen.push(opts?.force);
          return [{ name: "marimo", displayName: "marimo", port: 2718, basePath: "/c/c1/marimo", unit: "webservice-marimo" }];
        },
      }),
    });
    await call(api, "GET", "/conversations/c1/web-services");
    await call(api, "GET", "/conversations/c1/web-services?refresh=1");
    expect(seen).toEqual([false, true]);
  });

  it("GET web-services leaves out an unlisted service (a backend another one frames)", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer,
      answerInterrupt: async () => ({ ok: true }),
      webServices: fakeWebServices({
        list: async () => [
          { name: "notebook", displayName: "Notebook", port: 2720, basePath: "/c/c1/notebook", unit: "webservice-notebook" },
          { name: "marimo", displayName: "marimo", port: 2718, basePath: "/c/c1/marimo", unit: "webservice-marimo", visibleInMenu: false },
        ],
      }),
    });
    const { json } = await call(api, "GET", "/conversations/c1/web-services");
    expect((json as any).services.map((s: any) => s.name)).toEqual(["notebook"]);
  });

  it("GET web-services returns [] when the registry is unwired (fake/local mode)", async () => {
    const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { json } = await call(api, "GET", "/conversations/c1/web-services");
    expect((json as any).services).toEqual([]);
  });

  it("GET /conversations/:id/ready probes actual pod readiness for a running conversation", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer,
      answerInterrupt: async () => ({ ok: true }), webServices: fakeWebServices({ ready: async () => true }),
    });
    const { json } = await call(api, "GET", "/conversations/c1/ready");
    expect(json).toEqual({ ready: true, status: "running" });
  });

  it("GET /ready reports ready:false when the pod exec probe fails (ContainerCreating)", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer,
      answerInterrupt: async () => ({ ok: true }), webServices: fakeWebServices({ ready: async () => false }),
    });
    const { json } = await call(api, "GET", "/conversations/c1/ready");
    expect(json).toEqual({ ready: false, status: "running" });
  });

  it("GET /ready uses the workspaceReady probe when there are no web services (fake workspace)", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer,
      answerInterrupt: async () => ({ ok: true }), workspaceReady: async () => true,
    });
    const { json } = await call(api, "GET", "/conversations/c1/ready");
    expect(json).toEqual({ ready: true, status: "running" });
  });

  it("GET /ready reports ready:false with neither web services nor a workspaceReady probe", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer,
      answerInterrupt: async () => ({ ok: true }),
    });
    const { json } = await call(api, "GET", "/conversations/c1/ready");
    expect(json).toEqual({ ready: false, status: "running" });
  });

  it("POST .../web-services/:name/start starts it (202) and it reads back running", async () => {
    const web = fakeWebServices();
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer,
      answerInterrupt: async () => ({ ok: true }), webServices: web,
    });
    const started = await call(api, "POST", "/conversations/c1/web-services/marimo/start");
    expect(started.status).toBe(202);
    const { json } = await call(api, "GET", "/conversations/c1/web-services");
    expect((json as any).services[0].running).toBe(true);
  });

  it("POST start 404s an unknown service, 404s an unknown conversation", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer,
      answerInterrupt: async () => ({ ok: true }), webServices: fakeWebServices(),
    });
    expect((await call(api, "POST", "/conversations/c1/web-services/nope/start")).status).toBe(404);
    expect((await call(api, "POST", "/conversations/nope/web-services/marimo/start")).status).toBe(404);
  });

  it("POST start maps a systemctl failure to 502", async () => {
    const api = createManagementApi({
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer,
      answerInterrupt: async () => ({ ok: true }),
      webServices: fakeWebServices({ start: async () => { throw new Error("unit failed"); } }),
    });
    const { status } = await call(api, "POST", "/conversations/c1/web-services/marimo/start");
    expect(status).toBe(502);
  });

  it("DELETE /conversations/:id ends it", async () => {
    const sessions = fakeSessions();
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { status } = await call(api, "DELETE", "/conversations/c1");
    expect(status).toBe(204);
    expect(sessions.end).toHaveBeenCalledWith("c1");
  });

  it("DELETE /conversations/:id ends its grants before the conversation", async () => {
    const sessions = fakeSessions();
    const order: string[] = [];
    vi.mocked(sessions.end).mockImplementation(async () => void order.push("end"));
    const grants = { list: vi.fn(), act: vi.fn(), revokeConversation: vi.fn(async (id: string) => void order.push(`revoke ${id}`)) };
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), grants });
    expect((await call(api, "DELETE", "/conversations/c1")).status).toBe(204);
    expect(order).toEqual(["revoke c1", "end"]);
  });

  describe("grants routes", () => {
    const setup = (anonymous = false) => {
      const grants = {
        list: vi.fn(async () => [{ contrib: "k8s", id: "g1" }] as never),
        act: vi.fn(async () => ({ status: 200, json: { grant: { id: "g1" } } })),
        revokeConversation: vi.fn(),
      };
      const api = createManagementApi({
        sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
        resolveUser: () => ({ id: anonymous ? "" : "alice", anonymous }), grants,
      });
      return { api, grants };
    };

    it("lists the grants as the viewer", async () => {
      const { api, grants } = setup();
      expect((await call(api, "GET", "/conversations/c1/grants")).json).toEqual({ grants: [{ contrib: "k8s", id: "g1" }] });
      expect(grants.list).toHaveBeenCalledWith("c1", expect.objectContaining({ id: "alice" }));
    });

    it("relays a verb with its minutes", async () => {
      const { api, grants } = setup();
      const { status } = await call(api, "POST", "/conversations/c1/grants/k8s/g1/extend", { minutes: 60 });
      expect(status).toBe(200);
      expect(grants.act).toHaveBeenCalledWith("c1", "k8s", "g1", "extend", expect.objectContaining({ id: "alice" }), 60);
    });

    it("refuses fractional minutes and anonymous viewers", async () => {
      const { api } = setup();
      expect((await call(api, "POST", "/conversations/c1/grants/k8s/g1/extend", { minutes: 1.5 })).status).toBe(400);
      const anon = setup(true);
      expect((await call(anon.api, "GET", "/conversations/c1/grants")).json).toEqual({ grants: [] });
      expect((await call(anon.api, "POST", "/conversations/c1/grants/k8s/g1/revoke")).status).toBe(403);
      expect(anon.grants.list).not.toHaveBeenCalled();
    });
  });

  it("404 on an unknown conversation", async () => {
    const api = createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { status } = await call(api, "GET", "/conversations/nope");
    expect(status).toBe(404);
  });

  it("GET /conversations/:id hydrates a conversation absent from memory (moved by a rollout) instead of 404ing", async () => {
    // A reconnect landing on a pod that can make the conversation readable from the mirror must not 404.
    const s = fakeSessions();
    const map = new Map<string, Conversation>();
    const sessions = {
      ...s,
      get: (id: string) => map.get(id),
      // Not in memory yet, but hydratable.
      ensureReadable: vi.fn(async (id: string) => { map.set(id, conv({ id, threadId: id, status: "suspended" })); return true; }),
    } as unknown as SessionManager;
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    const { status } = await call(api, "GET", "/conversations/moved-1");
    expect(status).not.toBe(404);
    expect(sessions.ensureReadable).toHaveBeenCalledWith("moved-1");
  });

  describe("POST /conversations/:id/approvals/:contrib (approval interrupt)", () => {
    // A full-UUID conversation with a live bridge, so its short hash differs from its id.
    const UUID = "aee8b191-a4ca-4cb5-81f0-ffd058a89663";
    const SHORT = shortIdOf(UUID);

    const sessionsWithBridge = (opts: { bridge?: boolean } = {}) => {
      const raiseInterrupt = vi.fn();
      const bridge = opts.bridge === false ? undefined : ({ raiseInterrupt } as never);
      const c = conv({ id: UUID, threadId: UUID, bridge });
      const map = new Map<string, Conversation>([[UUID, c]]);
      const sessions = {
        ...fakeSessions(),
        get: (id: string) => map.get(id),
        getByWorkspaceKey: vi.fn(async (h: string) =>
          [...map.values()].find((cc) => shortIdOf(cc.threadId) === h),
        ),
        revive: vi.fn(async (id: string) => {
          // Revive rebuilds the bridge on the existing conversation.
          const cc = conv({ id, threadId: id, status: "running", bridge: { raiseInterrupt } as never });
          map.set(id, cc);
          return cc;
        }),
      } as unknown as SessionManager;
      return { sessions, raiseInterrupt };
    };

    // The generic payload: an id and the prose the contrib rendered.
    const awsBody = { request_id: "req-1", message: "Scooter is requesting AWS access to dev (risk: low)." };

    it("resolves by the SHORT id the broker sends (not just the full threadId) and raises the interrupt", async () => {
      const { sessions, raiseInterrupt } = sessionsWithBridge();
      const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
      // The broker POSTs the short hash.
      const { status } = await call(api, "POST", `/conversations/${SHORT}/approvals/aws`, awsBody);
      expect(status).toBe(202);
      expect(raiseInterrupt).toHaveBeenCalledOnce();
      expect((raiseInterrupt.mock.calls[0][0] as { id: string }).id).toBe("req-1");
    });

    it("still resolves by the FULL threadId (UI/webhooks path unchanged)", async () => {
      const { sessions, raiseInterrupt } = sessionsWithBridge();
      const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
      const { status } = await call(api, "POST", `/conversations/${UUID}/approvals/aws`, awsBody);
      expect(status).toBe(202);
      expect(raiseInterrupt).toHaveBeenCalledOnce();
    });

    it("REVIVES a conversation with no live bridge, then raises (idle-suspended path)", async () => {
      const { sessions, raiseInterrupt } = sessionsWithBridge({ bridge: false });
      const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
      const { status } = await call(api, "POST", `/conversations/${SHORT}/approvals/aws`, awsBody);
      expect(sessions.revive).toHaveBeenCalledWith(UUID); // revived by the RESOLVED id
      expect(status).toBe(202);
      expect(raiseInterrupt).toHaveBeenCalledOnce();
    });

    it("404s a genuinely unknown conversation (neither full nor short id matches)", async () => {
      const { sessions } = sessionsWithBridge();
      const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
      const { status } = await call(api, "POST", `/conversations/totally-unknown/approvals/aws`, awsBody);
      expect(status).toBe(404);
    });

    it("400s without a request_id", async () => {
      const { sessions } = sessionsWithBridge();
      const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
      const { status } = await call(api, "POST", `/conversations/${SHORT}/approvals/aws`, { message: "no id" });
      expect(status).toBe(400);
    });

    it("asks for a summary only for a card raised without one", async () => {
      const { sessions } = sessionsWithBridge();
      const describeApproval = vi.fn(async () => undefined);
      const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), describeApproval });
      await call(api, "POST", `/conversations/${SHORT}/approvals/permissions`, awsBody);
      await call(api, "POST", `/conversations/${SHORT}/approvals/permissions`, { ...awsBody, request_id: "req-2", summary: "Mine." });
      expect(describeApproval.mock.calls).toEqual([[UUID, "permissions", "req-1"]]);
    });
  });

  describe("DELETE /conversations/:id/approvals/:contrib/:requestId (withdraw)", () => {
    const UUID = "aee8b191-a4ca-4cb5-81f0-ffd058a89663";
    const SHORT = shortIdOf(UUID);
    const raised: AguiEvent = {
      type: "RUN_FINISHED", threadId: UUID, runId: "ext-p1",
      outcome: { type: "interrupt", interrupts: [{ id: "p1", reason: "confirmation", message: "m" }] },
    } as AguiEvent;

    const setup = (
      bridge?: { withdrawInterrupt: (id: string) => boolean },
      events: AguiEvent[] = [],
      canApprove?: CanApproveAnswer | (() => Promise<CanApproveAnswer>),
    ) => {
      const c = conv({ id: UUID, threadId: UUID, bridge: bridge as never });
      const sessions = {
        ...fakeSessions(),
        get: (id: string) => (id === UUID ? c : undefined),
        getByWorkspaceKey: vi.fn(async (h: string) => (h === SHORT ? c : undefined)),
      } as unknown as SessionManager;
      const store = fakeStore(events);
      const appended: AguiEvent[] = [];
      store.appendEvent = async (_id, e) => {
        appended.push(e);
      };
      const broadcast = vi.fn();
      const api = createManagementApi({
        sessions, store, server: { broadcast } as unknown as AguiServer, answerInterrupt: async () => ({ ok: true }),
        resolveUser: () => ({ id: "alice", anonymous: false }),
        canApproveRequest: typeof canApprove === "function" ? canApprove : canApprove ? async () => canApprove : undefined,
      });
      return { api, appended, broadcast, sessions };
    };

    it("settles the card on a live bridge", async () => {
      const withdrawInterrupt = vi.fn(() => true);
      const { api, appended } = setup({ withdrawInterrupt });
      const { status, json } = await call(api, "DELETE", `/conversations/${SHORT}/approvals/commits/p1`);
      expect(status).toBe(200);
      expect(json).toEqual({ withdrawn: true });
      expect(withdrawInterrupt).toHaveBeenCalledWith("p1");
      expect(appended).toEqual([]);
    });

    it("tells the agent the request is gone, without interrupting its turn", async () => {
      const { api, sessions } = setup({ withdrawInterrupt: () => true });
      await call(api, "DELETE", `/conversations/${SHORT}/approvals/aws/p1`);
      expect(sessions.enqueueByThread).toHaveBeenCalledWith(UUID, approvalWithdrawnNotice("aws", "p1"), "broker", PRIORITY_NORMAL);
    });

    it("settles it in the log when no bridge holds it, so a revive does not show it", async () => {
      const { api, appended } = setup(undefined, [raised]);
      const { json } = await call(api, "DELETE", `/conversations/${SHORT}/approvals/commits/p1`);
      expect(json).toEqual({ withdrawn: true });
      expect(appended).toEqual([{ type: "PERMISSION_RESOLVED", toolCallId: "p1", optionId: null }]);
    });

    it("leaves an already settled card alone", async () => {
      const settled = { type: "PERMISSION_RESOLVED", toolCallId: "p1", optionId: "approve" } as AguiEvent;
      const { api, appended, sessions } = setup({ withdrawInterrupt: () => false }, [raised, settled]);
      const { json } = await call(api, "DELETE", `/conversations/${SHORT}/approvals/commits/p1`);
      expect(json).toEqual({ withdrawn: false });
      expect(sessions.enqueueByThread).not.toHaveBeenCalled();
      expect(appended).toEqual([]);
    });

    it("settles a card whose request the contrib no longer has when the UI asks about it", async () => {
      const { api, appended, broadcast } = setup(undefined, [raised], { canApprove: false, pending: false });
      const { json } = await call(api, "GET", `/conversations/${UUID}/approvals/handoff/p1/can-approve`);
      expect(json).toEqual({ canApprove: false, pending: false });
      const resolved = { type: "PERMISSION_RESOLVED", toolCallId: "p1", optionId: null };
      expect(appended).toEqual([resolved]);
      expect(broadcast).toHaveBeenCalledWith(UUID, resolved);
    });

    it("leaves a pending card alone when the viewer may not approve it", async () => {
      const { api, appended, broadcast } = setup(undefined, [raised], { canApprove: false, pending: true });
      await call(api, "GET", `/conversations/${UUID}/approvals/handoff/p1/can-approve`);
      expect(appended).toEqual([]);
      expect(broadcast).not.toHaveBeenCalled();
    });

    it("passes the contrib's reason through", async () => {
      const answer: CanApproveAnswer = { canApprove: false, pending: false, reason: "not_pending" };
      const { api } = setup(undefined, [raised], answer);
      const { json } = await call(api, "GET", `/conversations/${UUID}/approvals/aws/p1/can-approve`);
      expect(json).toEqual(answer);
    });

    it("says the check errored, not that the viewer lacks rights, when it throws", async () => {
      const { api, appended } = setup(undefined, [raised], async () => {
        throw new Error("broker down");
      });
      const { json } = await call(api, "GET", `/conversations/${UUID}/approvals/aws/p1/can-approve`);
      expect(json).toEqual({ canApprove: false, reason: "error" });
      expect(appended).toEqual([]);
    });

    it("404s an unknown conversation", async () => {
      const { api } = setup();
      const { status } = await call(api, "DELETE", "/conversations/nope/approvals/commits/p1");
      expect(status).toBe(404);
    });
  });

  describe("raiseApprovalInterrupt (shared builder — route + revive re-raise)", () => {
    const build = () => {
      const raiseInterrupt = vi.fn();
      const resolveApproval = vi.fn(async () => {});
      return { raiseInterrupt, resolveApproval, bridge: { raiseInterrupt } as never };
    };
    /** The builder's argument to raiseInterrupt. */
    type Raised = {
      id: string;
      message: string;
      metadata: { contrib: string; requestId: string };
      options: Array<{ optionId: string }>;
      onAnswer: (o: string | null, a?: unknown, r?: Record<string, unknown>) => void;
    };

    it("tags the interrupt with the CONTRIB NAME and relays the answer", async () => {
      const { raiseInterrupt, resolveApproval, bridge } = build();
      raiseApprovalInterrupt(bridge, "conv-1", "aws", { request_id: "req-9", message: "grant prod?" }, resolveApproval);

      const arg = raiseInterrupt.mock.calls[0][0] as Raised;
      expect(arg.id).toBe("req-9");
      // The UI looks the gating copy up per contrib name, so a new integration needs no UI change.
      expect(arg.metadata).toMatchObject({ contrib: "aws", requestId: "req-9" });
      expect(arg.options.map((o) => o.optionId)).toEqual(["approve", "deny"]);
      // The contrib's prose is shown verbatim; the platform composes nothing.
      expect(arg.message).toBe("grant prod?");

      arg.onAnswer("approve", { id: "u@x" });
      await Promise.resolve();
      // The verb is the optionId, so the platform never decides what a choice means.
      expect(resolveApproval).toHaveBeenCalledWith("conv-1", "aws", "req-9", "approve", { id: "u@x" }, undefined);
    });

    it("relays the card's result with the answer", async () => {
      const { raiseInterrupt, resolveApproval, bridge } = build();
      raiseApprovalInterrupt(bridge, "conv-1", "echo", { request_id: "e-2", message: "fill in" }, resolveApproval);
      const arg = raiseInterrupt.mock.calls[0][0] as Raised;
      arg.onAnswer("done", { id: "u@x" }, { changed: ["key"] });
      await Promise.resolve();
      expect(resolveApproval).toHaveBeenCalledWith("conv-1", "echo", "e-2", "done", { id: "u@x" }, { changed: ["key"] });
    });

    it("works for ANY contrib, with its own verbs", async () => {
      // Nothing here is aws-shaped.
      const { raiseInterrupt, resolveApproval, bridge } = build();
      raiseApprovalInterrupt(
        bridge, "conv-1", "echo",
        { request_id: "e-1", message: "echo asks", options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }] },
        resolveApproval,
      );
      const arg = raiseInterrupt.mock.calls[0][0] as Raised;
      expect(arg.metadata.contrib).toBe("echo");
      expect(arg.options.map((o) => o.optionId)).toEqual(["yes"]);
      arg.onAnswer("yes", { id: "u@x" });
      await Promise.resolve();
      expect(resolveApproval).toHaveBeenCalledWith("conv-1", "echo", "e-1", "yes", { id: "u@x" }, undefined);
    });

    it("relays NOTHING when the user dismisses (null) — a dismiss is not a denial", async () => {
      // The request stays pending in the broker and the revive re-raise brings the window back.
      const { raiseInterrupt, resolveApproval, bridge } = build();
      raiseApprovalInterrupt(bridge, "conv-1", "aws", { request_id: "req-9" }, resolveApproval);
      const arg = raiseInterrupt.mock.calls[0][0] as Raised;
      arg.onAnswer(null, { id: "u@x" });
      await Promise.resolve();
      expect(resolveApproval).not.toHaveBeenCalled();
    });

    it("falls back to the conversation id ONLY when no human identity is present", async () => {
      // Anonymous deployments have no human to name, but the fallback must not be reachable when an approver is supplied.
      const { raiseInterrupt, resolveApproval, bridge } = build();
      raiseApprovalInterrupt(bridge, "conv-1", "aws", { request_id: "req-9" }, resolveApproval);
      const arg = raiseInterrupt.mock.calls[0][0] as Raised;
      arg.onAnswer("deny", undefined);
      await Promise.resolve();
      expect(resolveApproval).toHaveBeenCalledWith("conv-1", "aws", "req-9", "deny", { id: "conv-1" }, undefined);
    });

    it("still shows something when the contrib sent no message", async () => {
      // A pair of buttons with no prose is a decision a user cannot make.
      const { raiseInterrupt, resolveApproval, bridge } = build();
      raiseApprovalInterrupt(bridge, "conv-1", "echo", { request_id: "e-2" }, resolveApproval);
      expect((raiseInterrupt.mock.calls[0][0] as Raised).message).toContain("echo");
    });
  });

  describe("fetchPendingApprovals (revive re-raise query — the short-id id-space)", () => {
    // The broker keys requests by the workspace short-id, not the thread UUID.
    const UUID = "5e1949ce-c98c-4c52-bb43-afe923b040ce";
    const SHORT = shortId(UUID); // what the broker actually keys on
    const PATH = "/aws/aws/pending";

    const mockFetch = (byShortId: Record<string, unknown[]>) =>
      vi.fn(async (url: string) => {
        const convId = new URL(url).searchParams.get("conversation_id") ?? "";
        return {
          ok: true,
          status: 200,
          json: async () => ({ requests: byShortId[convId] ?? [] }),
        } as Response;
      });

    it("queries the broker by the SHORT-id (not the thread UUID) so pending requests are found", async () => {
      // The broker holds the request under the short-id only.
      const fetchFn = mockFetch({ [SHORT]: [{ request_id: "req-pending-1" }] });
      vi.stubGlobal("fetch", fetchFn);
      try {
        // The caller resolves shortId(id) before calling, and that is what must hit the wire.
        const pending = await fetchPendingApprovals("http://broker:8080", PATH, shortId(UUID), {});
        expect(fetchFn).toHaveBeenCalledOnce();
        const calledUrl = new URL(fetchFn.mock.calls[0][0] as string);
        expect(calledUrl.searchParams.get("conversation_id")).toBe(SHORT);
        expect(calledUrl.searchParams.get("conversation_id")).not.toBe(UUID);
        expect(pending).toEqual([{ request_id: "req-pending-1" }]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("uses the CONTRIB'S declared pendingPath, not a hardcoded aws one", async () => {
      const fetchFn = mockFetch({});
      vi.stubGlobal("fetch", fetchFn);
      try {
        await fetchPendingApprovals("http://broker:8080", "/echo/approvals/pending", SHORT, {});
        expect(new URL(fetchFn.mock.calls[0][0] as string).pathname).toBe("/echo/approvals/pending");
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("returns [] without calling the broker when the contrib declares no pendingPath", async () => {
      // `pendingPath: null` means the contrib's requests do not survive a rollout.
      const fetchFn = vi.fn();
      vi.stubGlobal("fetch", fetchFn);
      try {
        expect(await fetchPendingApprovals("http://broker:8080", "", SHORT, {})).toEqual([]);
        expect(fetchFn).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("returns [] (not throw) on a 404/501 no-broker response, and drops rows without a request_id", async () => {
      const fetch404 = vi.fn(async () => ({ ok: false, status: 404 }) as Response);
      vi.stubGlobal("fetch", fetch404);
      try {
        expect(await fetchPendingApprovals("http://broker:8080", PATH, SHORT, {})).toEqual([]);
      } finally {
        vi.unstubAllGlobals();
      }
      const fetchJunk = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ requests: [{ request_id: "ok" }, { message: "no-id" }] }),
      }) as Response);
      vi.stubGlobal("fetch", fetchJunk);
      try {
        expect(await fetchPendingApprovals("http://broker:8080", PATH, SHORT, {})).toEqual([{ request_id: "ok" }]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("byKeys finds requests a contrib stored under the full conversation id, once each", async () => {
      // handoff and commits key by the conversation id, aws by the workspace key.
      const fetchFn = mockFetch({
        [SHORT]: [{ request_id: "aws-1" }],
        [UUID]: [{ request_id: "handoff-1" }, { request_id: "aws-1" }],
      });
      vi.stubGlobal("fetch", fetchFn);
      try {
        const pending = await fetchPendingApprovalsByKeys("http://broker:8080", PATH, [SHORT, UUID, SHORT], {});
        expect(pending.map((r) => r.request_id)).toEqual(["aws-1", "handoff-1"]);
        expect(fetchFn).toHaveBeenCalledTimes(2);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("approvalAgentMessage (what the agent is told after an answer)", () => {
    it("returns the contrib's agent_message", () => {
      expect(approvalAgentMessage(JSON.stringify({ status: "active", agent_message: "approved" }))).toBe("approved");
    });

    it("is undefined when the answer has none, it is blank, or the body is not JSON", () => {
      expect(approvalAgentMessage(JSON.stringify({ status: "pending" }))).toBeUndefined();
      expect(approvalAgentMessage(JSON.stringify({ agent_message: "  " }))).toBeUndefined();
      expect(approvalAgentMessage(JSON.stringify({ agent_message: 7 }))).toBeUndefined();
      expect(approvalAgentMessage("null")).toBeUndefined();
      expect(approvalAgentMessage("<html>")).toBeUndefined();
    });
  });

  describe("POST /conversations/:id/cancel (Stop button)", () => {
    const sessionsWithCancel = (opts: { bridge?: boolean } = {}) => {
      const cancel = vi.fn(async () => {});
      const bridge = opts.bridge === false ? undefined : ({ cancel } as never);
      const c = conv({ id: "c1", threadId: "c1", bridge });
      const map = new Map<string, Conversation>([["c1", c]]);
      const sessions = { ...fakeSessions(), get: (id: string) => map.get(id) } as unknown as SessionManager;
      return { sessions, cancel };
    };

    it("calls bridge.cancel() on the running conversation (202)", async () => {
      const { sessions, cancel } = sessionsWithCancel();
      const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
      const { status } = await call(api, "POST", "/conversations/c1/cancel");
      expect(status).toBe(202);
      expect(cancel).toHaveBeenCalledOnce();
    });

    it("is a no-op-OK (202) when the conversation has no live bridge", async () => {
      const { sessions } = sessionsWithCancel({ bridge: false });
      const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
      const { status } = await call(api, "POST", "/conversations/c1/cancel");
      expect(status).toBe(202); // stopping "nothing" still succeeds — a stale click never errors
    });

    it("404s an unknown conversation", async () => {
      const { sessions } = sessionsWithCancel();
      const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) });
      const { status } = await call(api, "POST", "/conversations/nope/cancel");
      expect(status).toBe(404);
    });
  });

  // --- Scheduled-tasks proxy (UI settings page) --------------------------------
  // The /scheduled-tasks routes forward to the scheduler client scoped to the caller's x-auth-user.
  describe("scheduled-tasks proxy", () => {
    const task = (over: Record<string, unknown> = {}) => ({
      id: "t1", title: "Daily", prompt: "check", cron: "0 9 * * *", timezone: "UTC",
      owner: "alice", enabled: true, next_run_at: null, last_run_at: null, ...over,
    });

    /** A fake SchedulerClient recording the owner it was called for, where null and "" are the same unowned bucket. */
    function fakeScheduler(seed: Array<ReturnType<typeof task>> = []) {
      const calls: Array<{ method: string; owner: string | null }> = [];
      const owns = (t: { owner: string }, owner: string | null) => t.owner === (owner ?? "");
      const client = {
        async list(owner: string | null) { calls.push({ method: "list", owner }); return seed.filter((t) => owns(t, owner)); },
        async get(owner: string | null, id: string) { calls.push({ method: "get", owner }); return seed.find((t) => t.id === id && owns(t, owner)) ?? null; },
        async create(owner: string | null, body: Record<string, unknown>) { calls.push({ method: "create", owner }); return task({ ...body, owner: owner ?? "", id: "new" }); },
        async patch(owner: string | null, id: string, body: Record<string, unknown>) { calls.push({ method: "patch", owner }); const t = seed.find((x) => x.id === id && owns(x, owner)); return t ? task({ ...t, ...body }) : null; },
        async del(owner: string | null, id: string) { calls.push({ method: "del", owner }); return seed.some((t) => owns(t, owner) && t.id === id); },
        async runs(owner: string | null) { calls.push({ method: "runs", owner }); return []; },
      };
      return { client, calls };
    }

    const mk = (scheduler?: ReturnType<typeof fakeScheduler>["client"]) =>
      createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), scheduler });

    it("501s when the scheduler isn't configured", async () => {
      const res = await call(mk(undefined), "GET", "/scheduled-tasks", undefined, { "x-auth-user": "alice" });
      expect(res.status).toBe(501);
    });

    it("anonymous caller uses the unowned bucket (null owner is fine, not a refusal)", async () => {
      const { client, calls } = fakeScheduler([task({ owner: "" }), task({ id: "t2", owner: "alice" })]);
      const res = await call(mk(client), "GET", "/scheduled-tasks");
      expect(res.status).toBe(200);
      expect(calls[0]).toEqual({ method: "list", owner: null }); // scopeOwner -> null for anon
      const ids = (res.json as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id);
      expect(ids).toEqual(["t1"]); // only the unowned task
    });

    it("GET lists only the caller's tasks (scoped by x-auth-user)", async () => {
      const { client, calls } = fakeScheduler([task(), task({ id: "t2", owner: "bob" })]);
      const res = await call(mk(client), "GET", "/scheduled-tasks", undefined, { "x-auth-user": "alice" });
      expect(res.status).toBe(200);
      const tasks = (res.json as { tasks: Array<{ id: string }> }).tasks;
      expect(tasks.map((t) => t.id)).toEqual(["t1"]); // bob's t2 excluded
      expect(calls[0]).toEqual({ method: "list", owner: "alice" });
    });

    it("POST creates a task for the caller (owner = x-auth-user)", async () => {
      const { client, calls } = fakeScheduler();
      const res = await call(mk(client), "POST", "/scheduled-tasks",
        { title: "Morning", prompt: "do X", cron: "0 8 * * *" }, { "x-auth-user": "alice" });
      expect(res.status).toBe(201);
      expect(calls.at(-1)).toEqual({ method: "create", owner: "alice" });
    });

    it("POST 400s a missing required field", async () => {
      const { client } = fakeScheduler();
      const res = await call(mk(client), "POST", "/scheduled-tasks", { title: "x" }, { "x-auth-user": "alice" });
      expect(res.status).toBe(400);
    });

    it("PATCH edits a scoped task; 404 for someone else's", async () => {
      const { client } = fakeScheduler([task()]);
      const ok = await call(mk(client), "PATCH", "/scheduled-tasks/t1", { enabled: false }, { "x-auth-user": "alice" });
      expect(ok.status).toBe(200);
      const nope = await call(mk(fakeScheduler([task({ id: "t9", owner: "bob" })]).client),
        "PATCH", "/scheduled-tasks/t9", { enabled: false }, { "x-auth-user": "alice" });
      expect(nope.status).toBe(404); // bob's task isn't visible to alice
    });

    describe("target conversation", () => {
      const owners: Record<string, string | null> = { "conv-a": "alice", "conv-b": "bob" };
      const conversationOwner = async (id: string) => (id in owners ? { owner: owners[id] } : undefined);
      const mkT = (client: ReturnType<typeof fakeScheduler>["client"]) =>
        createManagementApi({
          sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }),
          scheduler: client, conversationOwner,
        });
      const body = { title: "t", prompt: "p", cron: "0 8 * * *" };

      it("POST accepts the caller's own conversation", async () => {
        const res = await call(mkT(fakeScheduler().client), "POST", "/scheduled-tasks", { ...body, conversation_id: "conv-a" }, { "x-auth-user": "alice" });
        expect(res.status).toBe(201);
        expect((res.json as { conversation_id: string }).conversation_id).toBe("conv-a");
      });

      it("POST 400s another user's or an unknown conversation, before reaching the scheduler", async () => {
        for (const target of ["conv-b", "conv-x"]) {
          const { client, calls } = fakeScheduler();
          const res = await call(mkT(client), "POST", "/scheduled-tasks", { ...body, conversation_id: target }, { "x-auth-user": "alice" });
          expect(res.status).toBe(400);
          expect(calls.filter((c) => c.method === "create")).toEqual([]);
        }
      });

      it("PATCH 400s any conversation_id, even the caller's own or null, since the target is fixed", async () => {
        for (const target of ["conv-a", "conv-b", null]) {
          const { client, calls } = fakeScheduler([task({ conversation_id: "conv-a" })]);
          const res = await call(mkT(client), "PATCH", "/scheduled-tasks/t1", { conversation_id: target }, { "x-auth-user": "alice" });
          expect(res.status).toBe(400);
          expect(calls.filter((c) => c.method === "patch")).toEqual([]);
        }
      });

      it("refuses any target when no owner lookup is wired", async () => {
        const res = await call(mk(fakeScheduler().client), "POST", "/scheduled-tasks", { ...body, conversation_id: "conv-a" }, { "x-auth-user": "alice" });
        expect(res.status).toBe(400);
      });
    });

    it("DELETE removes a scoped task (204); 404 for another owner's", async () => {
      const gone = await call(mk(fakeScheduler([task()]).client), "DELETE", "/scheduled-tasks/t1", undefined, { "x-auth-user": "alice" });
      expect(gone.status).toBe(204);
      const nope = await call(mk(fakeScheduler([task({ id: "t9", owner: "bob" })]).client), "DELETE", "/scheduled-tasks/t9", undefined, { "x-auth-user": "alice" });
      expect(nope.status).toBe(404);
    });
  });

  describe("DELETE / suspend cross-replica + starred guard", () => {
    // A DELETE routed to a pod that does not hold the conversation in memory must hydrate it before deciding, and a starred conversation is protected from deletion.
    const mkApi = (over: Partial<Conversation>, opts: { inMemory?: boolean } = {}) => {
      const c = conv({ id: "cx", threadId: "cx", ...over });
      const durable = new Map<string, Conversation>([["cx", c]]); // "exists" (hydratable)
      const memory = new Map<string, Conversation>();             // in this pod's memory
      if (opts.inMemory) memory.set("cx", c);
      const sessions = {
        ...fakeSessions(),
        get: (id: string) => memory.get(id),
        // Hydrates a durable conversation into memory so the subsequent get() succeeds.
        ensureReadable: vi.fn(async (id: string) => {
          if (durable.has(id)) memory.set(id, durable.get(id)!);
          return memory.has(id);
        }),
        // Pulls the durable star, which the router may have changed, into memory.
        refreshRouterMeta: vi.fn(async (id: string) => {
          const m = memory.get(id);
          if (m && durable.has(id)) memory.set(id, { ...m, starred: durable.get(id)!.starred });
        }),
        end: vi.fn(async () => {}),
        suspend: vi.fn(async () => {}),
      } as unknown as SessionManager;
      return { api: createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }) }), sessions, durable };
    };

    it("DELETE hydrates an absent conversation and destroys it (no 404 leak)", async () => {
      const { api, sessions } = mkApi({ starred: false }); // not in memory, but hydratable
      const r = await call(api, "DELETE", "/conversations/cx");
      expect(r.status).toBe(204);
      expect(sessions.end).toHaveBeenCalledWith("cx");
    });

    it("DELETE refuses a STARRED conversation with 409 (accidental-delete guard)", async () => {
      const { api, sessions } = mkApi({ starred: true }, { inMemory: true });
      const r = await call(api, "DELETE", "/conversations/cx");
      expect(r.status).toBe(409);
      expect(sessions.end).not.toHaveBeenCalled();
    });

    it("DELETE refuses a conversation the router starred after this pod loaded it", async () => {
      const { api, sessions, durable } = mkApi({ starred: false }, { inMemory: true });
      durable.set("cx", { ...durable.get("cx")!, starred: true });
      const r = await call(api, "DELETE", "/conversations/cx");
      expect(r.status).toBe(409);
      expect(sessions.end).not.toHaveBeenCalled();
    });

    it("DELETE still 404s when the conversation truly doesn't exist anywhere", async () => {
      const { api } = mkApi({}, {}); // store has cx, but ask for a different id
      const r = await call(api, "DELETE", "/conversations/nope");
      expect(r.status).toBe(404);
    });

    it("suspend hydrates an absent conversation instead of 404ing", async () => {
      const { api, sessions } = mkApi({});
      const r = await call(api, "POST", "/conversations/cx/suspend");
      expect(sessions.suspend).toHaveBeenCalledWith("cx");
      expect(r.status).not.toBe(404);
    });
  });

  // --- Personal skills (UI settings page) --------------------------------------
  // The /user-skills routes are owner-scoped CRUD over the rows the conversation-start
  // path injects, so a caller must never see or touch another user's skill.
  describe("personal skills", () => {
    const skill = (over: Record<string, unknown> = {}) => ({
      id: "s1",
      owner: "alice",
      name: "acme",
      description: "Acme conventions. Use when working in acme/app.",
      body: "Run make check.",
      enabled: true,
      createdAt: 1000,
      updatedAt: 1000,
      ...over,
    });

    /** An in-memory UserSkillStore recording the owner each call was scoped to. */
    function fakeSkills(seed: Array<ReturnType<typeof skill>> = []) {
      const rows = [...seed];
      const calls: Array<{ method: string; owner: string }> = [];
      const mine = (owner: string) => rows.filter((r) => r.owner === owner);
      const store: UserSkillStore = {
        async list(owner) {
          calls.push({ method: "list", owner });
          return mine(owner);
        },
        async listEnabled(owner) {
          calls.push({ method: "listEnabled", owner });
          return mine(owner).filter((r) => r.enabled);
        },
        async create(owner, input) {
          calls.push({ method: "create", owner });
          // The real store validates; the fake stands in for its one rejection path.
          if (!/^[a-z0-9][a-z0-9-]*$/.test(input.name)) throw new UserSkillError("bad name");
          const row = skill({ ...input, owner, id: `s${rows.length + 1}`, enabled: input.enabled ?? true });
          rows.push(row);
          return row;
        },
        async patch(owner, id, patch) {
          calls.push({ method: "patch", owner });
          const row = mine(owner).find((r) => r.id === id);
          if (!row) return null;
          Object.assign(row, patch);
          return row;
        },
        async remove(owner, id) {
          calls.push({ method: "remove", owner });
          const i = rows.findIndex((r) => r.owner === owner && r.id === id);
          if (i < 0) return false;
          rows.splice(i, 1);
          return true;
        },
        async close() {},
      };
      return { store, calls, rows };
    }

    const mk = (userSkills?: UserSkillStore, builtinSkillNames?: () => string[]) =>
      createManagementApi({
        sessions: fakeSessions(),
        store: fakeStore([]),
        server: stubServer,
        answerInterrupt: async () => ({ ok: true }),
        userSkills,
        builtinSkillNames,
      });

    it("501s when no store is wired (no database)", async () => {
      const res = await call(mk(undefined), "GET", "/user-skills", undefined, { "x-auth-user": "alice" });
      expect(res.status).toBe(501);
    });

    it("GET lists only the caller's skills", async () => {
      const { store, calls } = fakeSkills([skill(), skill({ id: "s2", owner: "bob", name: "bobs" })]);
      const res = await call(mk(store), "GET", "/user-skills", undefined, { "x-auth-user": "alice" });
      expect(res.status).toBe(200);
      const body = res.json as { skills: Array<{ id: string }> };
      expect(body.skills.map((s) => s.id)).toEqual(["s1"]);
      // Scoped in the STORE call, not filtered afterwards.
      expect(calls[0]).toEqual({ method: "list", owner: "alice" });
    });

    it("an anonymous caller gets the shared 'anonymous' bucket rather than a refusal", async () => {
      // A deployment with no identity ingress is single-user by construction; refusing there
      // would make the feature unreachable on exactly the simplest install.
      const { store, calls } = fakeSkills([skill({ owner: "anonymous" })]);
      const res = await call(mk(store), "GET", "/user-skills");
      expect(res.status).toBe(200);
      expect(calls[0]).toEqual({ method: "list", owner: "anonymous" });
      expect((res.json as { skills: unknown[] }).skills).toHaveLength(1);
    });

    it("GET carries the deployment's skill names so the form can warn about a shadow", async () => {
      const { store } = fakeSkills();
      const res = await call(mk(store, () => ["nix-packages", "scooter-env"]), "GET", "/user-skills", undefined, {
        "x-auth-user": "alice",
      });
      expect((res.json as { builtinNames: string[] }).builtinNames).toEqual(["nix-packages", "scooter-env"]);
    });

    it("POST creates one for the caller and answers 201", async () => {
      const { store, calls, rows } = fakeSkills();
      const res = await call(
        mk(store),
        "POST",
        "/user-skills",
        { name: "acme", description: "when in acme/app", body: "notes" },
        { "x-auth-user": "alice" },
      );
      expect(res.status).toBe(201);
      expect(calls.at(-1)).toEqual({ method: "create", owner: "alice" });
      expect(rows[0].owner).toBe("alice");
    });

    it("POST 400s a store rejection with its message, since it is the user's typo", async () => {
      const { store } = fakeSkills();
      const res = await call(mk(store), "POST", "/user-skills", { name: "../escape", description: "d", body: "b" }, {
        "x-auth-user": "alice",
      });
      expect(res.status).toBe(400);
      expect((res.json as { error: string }).error).toBe("bad name");
    });

    it("PATCH toggles the caller's skill; someone else's id is a 404", async () => {
      const { store } = fakeSkills([skill(), skill({ id: "s2", owner: "bob" })]);
      const ok = await call(mk(store), "PATCH", "/user-skills/s1", { enabled: false }, { "x-auth-user": "alice" });
      expect(ok.status).toBe(200);
      expect((ok.json as { enabled: boolean }).enabled).toBe(false);
      const nope = await call(mk(store), "PATCH", "/user-skills/s2", { enabled: false }, { "x-auth-user": "alice" });
      expect(nope.status).toBe(404);
    });

    it("DELETE removes the caller's skill; someone else's id is a 404 and stays put", async () => {
      const { store, rows } = fakeSkills([skill(), skill({ id: "s2", owner: "bob" })]);
      const gone = await call(mk(store), "DELETE", "/user-skills/s1", undefined, { "x-auth-user": "alice" });
      expect(gone.status).toBe(204);
      const nope = await call(mk(store), "DELETE", "/user-skills/s2", undefined, { "x-auth-user": "alice" });
      expect(nope.status).toBe(404);
      expect(rows.map((r) => r.id)).toEqual(["s2"]);
    });

    describe("/internal/user-skills (broker, keyed by name)", () => {
      const svc = (userSkills: UserSkillStore, isService = true) =>
        createManagementApi({
          sessions: fakeSessions(),
          store: fakeStore([]),
          server: stubServer,
          answerInterrupt: async () => ({ ok: true }),
          userSkills,
          authEnforced: true,
          serviceCaller: async () => isService,
        });

      it("refuses a caller that isn't a platform service", async () => {
        const { store, calls } = fakeSkills([skill()]);
        for (const [method, path] of [
          ["GET", "/internal/user-skills?owner=alice"],
          ["PUT", "/internal/user-skills/acme?owner=alice"],
          ["DELETE", "/internal/user-skills/acme?owner=alice"],
        ] as const) {
          expect((await call(svc(store, false), method, path, { description: "d", body: "b" })).status).toBe(403);
        }
        expect(calls).toEqual([]);
      });

      it("400s without an owner", async () => {
        const { store } = fakeSkills();
        expect((await call(svc(store), "GET", "/internal/user-skills")).status).toBe(400);
      });

      it("GET lists the named owner's skills", async () => {
        const { store } = fakeSkills([skill(), skill({ id: "s2", owner: "bob", name: "bobs" })]);
        const res = await call(svc(store), "GET", "/internal/user-skills?owner=bob");
        expect((res.json as { skills: Array<{ id: string }> }).skills.map((s) => s.id)).toEqual(["s2"]);
      });

      it("PUT creates a missing skill and replaces an existing one by name", async () => {
        const { store, rows } = fakeSkills([skill()]);
        const created = await call(svc(store), "PUT", "/internal/user-skills/deploys?owner=alice", {
          description: "How to deploy.",
          body: "Run just deploy.",
        });
        expect(created.status).toBe(201);
        const replaced = await call(svc(store), "PUT", "/internal/user-skills/acme?owner=alice", {
          description: "New.",
          body: "New body.",
        });
        expect(replaced.status).toBe(200);
        expect(rows.map((r) => [r.name, r.body])).toEqual([
          ["acme", "New body."],
          ["deploys", "Run just deploy."],
        ]);
      });

      it("PUT 400s a store rejection", async () => {
        const { store } = fakeSkills();
        const res = await call(svc(store), "PUT", "/internal/user-skills/Bad%20Name?owner=alice", {
          description: "d",
          body: "b",
        });
        expect(res.status).toBe(400);
      });

      it("DELETE removes by name within the owner only", async () => {
        const { store, rows } = fakeSkills([skill(), skill({ id: "s2", owner: "bob" })]);
        expect((await call(svc(store), "DELETE", "/internal/user-skills/acme?owner=alice")).status).toBe(204);
        expect((await call(svc(store), "DELETE", "/internal/user-skills/acme?owner=alice")).status).toBe(404);
        expect(rows.map((r) => r.owner)).toEqual(["bob"]);
      });
    });
  });


  // /contrib-api relays a settings tab to its contrib's broker half as the signed-in
  // user. The user header is set by the relay alone: what the browser sends is dropped.
  describe("/contrib-api relay", () => {
    type Seen = { url: string; method: string; headers: Record<string, string>; body?: string };
    const mk = (opts: { brokerUrl?: string; status?: number; reply?: unknown; deny?: boolean; authEnforced?: boolean } = {}) => {
      const seen: Seen[] = [];
      const fakeFetch = vi.fn(async (url: string, init: RequestInit) => {
        seen.push({
          url,
          method: String(init.method),
          headers: init.headers as Record<string, string>,
          body: init.body ? Buffer.from(init.body as Buffer).toString() : undefined,
        });
        return new Response(JSON.stringify(opts.reply ?? { ok: true }), {
          status: opts.status ?? 200,
          headers: { "content-type": "application/json" },
        });
      });
      const api = createManagementApi({
        sessions: fakeSessions(),
        store: fakeStore([]),
        server: stubServer,
        answerInterrupt: async () => ({ ok: true }),
        ...(opts.deny ? { accessCheck: async () => "deny" as const } : {}),
        ...(opts.authEnforced ? { authEnforced: true } : {}),
        contribApi: {
          contribs: parseContribUserApi(JSON.stringify({ echo: { brokerPrefix: "/echo" } })),
          brokerUrl: opts.brokerUrl ?? "http://broker:8080/",
          authHeaders: async () => ({ "Content-Type": "application/json", Authorization: "Bearer host-sa" }),
          fetch: fakeFetch as unknown as typeof fetch,
        },
      });
      return { api, seen };
    };

    it("forwards to <brokerPrefix>/user/<rest> as the host SA, naming the user", async () => {
      const { api, seen } = mk({ reply: { user: "alice" } });
      const res = await call(api, "GET", "/contrib-api/echo/whoami?x=1", undefined, { "x-auth-user": "alice" });
      expect(res).toEqual({ status: 200, json: { user: "alice" } });
      expect(seen).toHaveLength(1);
      expect(seen[0].url).toBe("http://broker:8080/echo/user/whoami?x=1");
      expect(seen[0].method).toBe("GET");
      expect(seen[0].headers.Authorization).toBe("Bearer host-sa");
      expect(seen[0].headers["X-Scooter-User"]).toBe("alice");
    });

    it("strips a client-supplied X-Scooter-User", async () => {
      const { api, seen } = mk();
      await call(api, "GET", "/contrib-api/echo/whoami", undefined, {
        "x-auth-user": "alice",
        "x-scooter-user": "mallory",
      });
      const names = Object.keys(seen[0].headers).filter((h) => h.toLowerCase() === "x-scooter-user");
      expect(names).toEqual(["X-Scooter-User"]);
      expect(seen[0].headers["X-Scooter-User"]).toBe("alice");
    });

    it("401s an anonymous caller under AUTH_ENFORCE without calling the broker", async () => {
      const { api, seen } = mk({ authEnforced: true });
      for (const p of ["/contrib-api/echo/whoami", "/conversations/c1/contrib-api/echo/list"]) {
        const res = await call(api, "GET", p, undefined, { "x-scooter-user": "mallory" });
        expect(res.status).toBe(401);
      }
      expect(seen).toHaveLength(0);
    });

    // Single-user mode (no auth proxy, e.g. scooter-local): the same rule the management
    // API's write boundary uses. The broker sees the stable `anonymous` user.
    it("relays an anonymous caller as `anonymous` without AUTH_ENFORCE, ignoring a forged user", async () => {
      const { api, seen } = mk({ reply: { boards: [] } });
      const res = await call(api, "GET", "/contrib-api/echo/boards", undefined, { "x-scooter-user": "mallory" });
      expect(res).toEqual({ status: 200, json: { boards: [] } });
      const conv = await call(api, "GET", "/conversations/c1/contrib-api/echo/list", undefined, {});
      expect(conv.status).toBe(200);
      expect(seen.map((s) => s.url)).toEqual([
        "http://broker:8080/echo/user/boards",
        "http://broker:8080/echo/conversation/c1/list",
      ]);
      for (const s of seen) expect(s.headers["X-Scooter-User"]).toBe("anonymous");
    });

    it("still relays a signed-in user as themself under AUTH_ENFORCE", async () => {
      const { api, seen } = mk({ authEnforced: true });
      const res = await call(api, "GET", "/contrib-api/echo/whoami", undefined, { "x-auth-user": "alice" });
      expect(res.status).toBe(200);
      expect(seen[0].headers["X-Scooter-User"]).toBe("alice");
    });

    it("404s a contrib without a settings API", async () => {
      const { api, seen } = mk();
      const res = await call(api, "GET", "/contrib-api/aws/whoami", undefined, { "x-auth-user": "alice" });
      expect(res.status).toBe(404);
      expect(seen).toHaveLength(0);
    });

    it("refuses a path that would climb out of /user/", async () => {
      const { api, seen } = mk();
      // An encoded slash would let the broker see `..` after its own decoding.
      for (const p of ["/contrib-api/echo/a%2F..%2Fx", "/contrib-api/echo/%5C..%5Cx"]) {
        const res = await call(api, "GET", p, undefined, { "x-auth-user": "alice" });
        expect(res.status).toBe(400);
      }
      // A dot-segment, even percent-encoded, is folded by the URL parser before routing,
      // so it leaves /contrib-api/echo/ entirely and never reaches the relay.
      expect(await api.handle(
        Object.assign(new PassThrough(), { method: "GET", url: "/contrib-api/echo/%2E%2E/%2e%2e/approve", headers: { "x-auth-user": "alice" } }) as unknown as IncomingMessage,
        {} as ServerResponse,
      )).toBe(false);
      expect(seen).toHaveLength(0);
    });

    it("passes the body, method and the broker's status through", async () => {
      const { api, seen } = mk({ status: 422, reply: { detail: "bad note" } });
      const res = await call(api, "PATCH", "/contrib-api/echo/notes/n1", { note: "hi" }, {
        "x-auth-user": "alice",
        "content-type": "application/json",
      });
      expect(res).toEqual({ status: 422, json: { detail: "bad note" } });
      expect(seen[0].method).toBe("PATCH");
      expect(seen[0].url).toBe("http://broker:8080/echo/user/notes/n1");
      expect(JSON.parse(seen[0].body ?? "")).toEqual({ note: "hi" });
    });

    it("503s when no broker is configured", async () => {
      const { api } = mk({ brokerUrl: "" });
      const res = await call(api, "GET", "/contrib-api/echo/whoami", undefined, { "x-auth-user": "alice" });
      expect(res.status).toBe(503);
    });

    it("forwards a conversation call to <brokerPrefix>/conversation/<workspaceKey>/<rest>", async () => {
      const { api, seen } = mk({ reply: { items: [] } });
      const res = await call(api, "GET", "/conversations/c1/contrib-api/echo/list?x=1", undefined, { "x-auth-user": "alice" });
      expect(res).toEqual({ status: 200, json: { items: [] } });
      expect(seen[0].url).toBe(`http://broker:8080/echo/conversation/c1/list?x=1`);
      expect(seen[0].headers["X-Scooter-User"]).toBe("alice");
    });

    it("404s a conversation call for an unknown conversation without calling the broker", async () => {
      const { api, seen } = mk();
      const res = await call(api, "GET", "/conversations/nope/contrib-api/echo/list", undefined, { "x-auth-user": "alice" });
      expect(res.status).toBe(404);
      expect(seen).toHaveLength(0);
    });

    it("404s a conversation call the caller may not see", async () => {
      const { api, seen } = mk({ deny: true });
      const res = await call(api, "GET", "/conversations/c1/contrib-api/echo/list", undefined, { "x-auth-user": "mallory" });
      expect(res.status).toBe(404);
      expect(seen).toHaveLength(0);
    });

    it("ignores malformed CONTRIB_USER_API_JSON rows", () => {
      expect(parseContribUserApi("not json")).toEqual({});
      expect(parseContribUserApi(JSON.stringify({ a: { brokerPrefix: "nope" }, b: {}, c: { brokerPrefix: "/c" } })))
        .toEqual({ c: { brokerPrefix: "/c" } });
    });
  });
});

describe("links resilience", () => {
  it("GET /conversations/:id/links lets a database outage propagate for the server's 503", async () => {
    const { DbUnavailableError } = await import("../../src/db/pgPool.js");
    const store = { ...fakeStore([]), listLinks: async () => { throw new DbUnavailableError("listLinks", new Error("down")); } };
    const api = createManagementApi({ sessions: fakeSessions(), store, server: stubServer, answerInterrupt: async () => ({ ok: true }) });
    await expect(call(api, "GET", "/conversations/c1/links")).rejects.toBeInstanceOf(DbUnavailableError);
  });
});

// Users may opt out of userCanDisable hooks, for themselves only.
describe("hook settings", () => {
  const hook = (id: string, userCanDisable: boolean): HookDef => ({
    id,
    event: "Stop",
    matcher: "",
    command: "true",
    timeoutSec: 30,
    failClosed: false,
    userCanDisable,
    description: `${id} hook`,
  });
  const hooks = [hook("finish-or-ask", true), hook("policy", false)];
  const mk = (userHookSettings?: UserHookSettingsStore) =>
    createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), hooks, userHookSettings });
  const alice = { "x-auth-user": "alice" };

  it("lists every hook, on by default, and whether the caller may change it", async () => {
    const res = await call(mk(createMemoryUserHookSettingsStore()), "GET", "/user-hooks", undefined, alice);
    expect(res.json).toEqual({
      configurable: true,
      ownConfigurable: false,
      mine: [],
      hooks: [
        { id: "finish-or-ask", event: "Stop", description: "finish-or-ask hook", userCanDisable: true, enabled: true },
        { id: "policy", event: "Stop", description: "policy hook", userCanDisable: false, enabled: true },
      ],
    });
  });

  it("records an opt-out for the caller only", async () => {
    const store = createMemoryUserHookSettingsStore();
    const api = mk(store);
    const res = await call(api, "PATCH", "/user-hooks/finish-or-ask", { enabled: false }, alice);
    expect(res.status).toBe(200);
    const mine = (await call(api, "GET", "/user-hooks", undefined, alice)).json as { hooks: Array<{ id: string; enabled: boolean }> };
    expect(mine.hooks.find((h) => h.id === "finish-or-ask")?.enabled).toBe(false);
    const bobs = (await call(api, "GET", "/user-hooks", undefined, { "x-auth-user": "bob" })).json as { hooks: Array<{ id: string; enabled: boolean }> };
    expect(bobs.hooks.find((h) => h.id === "finish-or-ask")?.enabled).toBe(true);
  });

  it("refuses to turn off a required hook, an unknown one, or a non-boolean", async () => {
    const api = mk(createMemoryUserHookSettingsStore());
    expect((await call(api, "PATCH", "/user-hooks/policy", { enabled: false }, alice)).status).toBe(403);
    expect((await call(api, "PATCH", "/user-hooks/nope", { enabled: false }, alice)).status).toBe(404);
    expect((await call(api, "PATCH", "/user-hooks/finish-or-ask", { enabled: "no" }, alice)).status).toBe(400);
  });

  it("is read-only without a database", async () => {
    const api = mk(undefined);
    expect(((await call(api, "GET", "/user-hooks", undefined, alice)).json as { configurable: boolean }).configurable).toBe(false);
    expect((await call(api, "PATCH", "/user-hooks/finish-or-ask", { enabled: false }, alice)).status).toBe(501);
  });
});

// A user's own hooks: the settings page edits them, contrib/selfconfig writes them.
describe("own hooks", () => {
  const deployed: HookDef = {
    id: "policy",
    event: "Stop",
    matcher: "",
    command: "true",
    timeoutSec: 30,
    failClosed: true,
    userCanDisable: false,
    description: "policy hook",
  };
  const alice = { "x-auth-user": "alice" };
  const svc = { authorization: "Bearer svc" };
  const mk = (userHookStore: UserHookStore | undefined = createMemoryUserHookStore()) =>
    createManagementApi({
      sessions: fakeSessions(),
      store: fakeStore([]),
      server: stubServer,
      answerInterrupt: async () => ({ ok: true }),
      authEnforced: true,
      serviceCaller: async (req) => req.headers.authorization === "Bearer svc",
      hooks: [deployed],
      userHookStore,
    });
  const lint = { owner: "alice", name: "lint", description: "Runs the linter after edits.", event: "PostToolUse", matcher: "Edit", command: "just lint" };

  it("lets only a platform service write one, after a dry run that writes nothing", async () => {
    const api = mk();
    expect((await call(api, "POST", "/internal/user-hooks", lint, alice)).status).toBe(403);
    const dry = await call(api, "POST", "/internal/user-hooks", { ...lint, dryRun: true }, svc);
    expect(dry.json).toMatchObject({ hook: { name: "lint", event: "PostToolUse" }, previous: null, shadowed: false });
    expect(((await call(api, "GET", "/internal/user-hooks?owner=alice", undefined, svc)).json as { mine: unknown[] }).mine).toEqual([]);
    expect((await call(api, "POST", "/internal/user-hooks", lint, svc)).status).toBe(201);
    expect((await call(api, "POST", "/internal/user-hooks", { ...lint, command: "just fmt" }, svc)).status).toBe(200);
    const mine = (await call(api, "GET", "/user-hooks", undefined, alice)).json as { ownConfigurable: boolean; mine: Array<{ name: string; command: string }> };
    expect(mine.ownConfigurable).toBe(true);
    expect(mine.mine).toEqual([expect.objectContaining({ name: "lint", command: "just fmt", enabled: true, shadowed: false })]);
    expect(((await call(api, "GET", "/user-hooks", undefined, { "x-auth-user": "bob" })).json as { mine: unknown[] }).mine).toEqual([]);
  });

  it("rejects a bad hook with the store's message, and needs an owner", async () => {
    const api = mk();
    const bad = await call(api, "POST", "/internal/user-hooks", { ...lint, event: "Whenever" }, svc);
    expect(bad.status).toBe(400);
    expect((bad.json as { error: string }).error).toMatch(/event/i);
    expect((await call(api, "POST", "/internal/user-hooks", { ...lint, owner: " " }, svc)).status).toBe(400);
    expect((await call(api, "GET", "/internal/user-hooks", undefined, svc)).status).toBe(400);
  });

  it("marks a hook a same-named deployment hook shadows", async () => {
    const api = mk();
    const dry = await call(api, "POST", "/internal/user-hooks", { ...lint, name: "policy", dryRun: true }, svc);
    expect((dry.json as { shadowed: boolean }).shadowed).toBe(true);
  });

  it("lets the owner turn one off and delete it, and nobody else", async () => {
    const api = mk();
    await call(api, "POST", "/internal/user-hooks", lint, svc);
    expect((await call(api, "PATCH", "/user-hooks/mine/lint", { enabled: false }, { "x-auth-user": "bob" })).status).toBe(404);
    const off = await call(api, "PATCH", "/user-hooks/mine/lint", { enabled: false }, alice);
    expect(off.json).toMatchObject({ name: "lint", enabled: false });
    expect((await call(api, "DELETE", "/user-hooks/mine/lint", undefined, { "x-auth-user": "bob" })).status).toBe(404);
    expect((await call(api, "DELETE", "/user-hooks/mine/lint", undefined, alice)).status).toBe(204);
    expect((await call(api, "DELETE", "/internal/user-hooks/lint?owner=alice", undefined, svc)).status).toBe(404);
  });

  it("answers 501 without a database", async () => {
    const api = mk(null as never);
    expect((await call(api, "POST", "/internal/user-hooks", lint, svc)).status).toBe(501);
  });
});

describe("theme routes (settings page and header toggle)", () => {
  const alice = { "x-auth-user": "alice" };
  const mk = (opts: { userThemes?: UserThemeStore; themesDir?: string } = {}) =>
    createManagementApi({ sessions: fakeSessions(), store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), ...opts });

  it("lists the deployment's themes from the directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "themes-"));
    writeFileSync(join(dir, "nord.json"), JSON.stringify({ name: "Nord", variants: [{ appearance: "dark", tokens: { background: "#2e3440" } }] }));
    const res = await call(mk({ themesDir: dir }), "GET", "/themes");
    expect(res.json).toEqual({
      themes: [{ id: "nord", name: "Nord", variants: [{ appearance: "dark", tokens: { background: "#2e3440" } }] }],
      default: "scooter",
    });
  });

  it("serves the deployment's default theme", async () => {
    const dir = mkdtempSync(join(tmpdir(), "themes-"));
    writeFileSync(join(dir, "nord.json"), JSON.stringify({ name: "Nord", variants: [{ appearance: "dark", tokens: {} }] }));
    writeFileSync(join(dir, "default"), "nord");
    expect((await call(mk({ themesDir: dir }), "GET", "/themes")).json).toMatchObject({ default: "nord" });
  });

  it("lists none without a themes directory", async () => {
    expect((await call(mk(), "GET", "/themes")).json).toEqual({ themes: [], default: "scooter" });
  });

  it("saves each user's choice, merging partial updates", async () => {
    const api = mk({ userThemes: createMemoryUserThemeStore() });
    expect((await call(api, "GET", "/user-theme", undefined, alice)).json).toEqual({ configurable: true });
    expect((await call(api, "PATCH", "/user-theme", { mode: "dark" }, alice)).json).toEqual({ mode: "dark" });
    expect((await call(api, "GET", "/user-theme", undefined, alice)).json).toEqual({ configurable: true, mode: "dark" });
    expect((await call(api, "PATCH", "/user-theme", { themeId: "nord" }, alice)).json).toEqual({ themeId: "nord", mode: "dark" });
    expect((await call(api, "GET", "/user-theme", undefined, alice)).json).toEqual({ configurable: true, themeId: "nord", mode: "dark" });
    expect((await call(api, "PATCH", "/user-theme", { mode: "light" }, alice)).json).toEqual({ themeId: "nord", mode: "light" });
    expect((await call(api, "GET", "/user-theme", undefined, { "x-auth-user": "bob" })).json).toEqual({ configurable: true });
  });

  it("rejects a bad mode or theme id", async () => {
    const api = mk({ userThemes: createMemoryUserThemeStore() });
    expect((await call(api, "PATCH", "/user-theme", { mode: "sepia" }, alice)).status).toBe(400);
    expect((await call(api, "PATCH", "/user-theme", { themeId: "../x" }, alice)).status).toBe(400);
  });

  it("is per-browser only without a database", async () => {
    const api = mk();
    expect((await call(api, "GET", "/user-theme", undefined, alice)).json).toEqual({ configurable: false });
    expect((await call(api, "PATCH", "/user-theme", { mode: "dark" }, alice)).status).toBe(501);
  });
});

describe("keep-awake routes", () => {
  const alice = { "x-auth-user": "alice" };
  const limits = { choices: [6, 12, 24, 48], maxHours: 48, idleSuspendMs: 30 * 60_000 };
  const mk = (opts: { keepAwake?: typeof limits; keepAwakeChoices?: KeepAwakeChoiceStore } = { keepAwake: limits }) => {
    const sessions = fakeSessions();
    sessions.keepAwake = vi.fn(async (id) => id);
    const api = createManagementApi({ sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), ...opts });
    return { api, sessions };
  };

  it("holds a conversation for whole hours up to the cap", async () => {
    const { api, sessions } = mk();
    const before = Date.now();
    const res = await call(api, "PUT", "/conversations/c1/keep-awake", { hours: 12 });
    expect(res.status).toBe(200);
    const until = (res.json as { keepAwakeUntil: number }).keepAwakeUntil;
    expect(until).toBeGreaterThanOrEqual(before + 12 * 3_600_000);
    expect(sessions.keepAwake).toHaveBeenCalledWith("c1", until);
    for (const hours of [0, 49, 1.5, "6"]) {
      expect((await call(api, "PUT", "/conversations/c1/keep-awake", { hours })).status).toBe(400);
    }
  });

  it("releases a hold", async () => {
    const { api, sessions } = mk();
    expect((await call(api, "DELETE", "/conversations/c1/keep-awake")).json).toEqual({ keepAwakeUntil: null });
    expect(sessions.keepAwake).toHaveBeenCalledWith("c1", null);
  });

  it("refuses another user's conversation and an unknown one", async () => {
    const { api } = mk();
    const sessions = fakeSessions();
    sessions.keepAwake = vi.fn(async (id) => id);
    const owned = createManagementApi({
      sessions: { ...sessions, get: (id) => (id === "c1" ? conv({ owner: "bob" }) : undefined) },
      store: fakeStore([]),
      server: stubServer,
      answerInterrupt: async () => ({ ok: true }),
      keepAwake: limits,
      authEnforced: true,
    });
    expect((await call(owned, "PUT", "/conversations/c1/keep-awake", { hours: 6 }, alice)).status).toBe(403);
    expect((await call(api, "PUT", "/conversations/nope/keep-awake", { hours: 6 })).status).toBe(404);
  });

  it("is off when the cap is 0 or unset", async () => {
    expect((await call(mk({ keepAwake: { ...limits, maxHours: 0 } }).api, "PUT", "/conversations/c1/keep-awake", { hours: 6 })).status).toBe(501);
    expect((await call(mk({}).api, "PUT", "/conversations/c1/keep-awake", { hours: 6 })).status).toBe(501);
  });

  it("Stop ends the hold", async () => {
    const sessions = fakeSessions();
    sessions.keepAwake = vi.fn(async (id) => id);
    const held = { ...sessions, get: (id: string) => (id === "c1" ? conv({ keepAwakeUntil: Date.now() + 1_000 }) : undefined) };
    const api = createManagementApi({ sessions: held, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), keepAwake: limits });
    await call(api, "POST", "/conversations/c1/suspend");
    expect(sessions.keepAwake).toHaveBeenCalledWith("c1", null);
  });

  it("saves each user's durations and falls back to the deployment's", async () => {
    const { api } = mk({ keepAwake: limits, keepAwakeChoices: createMemoryKeepAwakeChoiceStore() });
    expect((await call(api, "GET", "/keep-awake", undefined, alice)).json).toEqual({
      maxHours: 48, idleSuspendMs: 30 * 60_000, defaults: [6, 12, 24, 48], choices: [6, 12, 24, 48], custom: false, configurable: true,
    });
    const saved = await call(api, "PATCH", "/keep-awake", { hours: [8, 2, 8] }, alice);
    expect(saved.json).toMatchObject({ choices: [2, 8], custom: true });
    expect((await call(api, "GET", "/keep-awake", undefined, { "x-auth-user": "bob" })).json).toMatchObject({ choices: [6, 12, 24, 48] });
    expect((await call(api, "PATCH", "/keep-awake", { hours: null }, alice)).json).toMatchObject({ choices: [6, 12, 24, 48], custom: false });
  });

  it("rejects durations outside the cap, and too many", async () => {
    const { api } = mk({ keepAwake: limits, keepAwakeChoices: createMemoryKeepAwakeChoiceStore() });
    for (const hours of [[], [0], [72], [1, 2, 3, 4, 5, 6, 7], "6"]) {
      expect((await call(api, "PATCH", "/keep-awake", { hours }, alice)).status).toBe(400);
    }
  });

  it("hides saved durations above a lowered cap", async () => {
    const store = createMemoryKeepAwakeChoiceStore();
    await store.set("alice", [6, 72]);
    const { api } = mk({ keepAwake: limits, keepAwakeChoices: store });
    expect((await call(api, "GET", "/keep-awake", undefined, alice)).json).toMatchObject({ choices: [6], custom: true });
  });
});

describe("keepAwakeFromEnv", () => {
  it("defaults to 6/12/24/48 with a 48h cap", () => {
    expect(keepAwakeFromEnv({})).toEqual({ choices: [6, 12, 24, 48], maxHours: 48 });
  });

  it("drops choices over the cap, and a cap of 0 offers none", () => {
    expect(keepAwakeFromEnv({ KEEP_AWAKE_CHOICES: "24,2,72", KEEP_AWAKE_MAX_HOURS: "24" })).toEqual({ choices: [2, 24], maxHours: 24 });
    expect(keepAwakeFromEnv({ KEEP_AWAKE_CHOICES: "6", KEEP_AWAKE_MAX_HOURS: "0" })).toEqual({ choices: [], maxHours: 0 });
  });
});

describe("sessions routes (children a pod service such as VS Code drives)", () => {
  const setup = (spawn = vi.fn(async () => ({ id: "s-new", title: "Session" }))) => {
    const sessions = fakeSessions();
    const subagents = { spawn } as unknown as import("../../src/agent/subagentTools.js").SubagentManager;
    const api = createManagementApi({
      sessions, store: fakeStore([]), server: stubServer, answerInterrupt: async () => ({ ok: true }), subagents,
      models: { default: "grok", available: ["grok", "opus"] },
    });
    return { api, sessions, spawn };
  };

  it("POST creates an idle session of the conversation", async () => {
    const { api, spawn } = setup();
    const r = await call(api, "POST", "/conversations/c1/sessions", { title: "VS Code", model: "opus" });
    expect(r).toEqual({ status: 201, json: { id: "s-new", title: "Session" } });
    expect(spawn).toHaveBeenCalledWith("c1", { kind: "session", title: "VS Code", model: "opus" });
  });

  it("a titlePrefix names the session '<prefix>: New chat' until the agent titles it", async () => {
    const { api, spawn } = setup();
    expect((await call(api, "POST", "/conversations/c1/sessions", { titlePrefix: "vscode" })).status).toBe(201);
    expect(spawn).toHaveBeenCalledWith("c1", { kind: "session", title: "vscode: New chat", origin: "vscode" });
    expect((await call(api, "POST", "/conversations/c1/sessions", { titlePrefix: "VS Code" })).status).toBe(400);
  });

  it("an origin is recorded without a title prefix", async () => {
    const { api, spawn } = setup();
    expect((await call(api, "POST", "/conversations/c1/sessions", { origin: "web" })).status).toBe(201);
    expect(spawn).toHaveBeenCalledWith("c1", { kind: "session", title: "New chat", origin: "web" });
    expect((await call(api, "POST", "/conversations/c1/sessions", { origin: "Web UI" })).status).toBe(400);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("rejects an unknown model and an unknown parent without spawning", async () => {
    const { api, spawn } = setup();
    expect((await call(api, "POST", "/conversations/c1/sessions", { model: "nope" })).status).toBe(400);
    expect((await call(api, "POST", "/conversations/zz/sessions", {})).status).toBe(404);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("refuses a session under a subagent", async () => {
    const { api, sessions, spawn } = setup();
    await sessions.start("sub", undefined, undefined);
    Object.assign(sessions.get("sub")!, { parentId: "c1" });
    expect((await call(api, "POST", "/conversations/sub/sessions", {})).status).toBe(400);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("refuses a session while the parent's workspace is not running", async () => {
    const { api, sessions, spawn } = setup();
    Object.assign(sessions.get("c1")!, { status: "suspended" });
    expect((await call(api, "POST", "/conversations/c1/sessions", {})).status).toBe(409);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("a spawn limit is a 429", async () => {
    const { SubagentLimitError } = await import("../../src/agent/subagentTools.js");
    const { api } = setup(vi.fn(async () => { throw new SubagentLimitError("full"); }));
    expect((await call(api, "POST", "/conversations/c1/sessions", {})).status).toBe(429);
  });

  it("GET lists only the conversation's sessions, oldest first", async () => {
    const { api, sessions } = setup();
    for (const [id, over] of [
      ["s2", { parentId: "c1", kind: "session", createdAt: 3 }],
      ["sub", { parentId: "c1", createdAt: 1 }],
      ["s1", { parentId: "c1", kind: "session", createdAt: 2 }],
      ["other", { parentId: "c9", kind: "session", createdAt: 1 }],
    ] as const) {
      await sessions.start(id, undefined, undefined);
      Object.assign(sessions.get(id)!, over);
    }
    const r = await call(api, "GET", "/conversations/c1/sessions");
    expect((r.json as { sessions: { id: string }[] }).sessions.map((s) => s.id)).toEqual(["s1", "s2"]);
  });
});

describe("canApproveFromBroker", () => {
  it("maps the broker's snake_case answer, reason included", () => {
    expect(canApproveFromBroker({ can_approve: false, pending: false, reason: "not_pending" })).toEqual({
      canApprove: false, pending: false, reason: "not_pending",
    });
  });

  it("treats a contrib that omits pending as still pending, and drops an unknown reason", () => {
    expect(canApproveFromBroker({ can_approve: true, reason: "because" })).toEqual({ canApprove: true, pending: true });
    expect(canApproveFromBroker(null)).toEqual({ canApprove: false, pending: true });
  });
});


describe("approvals inbox (stateless)", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    request_id: "r1", message: "Read prod logs?", kind: "permissions.ask", data: {}, conversation_id: "c1",
    owner: "priya", created_at: 2000, expires_at: null, summary: "Debugging checkout 502s.", mine: false,
    can_decide: true, ...over,
  });
  const setup = (rows: unknown[] | Error, opts: { anonymous?: boolean; reply?: { status: number; body: string } } = {}) => {
    const fetched: string[] = [];
    const relay = vi.fn(async () => opts.reply ?? { status: 200, body: JSON.stringify({ agent_message: "Approved.\nLogs are readable for 1h." }) });
    const publish = vi.fn(async () => true);
    const api = createManagementApi({
      // No conversation is hosted here: any replica answers.
      sessions: fakeSessions(), store: fakeStore([]), server: stubServer,
      resolveUser: () => ({ id: opts.anonymous ? "" : "boss", anonymous: !!opts.anonymous }),
      stateless: {
        approvalInbox: {
          contribs: { permissions: { inboxPath: "/permissions/approvals/inbox" }, aws: { inboxPath: null } },
          fetch: async (path, approver) => {
            fetched.push(`${path} ${approver.id}`);
            if (rows instanceof Error) throw rows;
            return { requests: rows };
          },
          conversation: async (key) => (key === "c1" ? { id: "c1", title: "Checkout 502s", visibility: "private" } : undefined),
          person: async (id) => (id === "priya" ? { name: "Priya Patel" } : undefined),
          warn: () => {},
          relay,
          publish,
        },
      },
    });
    return { api, fetched, relay, publish };
  };

  it("lists each contrib's requests with their conversation", async () => {
    const { api, fetched } = setup([row()]);
    const { json } = await call(api, "GET", "/approval-inbox");
    expect(fetched).toEqual(["/permissions/approvals/inbox boss"]);
    expect(json).toEqual({
      unavailable: [],
      requests: [{
        contrib: "permissions", requestId: "r1", message: "Read prod logs?", kind: "permissions.ask", data: {},
        owner: "priya", ownerName: "Priya Patel", createdAt: 2000, expiresAt: null, summary: "Debugging checkout 502s.", mine: false,
        canDecide: true, conversation: { id: "c1", title: "Checkout 502s", visibility: "private" },
      }],
    });
  });

  it("says which contribs it could not read", async () => {
    const { api } = setup(new Error("down"));
    const { json } = await call(api, "GET", "/approval-inbox");
    expect(json).toEqual({ requests: [], unavailable: ["permissions"] });
  });

  it("relays an answer to the broker, then queues it for the owning host", async () => {
    const { api, relay, publish } = setup([row()]);
    const { status } = await call(api, "POST", "/approval-inbox/permissions/r1", { optionId: "approve" });
    expect(status).toBe(200);
    expect(relay).toHaveBeenCalledWith("permissions", "r1", "approve", expect.objectContaining({ id: "boss" }), undefined);
    expect(publish).toHaveBeenCalledWith({
      topic: "broker.approval.answered", source: "broker", resource: "broker:c1", conversationId: "c1", linked: ["c1"],
      title: "Approved.", body: "Logs are readable for 1h.",
      data: { contrib: "permissions", requestId: "r1", optionId: "approve" }, dedupeKey: "approval-answered:permissions:r1",
    });
  });

  it("refuses an option the request does not offer", async () => {
    const { api, relay } = setup([row({ options: [{ optionId: "approve" }, { optionId: "deny" }] })]);
    expect((await call(api, "POST", "/approval-inbox/permissions/r1", { optionId: "maybe" })).status).toBe(400);
    expect(relay).not.toHaveBeenCalled();
  });

  it("refuses even a deny from someone who may not decide it", async () => {
    const { api, relay } = setup([row({ mine: true, can_decide: false })]);
    expect((await call(api, "POST", "/approval-inbox/permissions/r1", { optionId: "deny" })).status).toBe(403);
    expect(relay).not.toHaveBeenCalled();
  });

  it("404s a request no longer in the user's inbox", async () => {
    const { api, relay } = setup([]);
    expect((await call(api, "POST", "/approval-inbox/permissions/r1", { optionId: "approve" })).status).toBe(404);
    expect(relay).not.toHaveBeenCalled();
  });

  it("queues nothing when the broker refuses or the request was already decided", async () => {
    for (const [reply, want] of [[{ status: 500, body: '{"detail":{"errors":["db down"]}}' }, 502], [{ status: 409, body: "" }, 409]] as const) {
      const { api, publish } = setup([row()], { reply });
      const { status, json } = await call(api, "POST", "/approval-inbox/permissions/r1", { optionId: "approve" });
      expect(status).toBe(want);
      if (want === 502) expect((json as { error: string }).error).toContain("db down");
      expect(publish).not.toHaveBeenCalled();
    }
  });

  it("is closed to anonymous users", async () => {
    const { api } = setup([row()], { anonymous: true });
    expect((await call(api, "GET", "/approval-inbox")).status).toBe(403);
    expect((await call(api, "POST", "/approval-inbox/permissions/r1", { optionId: "approve" })).status).toBe(403);
  });
});
