/**
 * e2e for the permanent private lock: the owner locks a conversation from the privacy panel,
 * after which the panel says so and offers no way back to shared, and the API refuses it too.
 */

import { test, expect, seedConversation } from "./fixtures.js";

test.describe("permanent private lock", () => {
  test("the owner locks a private conversation, and it can never be shared again", async ({ browser, request, baseURL }) => {
    test.setTimeout(120_000);
    const base = (baseURL ?? "http://localhost:5173").replace(/\/$/, "");
    const id = await seedConversation(request, base, "alice", "Set up my SSH key");
    const flip = await request.patch(`${base}/conversations/${id}/visibility`, {
      data: { visibility: "private" },
      headers: { "x-auth-user": "alice" },
    });
    expect(flip.ok()).toBeTruthy();

    const context = await browser.newContext({ extraHTTPHeaders: { "x-auth-user": "alice" } });
    const page = await context.newPage();
    try {
      await page.goto(`/?thread=${id}`);
      await page.locator('[data-testid="session-visibility"]').click();
      const panel = page.locator('[data-testid="privacy-panel"]');
      await expect(panel.locator('[data-testid="privacy-lock"]')).toBeVisible();
      await panel.screenshot({ path: test.info().outputPath("privacy-unlocked.png") });

      let confirm = "";
      page.once("dialog", (d) => {
        confirm = d.message();
        void d.accept();
      });
      await panel.locator('[data-testid="privacy-lock"]').click();
      expect(confirm).toMatch(/can never be made shared again/);

      await page.locator('[data-testid="session-visibility"]').click();
      await expect(panel.locator('[data-testid="privacy-locked"]')).toContainText("can never be shared");
      await expect(panel.locator('[data-testid="privacy-make-shared"]')).toHaveCount(0);
      await expect(panel.locator('[data-testid="privacy-lock"]')).toHaveCount(0);
      await panel.screenshot({ path: test.info().outputPath("privacy-locked.png") });
      await page.emulateMedia({ colorScheme: "dark" });
      await panel.screenshot({ path: test.info().outputPath("privacy-locked-dark.png") });
      await page.emulateMedia({ colorScheme: "light" });
      await page.keyboard.press("Escape");

      // A phone header folds the privacy button into the actions menu.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('[data-testid="session-menu"]:visible').click();
      await page.locator('[data-testid="session-menu-visibility"]').click();
      await expect(panel.locator('[data-testid="privacy-locked"]')).toBeVisible();
      await expect(panel.locator('[data-testid="privacy-make-shared"]')).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath("privacy-locked-phone.png") });

      const share = await request.patch(`${base}/conversations/${id}/visibility`, {
        data: { visibility: "shared", confirm: true },
        headers: { "x-auth-user": "alice" },
      });
      expect(share.status()).toBe(409);
      expect((await share.json()).error).toMatch(/locked private/);
    } finally {
      await context.close();
    }
  });
});
