// contribs: tour
/** The tour contrib's coachmark: an overlay card that reveals and spotlights one UI anchor. */

import { readFileSync } from "node:fs";
import { type APIRequestContext, type Page } from "@playwright/test";
import { test, expect, shot } from "./fixtures.js";

const CORE = JSON.parse(readFileSync(new URL("../../services/ui/src/anchors.json", import.meta.url), "utf8")) as Record<string, object>;
const KEY = { public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEXAMPLE alice@scooter", fingerprint: "SHA256:old", created_at: "2026-12-01T00:00:00Z" };

async function serve(page: Page, canApprove = true) {
  await page.route("**/contrib/manifest.json", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        sources: {}, toolCards: {}, toolTitles: {}, linkProviders: [],
        approvals: { tour: { gatedOption: "ack", blockedTitle: "x", blockedHint: "x" } },
        settingsTabs: { ssh: { contrib: "ssh", label: "SSH key", section: "identity", order: 50, entry: "ssh/ui/SettingsTab.tsx" } },
        interruptRenderers: { "tour.highlight": { contrib: "tour", entry: "tour/ui/Coachmark.tsx", placement: "overlay" } },
        anchors: {
          ...Object.fromEntries(Object.entries(CORE).map(([id, a]) => [id, { contrib: null, ...a }])),
          "settings.ssh": { contrib: "ssh", label: "SSH key settings", description: "", reveal: { route: "settings/ssh" } },
          "panel.gone": { contrib: "gone", label: "Gone section", description: "", reveal: { route: "chat" } },
        },
      }),
    }),
  );
  // The broker's can-approve: the owner may answer, anyone else may not.
  await page.route("**/approvals/tour/*/can-approve", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(canApprove ? { canApprove: true, pending: true } : { canApprove: false, pending: true, reason: "not_eligible" }) }),
  );
  await page.route("**/contrib-api/ssh/**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(KEY) }));
}

async function conversationId(page: Page): Promise<string> {
  let id = "";
  await expect(async () => {
    id = await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("kubenix-agent.sessions.v1") ?? "{}") as {
        currentId?: string;
        sessions?: Array<{ id: string; serverId?: string }>;
      };
      return st.sessions?.find((s) => s.id === st.currentId)?.serverId ?? "";
    });
    expect(id).toBeTruthy();
  }).toPass({ timeout: 30_000 });
  return id;
}

/** Raise the card exactly as scooter_contrib_tour.cards shapes it. */
function highlight(request: APIRequestContext, base: string, conv: string, anchor: string, text: string, next = "Got it") {
  return request.post(`${base}/conversations/${encodeURIComponent(conv)}/approvals/tour`, {
    headers: { "Content-Type": "application/json" },
    data: {
      request_id: `tour-${anchor}-${Date.now()}`,
      message: `The agent is pointing at the ${anchor}.`,
      kind: "tour.highlight",
      data: { anchor, label: anchor, text, next_label: next },
      options: [
        { optionId: "ack", name: next, kind: "allow_once" },
        { optionId: "not-found", name: "I can't see it", kind: "reject_once" },
      ],
    },
  });
}

async function start(chat: { open(): Promise<void>; send(t: string): Promise<void>; waitForReply(r: RegExp): Promise<void> }, page: Page) {
  await chat.open();
  await chat.send("show me around");
  await chat.waitForReply(/dummy agent/i);
  return conversationId(page);
}

const inside = (outer: { x: number; y: number; width: number; height: number }, inner: { x: number; y: number; width: number; height: number }) =>
  outer.x <= inner.x && outer.y <= inner.y && outer.x + outer.width >= inner.x + inner.width && outer.y + outer.height >= inner.y + inner.height;

test.describe("tour coachmark", () => {
  test("spotlights the model picker, stays out of Approvals, and leaves on Got it", async ({ chat, page, baseURL, request }) => {
    await serve(page);
    const base = (baseURL ?? "").replace(/\/$/, "");
    const conv = await start(chat, page);

    expect((await highlight(request, base, conv, "composer.model-picker", "**Model picker.** Switch the model this conversation runs on.")).status()).toBe(202);
    const mark = page.locator('[data-testid="tour-coachmark"]');
    await expect(mark).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid="tour-callout"]')).toContainText("Switch the model");
    const spot = (await page.locator('[data-testid="tour-spotlight"]').boundingBox())!;
    const target = (await page.locator('[data-tour="composer.model-picker"]').boundingBox())!;
    expect(inside(spot, target)).toBe(true);
    await expect(page.locator('[data-testid="interrupt-panel"]')).toHaveCount(0);
    await shot(page, "coachmark on the model picker");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(500);
    await shot(page, "coachmark on the model picker dark");
    await page.emulateMedia({ colorScheme: "light" });

    await page.locator('[data-testid="tour-next"]').click();
    await expect(mark).toHaveCount(0, { timeout: 15_000 });
  });

  test("opens Settings to point at a settings tab", async ({ chat, page, baseURL, request }) => {
    await serve(page);
    const base = (baseURL ?? "").replace(/\/$/, "");
    const conv = await start(chat, page);

    expect((await highlight(request, base, conv, "settings.ssh", "Add your SSH key here.", "Next")).status()).toBe(202);
    await expect(page).toHaveURL(/\/settings\/ssh(\?|$)/, { timeout: 30_000 });
    await expect(page.locator('[data-testid="tour-coachmark"]')).toHaveAttribute("data-anchor", "settings.ssh");
    await expect(page.locator('[data-testid="tour-next"]')).toHaveText("Next");
    await shot(page, "coachmark on a settings tab");
  });

  test("on a phone, spotlights the composer, and opens the Chats screen to point at the conversation list", async ({ chat, page, baseURL, request }) => {
    await serve(page);
    const base = (baseURL ?? "").replace(/\/$/, "");
    const conv = await start(chat, page);
    await page.setViewportSize({ width: 390, height: 844 });
    const mark = page.locator('[data-testid="tour-coachmark"]');
    const spotlit = async (target: string) => {
      await expect(mark).toBeVisible({ timeout: 30_000 });
      await expect(page.locator(target)).toBeInViewport();
      const spot = (await page.locator('[data-testid="tour-spotlight"]').boundingBox())!;
      expect(inside(spot, (await page.locator(target).boundingBox())!)).toBe(true);
    };

    // In the conversation the composer is on screen.
    expect((await highlight(request, base, conv, "composer.model-picker", "Switch the model here.")).status()).toBe(202);
    await spotlit('[data-tour="composer.model-picker"]');
    await page.locator('[data-testid="tour-next"]').click();
    await expect(mark).toHaveCount(0, { timeout: 15_000 });

    // A phone has no sessions drawer: the anchor's reveal routes to /chats.
    expect((await highlight(request, base, conv, "sidebar.new-conversation", "Start a new conversation here.")).status()).toBe(202);
    await expect(page).toHaveURL(/\/chats(\?|$)/, { timeout: 30_000 });
    await spotlit('[data-testid="new-session"]');
    await shot(page, "coachmark on the sidebar mobile");
  });

  test("answers not-found when the anchor isn't on screen", async ({ chat, page, baseURL, request }) => {
    await serve(page);
    const base = (baseURL ?? "").replace(/\/$/, "");
    const conv = await start(chat, page);
    const answered = page.waitForRequest((r) => r.method() === "POST" && /"not-found"/.test(r.postData() ?? ""), { timeout: 30_000 });

    expect((await highlight(request, base, conv, "panel.gone", "Nothing here.")).status()).toBe(202);
    await answered;
    await expect(page.locator('[data-testid="tour-coachmark"]')).toHaveCount(0);
  });

  test("is not drawn for a viewer who may not answer it", async ({ chat, page, baseURL, request }) => {
    await serve(page, false);
    const base = (baseURL ?? "").replace(/\/$/, "");
    const conv = await start(chat, page);

    expect((await highlight(request, base, conv, "composer", "Write here.")).status()).toBe(202);
    await page.waitForTimeout(3_000);
    await expect(page.locator('[data-testid="tour-coachmark"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="overlay-interrupts"]')).toBeAttached();
  });
});
