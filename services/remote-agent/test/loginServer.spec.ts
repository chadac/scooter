/**
 * The token-entry page answers only a browser on this machine, and a submission must carry
 * the nonce of a page this run served.
 */
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { isLocalHost, startLoginServer, type LoginServer } from "../src/loginServer.js";

const TOKEN = "sk-ant-oat01-" + "a".repeat(80);

describe("isLocalHost", () => {
  it("accepts the names a local browser uses", () => {
    expect(isLocalHost("localhost:34579")).toBe(true);
    expect(isLocalHost("127.0.0.1:34579")).toBe(true);
    expect(isLocalHost("[::1]:34579")).toBe(true);
  });
  it("rejects any other name, or none", () => {
    expect(isLocalHost("agent.example.com:34579")).toBe(false);
    expect(isLocalHost("127.0.0.1.nip.io")).toBe(false);
    expect(isLocalHost(undefined)).toBe(false);
  });
});

describe("the token-entry server", () => {
  let dir: string;
  let srv: LoginServer;
  let base: string;
  let tokenFile: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "login-"));
    process.env.CLAUDE_CONFIG_DIR = dir;
    tokenFile = join(dir, "setup-token");
    srv = startLoginServer(() => {}, 0);
    base = `http://127.0.0.1:${await srv.listening}`;
  });
  afterEach(() => {
    srv.close();
    delete process.env.CLAUDE_CONFIG_DIR;
  });

  const submit = (body: Record<string, string>, host?: string) =>
    fetch(`${base}/submit`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...(host ? { host } : {}) },
      body: new URLSearchParams(body).toString(),
    });

  it("refuses a request addressed to another host", async () => {
    // fetch() drops a caller-set Host header.
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(`${base}/login`, { headers: { host: "agent.example.com" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(421);
  });

  it("refuses a submission without the page's nonce", async () => {
    const res = await submit({ token: TOKEN });
    expect(res.status).toBe(403);
    expect(existsSync(tokenFile)).toBe(false);
  });

  it("saves the token when the submission carries the page's nonce", async () => {
    const html = await (await fetch(`${base}/login`)).text();
    const nonce = /name=nonce value="([0-9a-f]+)"/.exec(html)?.[1];
    expect(nonce).toBeTruthy();
    const res = await submit({ token: TOKEN, nonce: nonce! });
    expect(res.status).toBe(200);
    await srv.done;
    expect(readFileSync(tokenFile, "utf8").trim()).toBe(TOKEN);
  });
});
