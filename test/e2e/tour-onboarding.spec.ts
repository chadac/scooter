// contribs: tour
/**
 * The tour contrib's onboarding: the sidebar's "Getting started" chip and the
 * /getting-started link. The broker's /tour/user/* routes are stubbed at the browser;
 * each describe signs in as its own fresh user, so "no conversations yet" holds.
 */

import { type Page, type Route } from "@playwright/test";
import { test, expect, seedConversation, shot } from "./fixtures.js";

const RUN = Date.now().toString(36);
const userFor = (what: string) => `tour-e2e-${what}-${RUN}`;

const STEPS = [
  { id: "privacy", title: "Private or shared", why: "Who sees it.", optional: false, status: "done" },
  { id: "link-github", title: "Link your GitHub account", why: "PRs as you.", optional: false, status: "todo" },
  { id: "ssh-key", title: "Use your SSH key", why: "Push as you.", optional: true, status: "todo" },
];

interface Stub {
  started: boolean;
  conversation_id: string | null;
  dismissed?: boolean;
  finished?: boolean;
  steps?: typeof STEPS;
}

/** Serve the manifest and the tour's routes; resolves the PUT bodies as they arrive. */
async function serve(page: Page, stub: Stub) {
  const puts: Array<{ path: string; body: unknown }> = [];
  await page.route("**/contrib/manifest.json", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        sidebar: { tour: { contrib: "tour", label: "Getting started", order: 10, entry: "tour/ui/SidebarItem.tsx" } },
        threadHeaders: { tour: { contrib: "tour", label: "Welcome", order: 100, entry: "tour/ui/Welcome.tsx" } },
        views: {
          "getting-started": { contrib: "tour", label: "Getting started", order: 100, entry: "tour/ui/GettingStarted.tsx", switcher: false },
        },
      }),
    }),
  );
  await page.route("**/contrib-api/tour/**", async (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(/^.*\/contrib-api\/tour\//, "");
    if (req.method() === "PUT") {
      const body = req.postDataJSON() as Record<string, unknown>;
      puts.push({ path, body });
      if (path === "conversation") Object.assign(stub, { conversation_id: body.conversation_id, started: true });
      if (path === "dismissed") stub.dismissed = Boolean(body.dismissed);
      return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        intro: "Welcome to Scooter at Acme.",
        steps: stub.steps ?? STEPS,
        finished: stub.finished ?? false,
        conversation_id: stub.conversation_id,
        dismissed: stub.dismissed ?? false,
        started: stub.started,
        admin: false,
      }),
    });
  });
  return puts;
}

test.describe("Getting started, a new user's first visit", () => {
  const user = userFor("first");
  test.use({ extraHTTPHeaders: { "x-auth-user": user } });

  test("opens a private Getting started conversation under a welcome, and shows the checklist", async ({ page }) => {
    const stub: Stub = { started: false, conversation_id: null };
    const puts = await serve(page, stub);
    await page.goto("/");

    await expect(page).toHaveURL(/[?&]thread=/, { timeout: 30_000 });
    const id = new URL(page.url()).searchParams.get("thread");
    await expect.poll(() => puts.find((p) => p.path === "conversation")?.body).toEqual({ conversation_id: id });
    // The intro is drawn above the thread at once; the agent gets only the cue.
    await expect(page.getByTestId("tour-welcome")).toContainText("Welcome to Scooter at Acme.");
    await expect(page.locator(".aui-user-message-content").first()).toHaveText("Start the tour.");
    const row = page.locator(`[data-conversation-id="${id}"]`);
    await expect(row).toContainText("Getting started");
    await expect(row.getByTestId("session-private")).toBeVisible();

    const chip = page.getByTestId("tour-chip");
    await expect(chip).toBeVisible();
    await expect(page.getByTestId("tour-chip-progress")).toHaveText("1 of 2");
    await expect(chip).toHaveAttribute("data-current", "true");
    await shot(page, "getting-started-first-visit");
  });
});

test.describe("Getting started, the chip", () => {
  const user = userFor("chip");
  test.use({ extraHTTPHeaders: { "x-auth-user": user } });

  test("opens the user's conversation, and hides when dismissed", async ({ page, request, baseURL }) => {
    const base = (baseURL ?? "").replace(/\/$/, "");
    const id = await seedConversation(request, base, user, "Getting started");
    const other = await seedConversation(request, base, user, "Something else");
    const stub: Stub = { started: true, conversation_id: id };
    const puts = await serve(page, stub);
    await page.goto(`/?thread=${other}`);

    const chip = page.getByTestId("tour-chip");
    await expect(chip).toBeVisible({ timeout: 30_000 });
    await expect(chip).not.toHaveAttribute("data-current", "true");
    // Only the tour's own conversation is welcomed.
    await expect(page.getByTestId("tour-welcome")).toHaveCount(0);
    await shot(page, "getting-started-chip");
    await page.getByTestId("tour-chip-open").click();
    await expect(page).toHaveURL(new RegExp(`[?&]thread=${id}`));
    await expect(chip).toHaveAttribute("data-current", "true");
    expect(puts.filter((p) => p.path === "conversation")).toEqual([]);

    await chip.hover();
    await page.getByTestId("tour-chip-dismiss").click();
    await expect(chip).toHaveCount(0);
    expect(puts.find((p) => p.path === "dismissed")?.body).toEqual({ dismissed: true });
  });

  test("is not drawn once every required step is done or skipped", async ({ page }) => {
    await serve(page, { started: true, conversation_id: null, finished: true });
    await page.goto("/");
    await expect(page.getByTestId("sidebar")).toBeVisible();
    await page.waitForTimeout(1_500);
    await expect(page.getByTestId("tour-chip")).toHaveCount(0);
  });
});

test.describe("Getting started, the link", () => {
  const user = userFor("link");
  test.use({ extraHTTPHeaders: { "x-auth-user": user } });

  test("/getting-started opens the user's own conversation, and makes one when it is gone", async ({ page, request, baseURL }) => {
    const base = (baseURL ?? "").replace(/\/$/, "");
    const id = await seedConversation(request, base, user, "Getting started");
    const stub: Stub = { started: true, conversation_id: id };
    const puts = await serve(page, stub);

    await page.goto("/getting-started");
    await expect(page).toHaveURL(new RegExp(`/\\?thread=${id}$`), { timeout: 30_000 });
    expect(puts).toEqual([]);

    stub.conversation_id = "deleted-long-ago";
    await page.goto("/getting-started");
    await expect.poll(() => puts.find((p) => p.path === "conversation")?.body, { timeout: 30_000 }).toBeTruthy();
    const made = (puts.find((p) => p.path === "conversation")?.body as { conversation_id: string }).conversation_id;
    expect(made).not.toBe(id);
    await expect(page).toHaveURL(new RegExp(`[?&]thread=${made}`));
    await expect(page.locator('[data-tour="nav.views"]')).toHaveCount(0);
  });
});

test.describe("Getting started on a phone", () => {
  const user = userFor("phone");
  test.use({ extraHTTPHeaders: { "x-auth-user": user }, viewport: { width: 390, height: 844 } });

  test("the chip sits at the top of the conversation drawer", async ({ page, request, baseURL }) => {
    const base = (baseURL ?? "").replace(/\/$/, "");
    const id = await seedConversation(request, base, user, "Getting started");
    await serve(page, { started: true, conversation_id: id });
    await page.goto(`/?thread=${id}`);
    await page.getByTestId("mobile-nav-open").click();
    await expect(page.getByTestId("tour-chip")).toBeInViewport({ timeout: 30_000 });
    await page.waitForTimeout(400); // the drawer slides in
    await shot(page, "getting-started-chip-mobile");
  });
});
