// contribs: github
/**
 * Tier 3 E2E for the github contrib's settings tab: one linked account per connection
 * (the root and each profile with userAuth), each on its own /user/<connection>/ routes.
 * The fast stack runs no broker, so the /github/user/* routes are an in-memory stand-in.
 */

import { type Page, type Route } from "@playwright/test";
import { test, expect } from "./fixtures.js";

const TAB = { contrib: "github", label: "GitHub", section: "integrations", order: 55, entry: "github/ui/SettingsTab.tsx" };

async function serveTab(page: Page) {
  await page.route("**/contrib/manifest.json", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        sources: {}, toolCards: {}, toolTitles: {}, linkProviders: [], approvals: {},
        settingsTabs: { github: TAB },
      }),
    }),
  );
}

/** The broker's /github/user/* routes: the root (github.com, OAuth) and a `work` GHES profile (PAT only). */
async function fakeBroker(page: Page) {
  const linked: Record<string, string | undefined> = { "": "alice", work: undefined };
  const calls: string[] = [];
  const json = (route: Route, body: unknown, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  const account = (c: string) => {
    const login = linked[c];
    const oauth = c === "";
    return login ? { connected: true, kind: oauth ? "oauth" : "pat", login, name: "Alice", email: "", broken: false, oauth } : { connected: false, oauth };
  };
  await page.route("**/contrib-api/github/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(/^.*\/contrib-api\/github\//, "");
    calls.push(`${req.method()} ${path}`);
    if (path === "connections") {
      return json(route, [
        { name: "", label: "GitHub", oauth: true },
        { name: "work", label: "GitHub (ghe.example.com)", oauth: false },
      ]);
    }
    const m = path.match(/^(?:(work)\/)?(account|pat)$/);
    if (!m) return json(route, { detail: "not found" }, 404);
    const c = m[1] ?? "";
    if (m[2] === "pat" && req.method() === "POST") linked[c] = "alice-ghes";
    if (m[2] === "account" && req.method() === "DELETE") linked[c] = undefined;
    return json(route, account(c));
  });
  return calls;
}

test.describe("GitHub settings tab", () => {
  test("links an account per connection, each on its own routes", async ({ page }) => {
    await serveTab(page);
    const calls = await fakeBroker(page);
    await page.goto("/settings/github");

    const root = page.getByTestId("github-linked-account");
    const work = page.getByTestId("github-work-linked-account");
    await expect(root.getByTestId("github-account-status")).toContainText("Linked as alice", { timeout: 20_000 });
    await expect(work.getByRole("heading", { name: "GitHub (ghe.example.com)" })).toBeVisible();
    await expect(work.getByRole("button", { name: /Connect/ })).toHaveCount(0);

    await work.getByLabel("GitHub (ghe.example.com) personal access token").fill("ghp_work");
    await work.getByRole("button", { name: "Save" }).click();
    await expect(work.getByTestId("github-work-account-status")).toContainText("Linked as alice-ghes");
    await expect(root.getByTestId("github-account-status")).toContainText("Linked as alice");
    expect(calls).toContain("POST work/pat");
    expect(calls).not.toContain("POST pat");
  });

  test("shows its error card when the connections can't load", async ({ page }) => {
    await serveTab(page);
    await page.route("**/contrib-api/github/**", (route) => route.fulfill({ status: 502, body: "down" }));
    await page.goto("/settings/github");
    await expect(page.getByText("Couldn't load your GitHub accounts")).toBeVisible({ timeout: 20_000 });
  });
});
