/** Every phone screen is reachable through the UI alone, starting from `/`, on a phone and a tablet. */
import { test, expect, PHONE, assertNoHorizontalScroll, checkpoint, phoneTab } from "./fixtures.js";

// Everything below desk (1200px) gets the phone layout.
for (const [name, viewport] of [
  ["a phone", PHONE],
  ["a tablet", { width: 1024, height: 768 }],
] as const) {
  test.describe(name, () => {
    test.use({ viewport });

    test(`on ${name}, every screen is reachable from the tab bar and back`, async ({ page, chat }) => {
      test.setTimeout(120_000);
      const at = async (when: string) => {
        await assertNoHorizontalScroll(page, when);
        await checkpoint(page, when);
      };
      // Every page but Home has Back and Home, and the tab bar.
      const away = async (when: string) => {
        await expect(page.getByTestId("tab-bar"), when).toBeVisible();
        await expect(page.getByTestId("header-home"), when).toBeVisible();
        await at(when);
      };

      await page.goto("/");
      await expect(page.getByTestId("home-page")).toBeVisible();
      await expect(page.getByTestId("tab-home")).toHaveAttribute("aria-current", "page");
      await at("home");
      await expect(page.getByTestId("header-home")).toHaveCount(0);

      // Home › each My work row, then back to Home by the tab bar.
      const work = await page
        .locator('[data-testid="home-work"] [data-testid^="home-work-"]:not([data-testid$="-count"])')
        .evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")!));
      expect(work).toEqual(expect.arrayContaining(["home-work-chats", "home-work-attention"]));
      // Back from each, then Home from each.
      for (const id of work) {
        await page.getByTestId(id).click();
        await expect(page.getByTestId("home-page")).toBeHidden();
        await away(id);
        await page.getByTestId("mobile-nav-open").click();
        await expect(page.getByTestId("home-page")).toBeVisible();
        await page.getByTestId(id).click();
        await page.getByTestId("header-home").click();
        await expect(page.getByTestId("home-page")).toBeVisible();
      }

      // The first listed view (Boards) has a tab of its own.
      const viewTab = page.locator('[data-testid^="tab-view-"]');
      if (await viewTab.count()) {
        await viewTab.click();
        await expect(page.getByTestId("contrib-view")).toBeVisible();
        await expect(viewTab).toHaveAttribute("aria-current", "page");
        await away("view tab");
      }

      // Chats › a new conversation › the session sheet › Approvals › close › back.
      await phoneTab(page, "chats");
      await expect(page.getByTestId("sidebar")).toBeVisible();
      await at("chats");
      await page.getByTestId("new-session").click();
      await expect(chat.input()).toBeVisible({ timeout: 20_000 });
      await chat.send("phone walk");
      await chat.waitForReply(/dummy agent/i);
      await away("conversation");
      await page.getByTestId("mobile-panel-open").click();
      await expect(page.getByTestId("right-panel")).toHaveAttribute("data-sheet", "open");
      await page.getByTestId("right-panel-tab-approvals").click();
      await at("session sheet, approvals");
      await page.getByTestId("right-panel-backdrop").click({ position: { x: 20, y: 20 } });
      await expect(page.getByTestId("right-panel")).toHaveAttribute("data-sheet", "closed");
      await page.getByTestId("mobile-nav-open").click();
      await expect(page.getByTestId("tab-chats")).toHaveAttribute("aria-current", "page");

      // Needs attention.
      await phoneTab(page, "attention");
      await away("needs attention");

      // You › every settings tab › back.
      await phoneTab(page, "you");
      await expect(page.getByTestId("you-page")).toBeVisible();
      await away("you");
      const tabs = await page
        .locator('[data-testid^="you-tab-"]')
        .evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")!));
      expect(tabs.length).toBeGreaterThan(0);
      for (const id of tabs) {
        await page.getByTestId(id).click();
        await expect(page).toHaveURL(new RegExp(`/settings/${id.replace("you-tab-", "")}(\\?|$)`));
        await expect(page.getByTestId("tab-bar")).toBeVisible();
        await expect(page.getByTestId("header-home")).toBeVisible();
        await at(id);
        await page.getByTestId("settings-back").click();
        await expect(page.getByTestId("you-page")).toBeVisible();
      }
    });
  });
}
