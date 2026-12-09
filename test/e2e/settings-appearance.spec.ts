/** E2E: deployment themes, repainting, and the account-saved choice. */

import { type Browser, type Page } from "@playwright/test";
import { test, expect } from "./fixtures.js";

const uniqueUser = () => `e2e-theme-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

/** Own user per test: theme choices are per account. */
async function pageAs(browser: Browser, user: string): Promise<Page> {
  const context = await browser.newContext({ extraHTTPHeaders: { "x-auth-user": user } });
  return context.newPage();
}

async function openAppearance(page: Page) {
  await page.goto("/settings/appearance");
  await expect(page.locator('[data-testid="appearance-section"]')).toBeVisible({ timeout: 20_000 });
}

const background = (page: Page) =>
  page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--background").trim());
const isDark = (page: Page) => page.evaluate(() => document.documentElement.classList.contains("dark"));

/** Click, then wait for the account to save the pick. */
async function saved(page: Page, value: string, click: () => Promise<void>) {
  const save = page.waitForResponse(
    (r) => r.url().endsWith("/user-theme") && r.request().method() === "PATCH" && (r.request().postData() ?? "").includes(value),
  );
  await click();
  await save;
}

test.describe("settings — appearance", () => {
  test.setTimeout(90_000);

  test("lists the built-in theme and the deployment's", async ({ browser }) => {
    const page = await pageAs(browser, uniqueUser());
    await openAppearance(page);
    for (const id of ["scooter", "warm-paper-dark", "ocean", "midnight"]) {
      await expect(page.locator(`[data-testid="theme-option-${id}"]`), id).toBeVisible();
    }
    await expect(page.locator('[data-testid="theme-option-scooter"]')).toHaveAttribute("aria-checked", "true");
    await page.context().close();
  });

  test("a picked theme and mode repaint the page and follow the account to a new browser", async ({ browser }) => {
    const user = uniqueUser();
    const page = await pageAs(browser, user);
    await openAppearance(page);

    await page.locator('[data-testid="theme-option-ocean"]').click();
    await page.locator('[data-testid="theme-mode-dark"]').click();
    await expect.poll(() => background(page)).toBe("#0b1d2a");
    expect(await isDark(page)).toBe(true);
    await expect(page.locator('[data-testid="theme-mode-dark"]')).toHaveAttribute("aria-checked", "true");

    // No localStorage here, so the paint comes from the account.
    const save = page.waitForResponse((r) => r.url().endsWith("/user-theme") && r.request().method() === "PATCH");
    await page.locator('[data-testid="theme-mode-light"]').click();
    await save;
    await page.context().close();

    const other = await pageAs(browser, user);
    await openAppearance(other);
    await expect(other.locator('[data-testid="theme-option-ocean"]')).toHaveAttribute("aria-checked", "true");
    await expect.poll(() => background(other)).toBe("#eef6fb");
    expect(await isDark(other)).toBe(false);
    await other.context().close();
  });

  test("a user who hasn't picked follows the deployment default, without saving it", async ({ browser }) => {
    const page = await pageAs(browser, uniqueUser());
    // Stand in for scooter.ui.defaultTheme without changing every other test's theme.
    await page.route("**/themes", async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...(await res.json()), default: "ocean" } });
    });
    const saves: string[] = [];
    page.on("request", (r) => {
      if (r.url().endsWith("/user-theme") && r.method() === "PATCH") saves.push(r.postData() ?? "");
    });
    await page.emulateMedia({ colorScheme: "light" });
    await openAppearance(page);

    const ocean = page.locator('[data-testid="theme-option-ocean"]');
    await expect(ocean).toHaveAttribute("aria-checked", "true");
    await expect(ocean.locator('[data-testid="theme-default-badge"]')).toBeVisible();
    await expect(page.locator('[data-testid="theme-default-badge"]')).toHaveCount(1);
    await expect.poll(() => background(page)).toBe("#eef6fb");
    expect(saves).toEqual([]);

    // Picking the default pins it against later default changes.
    const save = page.waitForResponse((r) => r.url().endsWith("/user-theme") && r.request().method() === "PATCH");
    await ocean.click();
    await save;
    expect(saves.map((b) => JSON.parse(b))).toEqual([{ themeId: "ocean" }]);
    await page.context().close();
  });

  test("Warm Paper Dark is built in, pins dark and follows the account", async ({ browser }) => {
    const user = uniqueUser();
    const page = await pageAs(browser, user);
    await openAppearance(page);
    await page.locator('[data-testid="theme-mode-light"]').click();
    const save = page.waitForResponse(
      (r) => r.url().endsWith("/user-theme") && r.request().method() === "PATCH" && r.request().postData()?.includes("warm-paper-dark") === true,
    );
    await page.locator('[data-testid="theme-option-warm-paper-dark"]').click();
    await save;

    await expect.poll(() => isDark(page)).toBe(true);
    expect(await background(page)).toBe("#1c1917");
    await expect(page.getByRole("button", { name: "Theme: Warm Paper Dark" })).toBeDisabled();
    await page.context().close();

    const other = await pageAs(browser, user);
    await openAppearance(other);
    await expect(other.locator('[data-testid="theme-option-warm-paper-dark"]')).toHaveAttribute("aria-checked", "true");
    await expect.poll(() => background(other)).toBe("#1c1917");
    await other.context().close();
  });

  test("a single-variant theme pins its appearance and the header toggle names it", async ({ browser }) => {
    const page = await pageAs(browser, uniqueUser());
    await openAppearance(page);
    // A reload aborts an unsaved pick; the account's choice wins.
    await saved(page, "light", () => page.locator('[data-testid="theme-mode-light"]').click());
    await saved(page, "midnight", () => page.locator('[data-testid="theme-option-midnight"]').click());

    await expect.poll(() => isDark(page)).toBe(true);
    expect(await background(page)).toBe("#05050a");
    await expect(page.locator('[data-testid="theme-mode-system"]')).toBeDisabled();
    await expect(page.getByRole("button", { name: "Theme: Midnight" })).toBeDisabled();

    // Reload paints from the cache before the app fetches anything.
    await page.reload();
    expect(await isDark(page)).toBe(true);
    await page.context().close();
  });
});
