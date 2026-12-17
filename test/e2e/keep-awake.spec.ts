/**
 * Keep-awake: the Session tab holds the sandbox up for a picked duration and releases it,
 * and Settings → Keep Awake changes the durations offered there.
 */

import { test, expect } from "./fixtures.js";

test("the Session tab holds the sandbox awake, and Release ends the hold", async ({ chat, page }) => {
  await chat.open();
  await chat.sendTurn("!echo keep awake");
  await page.locator('[data-testid="right-panel-tab-session"]').click();
  await expect(page.locator('[data-testid="sandbox-state"]')).toHaveAttribute("data-state", "running", { timeout: 60_000 });

  await expect(page.locator('[data-testid="keep-awake-idle-hint"]')).toContainText("Suspends after");
  await page.locator('[data-testid="keep-awake-12"]').click();
  await expect(page.locator('[data-testid="keep-awake-until"]')).toContainText("Kept awake until", { timeout: 15_000 });
  await expect(page.locator('[data-testid="keep-awake-idle-hint"]')).toHaveCount(0);
  if (process.env.KEEP_AWAKE_SCREENSHOTS) {
    await page.locator('[data-testid="sandbox-panel"]').screenshot({ path: `${process.env.KEEP_AWAKE_SCREENSHOTS}/session-held.png` });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.locator('[data-testid="sandbox-panel"]').screenshot({ path: `${process.env.KEEP_AWAKE_SCREENSHOTS}/session-held-dark.png` });
    await page.emulateMedia({ colorScheme: "light" });
  }

  await page.locator('[data-testid="keep-awake-release"]').click();
  await expect(page.locator('[data-testid="keep-awake-until"]')).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator('[data-testid="keep-awake-idle-hint"]')).toBeVisible();
  if (process.env.KEEP_AWAKE_SCREENSHOTS) {
    await page.locator('[data-testid="sandbox-panel"]').screenshot({ path: `${process.env.KEEP_AWAKE_SCREENSHOTS}/session-idle.png` });
  }
});

test("Settings → Keep Awake changes the durations the Session tab offers", async ({ chat, page }) => {
  await page.goto("/settings/keep-awake");
  const input = page.locator('[data-testid="keep-awake-choices"]');
  await expect(input).toHaveValue("6, 12, 24, 48");
  await input.fill("2, 8");
  await page.locator('[data-testid="keep-awake-save"]').click();
  await expect(page.locator('[data-testid="keep-awake-message"]')).toHaveText("Saved.");
  if (process.env.KEEP_AWAKE_SCREENSHOTS) {
    await page.locator('[data-testid="keep-awake-section"]').screenshot({ path: `${process.env.KEEP_AWAKE_SCREENSHOTS}/settings.png` });
  }

  await input.fill("2, 99");
  await page.locator('[data-testid="keep-awake-save"]').click();
  await expect(page.locator('[data-testid="keep-awake-message"]')).toContainText("from 1 to 48");

  await chat.open();
  await chat.sendTurn("!echo durations");
  await page.locator('[data-testid="right-panel-tab-session"]').click();
  await expect(page.locator('[data-testid="keep-awake-8"]')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('[data-testid="keep-awake-12"]')).toHaveCount(0);

  // Put the defaults back for the specs that follow.
  await page.goto("/settings/keep-awake");
  await page.locator('[data-testid="keep-awake-reset"]').click();
  await expect(page.locator('[data-testid="keep-awake-choices"]')).toHaveValue("6, 12, 24, 48");
});
