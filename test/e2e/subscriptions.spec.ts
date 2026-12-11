/** A published event wakes the agent and lists its subscription. */

import { test, expect } from "./fixtures.js";

async function currentThreadId(page: import("@playwright/test").Page): Promise<string> {
  let id = "";
  for (let i = 0; i < 150; i++) {
    id = await page.evaluate(() => {
      const raw = window.localStorage.getItem("kubenix-agent.sessions.v1");
      if (!raw) return "";
      const st = JSON.parse(raw) as { currentId?: string; sessions?: Array<{ id: string; serverId?: string }> };
      return st.sessions?.find((s) => s.id === st.currentId)?.serverId ?? "";
    });
    if (id) break;
    await page.waitForTimeout(100);
  }
  expect(id).toBeTruthy();
  return id;
}

test.describe("notification subscriptions", () => {
  test("a published event wakes the agent and shows in the subscriptions panel", async ({ chat, page, request, baseURL }) => {
    test.setTimeout(150_000);
    const base = baseURL ?? "http://localhost:5173";

    await chat.open();
    await chat.send("opening message");
    await chat.waitForReply(/dummy agent/i, 90_000);
    const threadId = await currentThreadId(page);

    const r = await request.post(`${base}/conversations/${threadId}/notifications`, {
      data: { topic: "sandbox.build", title: "Build finished", body: "all 312 tests passed" },
    });
    expect(r.status()).toBe(202);

    // Delivered as a turn under the publisher's source.
    await expect(page.getByText("Build finished").first()).toBeVisible({ timeout: 60_000 });

    // The panel polls every 15s.
    const toggle = page.locator('[data-testid="subscriptions-toggle"]');
    await expect(toggle).toHaveText(/Subscriptions \(1\)/, { timeout: 60_000 });
    await toggle.click();
    const row = page.locator('[data-testid="subscription"]');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("sandbox.*");
    await page.locator('[data-testid="subscriptions"]').screenshot({ path: test.info().outputPath("subscriptions-panel.png") });
    await page.screenshot({ path: test.info().outputPath("subscriptions-page.png") });

    // Stopping the implicit subscription mutes it.
    await row.hover();
    await page.locator('[data-testid="subscription-stop"]').click();
    await expect(toggle).toHaveText(/Subscriptions \(0\)/, { timeout: 30_000 });
    await expect(row).toContainText("muted");
  });
});
