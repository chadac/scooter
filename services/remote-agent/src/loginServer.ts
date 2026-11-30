/**
 * Local token-entry server on port 34579. The page instructs the user to run `claude
 * setup-token` on their own machine and paste the resulting token, which is persisted to
 * the volume (see claudeCreds.ts).
 */

import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";

import { looksLikeSetupToken, writeToken } from "./claudeCreds.js";

const PORT = Number(process.env.LOGIN_PORT ?? 34579);

/** Whether a Host header names this machine; the page is for the browser beside the container only. */
export function isLocalHost(host: string | undefined): boolean {
  const name = (host ?? "").replace(/:\d+$/, "").toLowerCase();
  return name === "localhost" || name === "127.0.0.1" || name === "[::1]";
}

const page = (title: string, inner: string): string =>
  `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">` +
  `<style>body{font:16px/1.5 system-ui,sans-serif;max-width:42rem;margin:3rem auto;padding:0 1rem}` +
  `button{background:#d77757;color:#fff;border:0;border-radius:.4rem;padding:.6rem 1rem;font-size:1rem;cursor:pointer}` +
  `input{width:100%;box-sizing:border-box;padding:.6rem;font-size:1rem;border:1px solid #ccc;border-radius:.4rem;margin:.5rem 0}` +
  `code,pre{background:#f4f4f4;padding:.15rem .4rem;border-radius:.3rem}pre{padding:.6rem;white-space:pre-wrap;word-break:break-all}` +
  `</style><h2>${title}</h2>${inner}`;

const loginPage = (nonce: string): string =>
  page(
    "Connect your Claude account",
    `<p>On <b>your own machine</b> (where you're signed in to Claude), run:</p>` +
      `<pre>claude setup-token</pre>` +
      `<p>Approve in the browser, then copy the token it prints (starts with <code>sk-ant-oat</code>) and paste it here:</p>` +
      `<form method=POST action=/submit>` +
      `<input type=hidden name=nonce value="${nonce}">` +
      `<input name=token placeholder="sk-ant-oat01-…" autofocus autocomplete=off spellcheck=false>` +
      `<button type=submit>Connect</button></form>` +
      `<p style="color:#888;font-size:.9rem">The token stays in this container on your machine; it never reaches Scooter.</p>`
  );

export interface LoginServer {
  /** Resolves once the user submits a valid token. */
  done: Promise<void>;
  /** Resolves with the bound port once the server listens. */
  listening: Promise<number>;
  url: string;
  close(): void;
}

/** Start the token-entry server; `done` resolves when the user pastes a valid setup token. */
export function startLoginServer(log: (m: string) => void = console.log, port = PORT): LoginServer {
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));
  // A submission must come from a page this run served.
  const nonce = randomBytes(16).toString("hex");

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);

    // Another name resolving here is not this machine's browser.
    if (!isLocalHost(req.headers.host)) {
      res.writeHead(421, { "Content-Type": "text/plain" });
      res.end("open this page as http://localhost:" + port + "/login\n");
      return;
    }

    if (req.method === "POST" && url.pathname === "/submit") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const form = new URLSearchParams(raw);
      if (form.get("nonce") !== nonce) {
        res.writeHead(403, { "Content-Type": "text/html" });
        res.end(page("Stale form", `<p>Open <a href=/login>the login page</a> again and paste the token there.</p>`));
        return;
      }
      const token = (form.get("token") ?? "").trim();
      if (!looksLikeSetupToken(token)) {
        res.writeHead(400, { "Content-Type": "text/html" });
        res.end(page("Not a setup token", `<p>That doesn't look like a <code>sk-ant-oat…</code> token. <a href=/login>Try again</a>.</p>`));
        return;
      }
      try {
        await writeToken(token);
        log("Setup token saved — connecting.");
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(page("Connected ✓", `<p>Your Claude token is saved. You can close this tab; the agent is starting.</p>`));
        resolveDone();
      } catch (err) {
        res.writeHead(500, { "Content-Type": "text/html" });
        res.end(page("Save failed", `<pre>${err instanceof Error ? err.message : String(err)}</pre><p><a href=/login>Try again</a></p>`));
      }
      return;
    }

    if (url.pathname === "/login" || url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(loginPage(nonce));
      return;
    }

    res.writeHead(404, { "Content-Type": "text/html" });
    res.end(page("Not found", `<p><a href=/login>Go to login</a></p>`));
  });

  // 0.0.0.0: Docker's published port arrives on the container's own address.
  const listening = new Promise<number>((resolve) =>
    server.listen(port, "0.0.0.0", () => {
      const bound = (server.address() as { port: number }).port;
      log(`token-entry server on http://localhost:${bound}/login — paste your \`claude setup-token\` output there`);
      resolve(bound);
    }),
  );

  return {
    done,
    listening,
    url: `http://localhost:${port}/login`,
    close: () => server.close(),
  };
}
