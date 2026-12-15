// contribs: settings ssh
/**
 * The settings contrib's card. The broker raises it like any contrib approval (kind
 * `settings.show`, placed in the thread), drawn by contrib/settings/ui/SettingsCard.tsx
 * around the real SSH tab. The /ssh/user/* broker routes are stubbed at the browser.
 */

import { type APIRequestContext, type Page, type Route } from "@playwright/test";
import { test, expect, shot } from "./fixtures.js";

const KEY = { public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEXAMPLE alice@scooter", fingerprint: "SHA256:old", created_at: "2026-12-01T00:00:00Z" };

async function serve(page: Page) {
  await page.route("**/contrib/manifest.json", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        sources: {}, toolCards: {}, toolTitles: {}, linkProviders: [],
        approvals: { settings: { gatedOption: "done" } },
        settingsTabs: { ssh: { contrib: "ssh", label: "SSH key", section: "identity", order: 50, entry: "ssh/ui/SettingsTab.tsx" } },
        interruptRenderers: { "settings.show": { contrib: "settings", entry: "settings/ui/SettingsCard.tsx", placement: "thread" } },
      }),
    }),
  );
  const json = (route: Route, body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/contrib-api/ssh/**", (route) => json(route, KEY));
}

/** This test's conversation, from the UI's persisted selection. */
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

/** Raise the card exactly as scooter_contrib_settings.cards shapes it. */
function show(request: APIRequestContext, base: string, conv: string, requestId: string) {
  return request.post(`${base}/conversations/${encodeURIComponent(conv)}/approvals/settings`, {
    headers: { "Content-Type": "application/json" },
    data: {
      request_id: requestId,
      message: "The agent opened your SSH key settings here.",
      kind: "settings.show",
      data: { tab: "ssh", label: "SSH key", reason: "Add this key to your git server", focus: null },
      options: [{ optionId: "done", name: "Done", kind: "allow_once" }],
    },
  });
}

test.describe("settings card", () => {
  test.beforeEach(({ page }) => serve(page));

  test("draws the tab in the thread, not in Approvals, and leaves on Done", async ({ chat, page, baseURL, request }) => {
    const base = (baseURL ?? "").replace(/\/$/, "");
    await chat.open();
    await chat.send("set up ssh");
    await chat.waitForReply(/dummy agent/i);
    const conv = await conversationId(page);

    expect((await show(request, base, conv, `settings-${Date.now()}`)).status()).toBe(202);
    const card = page.locator('[data-testid="settings-card"]');
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card).toContainText("Add this key to your git server");
    await expect(card.getByText(/SHA256:old/)).toBeVisible({ timeout: 15_000 });
    // A thread card isn't an approval: no Approvals entry, no switch to that tab.
    await expect(page.locator('[data-testid="interrupt-panel"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="right-panel-tab-approvals"]')).not.toHaveAttribute("aria-selected", "true");
    await shot(page, "settings card in the thread");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(1_000);
    await shot(page, "settings card in the thread dark");
    await page.emulateMedia({ colorScheme: "light" });

    await card.locator('[data-testid="settings-card-done"]').click();
    await expect(card).toHaveCount(0, { timeout: 15_000 });
  });
});
