// contribs: echo
/**
 * E2E for Settings on a phone (390x844), GitHub mobile style: You lists every settings tab
 * by section; each opens /settings/<tab> alone, full width, with no settings sidebar and no
 * sideways scroll, and its back button returns to You. Signed in as the fake stack's admin
 * so the Admin tabs are covered too, with the echo contrib's tab served by a manifest route.
 */

import type { Page } from "@playwright/test";
import { test, expect, PHONE, assertNoHorizontalScroll, phoneTab } from "./fixtures.js";
import { fastOnly } from "./target.js";

const ECHO = { contrib: "echo", label: "Echo", section: "integrations", order: 15, entry: "echo/ui/SettingsTab.tsx" };

async function serveEchoTab(page: Page) {
  await page.route("**/contrib/manifest.json", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ settingsTabs: { echo: ECHO } }) }),
  );
}

const youTabs = (page: Page) =>
  page.locator('[data-testid^="you-tab-"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")!.replace("you-tab-", "")));

/** Elements under `root` running past the viewport's right edge outside a clipping or
 *  scrolling box: the shell clips overflow, so the page never scrolls, and those are cut off. */
const overflowing = (page: Page, testId: string) =>
  page.getByTestId(testId).evaluate((root) => {
    const vw = window.innerWidth;
    const contained = (el: Element) => {
      for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
        if (getComputedStyle(p).overflowX !== "visible" && p.getBoundingClientRect().right <= vw + 1) return true;
      }
      return false;
    };
    return [...root.querySelectorAll("*")]
      .filter((el) => el.getBoundingClientRect().right > vw + 1 && !contained(el))
      .map((el) => el.getAttribute("data-testid") ?? `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 60)}`)
      .slice(0, 5);
  });

test.use({ viewport: PHONE });

test.describe("settings on a phone", () => {
  test.setTimeout(180_000);

  test("You sets the theme mode and shows who is signed in and the version", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveURL(/\/home$/);
    await phoneTab(page, "you");
    await expect(page.getByTestId("you-identity")).toBeVisible();
    await expect(page.getByTestId("you-about")).toContainText("Scooter v");
    await page.getByTestId("you-theme-mode-dark").click();
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);
    await page.getByTestId("you-theme-mode-light").click();
    await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
    await assertNoHorizontalScroll(page, "you");
    if (process.env.SETTINGS_SHOTS) await page.screenshot({ path: `${process.env.SETTINGS_SHOTS}/you-phone.png`, fullPage: true });
  });

  fastOnly("SCOOTER_ROLES is the fake stack's")("as an admin", () => {
    test.use({ extraHTTPHeaders: { "x-auth-user": "e2e-admin", "x-auth-email": "admin@e2e.test" } });

    test("every settings tab opens alone from You, fits the phone, and goes back to You", async ({ page }) => {
      await serveEchoTab(page);
      await page.goto("/you");
      await expect(page.getByTestId("you-identity")).toHaveText("admin@e2e.test");
      await expect(page.getByTestId("you-tab-users")).toBeVisible({ timeout: 20_000 });
      const ids = await youTabs(page);
      expect(ids).toEqual(expect.arrayContaining(["appearance", "skills", "hooks", "tasks", "claude", "echo", "users", "roles"]));

      for (const id of ids) {
        await page.getByTestId(`you-tab-${id}`).click();
        await expect(page, id).toHaveURL(new RegExp(`/settings/${id}$`));
        await expect(page.getByTestId(`settings-panel-${id}`), id).toBeVisible();
        await expect(page.getByTestId("settings-tabs"), id).toBeHidden();
        await expect(page.getByTestId("tab-you"), id).toHaveAttribute("aria-current", "page");
        // Give the tab's lists a moment to load before measuring; the event streams never idle.
        await page.waitForLoadState("networkidle", { timeout: 1_500 }).catch(() => {});
        await assertNoHorizontalScroll(page, `settings ${id}`);
        expect(await overflowing(page, `settings-panel-${id}`), `${id} cut off at the right edge`).toEqual([]);
        if (process.env.SETTINGS_SHOTS) await page.screenshot({ path: `${process.env.SETTINGS_SHOTS}/settings-${id}.png`, fullPage: true });
        const panel = await page.getByTestId(`settings-panel-${id}`).boundingBox();
        expect(panel!.width, `${id} is full width`).toBeGreaterThan(PHONE.width - 40);
        await page.getByTestId("settings-back").click();
        await expect(page, id).toHaveURL(/\/you$/);
      }
    });
  });
});
