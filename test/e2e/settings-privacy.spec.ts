/** E2E: Settings → Privacy, the account's choice for automated senders. */

import { type Browser, type Page } from "@playwright/test";
import { test, expect } from "./fixtures.js";

const uniqueUser = () => `e2e-privacy-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

async function pageAs(browser: Browser, user: string): Promise<Page> {
  const context = await browser.newContext({ extraHTTPHeaders: { "x-auth-user": user } });
  return context.newPage();
}

const choice = (page: Page, policy: string) => page.locator(`[data-testid="automated-${policy}"]`);

/** Click, then wait for the account to save it. */
async function saved(page: Page, click: () => Promise<void>) {
  const save = page.waitForResponse((r) => r.url().endsWith("/user-privacy") && r.request().method() === "PATCH");
  await click();
  expect((await save).status()).toBe(200);
}

test.describe("settings — privacy", () => {
  test.setTimeout(90_000);

  test("a chosen policy follows the account, and the default comes back", async ({ browser }) => {
    const user = uniqueUser();
    const page = await pageAs(browser, user);
    await page.goto("/settings/privacy");
    await expect(choice(page, "trust")).toHaveAttribute("aria-checked", "true", { timeout: 20_000 });
    await expect(page.locator('[data-testid="automated-reset"]')).toHaveCount(0);

    await saved(page, () => choice(page, "hold").click());
    await expect(choice(page, "hold")).toHaveAttribute("aria-checked", "true");
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/privacy-light.png`, fullPage: true });

    const again = await pageAs(browser, user);
    await again.goto("/settings/privacy");
    await expect(choice(again, "hold")).toHaveAttribute("aria-checked", "true", { timeout: 20_000 });
    if (process.env.SCREENSHOT_DIR) {
      await again.emulateMedia({ colorScheme: "dark" });
      await again.evaluate(() => document.documentElement.classList.add("dark"));
      await again.screenshot({ path: `${process.env.SCREENSHOT_DIR}/privacy-dark.png`, fullPage: true });
    }

    await saved(again, () => again.locator('[data-testid="automated-reset"]').click());
    await expect(choice(again, "trust")).toHaveAttribute("aria-checked", "true");
    await page.context().close();
    await again.context().close();
  });
});
