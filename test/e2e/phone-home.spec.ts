// contribs: echo
/**
 * E2E for Home on a phone (390x844): the bare app lands on Home, each My work row lands
 * on its screen, the search opens Chats with the query, and Recent and Starred open their
 * conversation. Nothing scrolls sideways. The echo contrib's view stands in for a listed
 * contrib view, served by a manifest route since the fast stack has none.
 */

import { test, expect, PHONE, assertNoHorizontalScroll, phoneTab } from "./fixtures.js";

test.beforeEach(() => test.setTimeout(180_000));

test("Home's My work rows, search, Starred and Recent each land on their screen on a phone", async ({ chat, page }) => {
  await page.route("**/contrib/manifest.json", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ views: { echo: { contrib: "echo", label: "Echo", order: 10, entry: "echo/ui/View.tsx" } } }),
    }),
  );
  // A conversation to list, starred from the desktop header.
  await chat.open();
  await chat.sendTurn("hello from home");
  const star = page.locator('[data-testid="header-conversation"] [data-testid="session-star"]');
  await star.click();
  await expect(page.locator('[data-starred="true"]').first()).toBeAttached({ timeout: 10_000 });

  await page.setViewportSize(PHONE);
  await page.goto("/");
  await expect(page).toHaveURL(/\/home$/);
  const home = page.getByTestId("home-page");
  await expect(home).toBeVisible();
  await expect(page.getByTestId("tab-home")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("home-recent-row").first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("home-starred-row")).toHaveCount(1);
  await assertNoHorizontalScroll(page, "home");
  if (process.env.HOME_SHOTS) await page.screenshot({ path: `${process.env.HOME_SHOTS}/home-phone.png`, fullPage: true });

  const rows: Array<[string, RegExp, string]> = [
    ["chats", /\/chats$/, "tab-chats"],
    ["attention", /\/attention$/, "attention-page"],
    ["echo", /\/echo$/, "contrib-view"],
    ["starred", /\/chats$/, "tab-chats"],
  ];
  for (const [id, url, landed] of rows) {
    await page.getByTestId(`home-work-${id}`).click();
    await expect(page, id).toHaveURL(url);
    await expect(page.getByTestId(landed), id).toBeVisible();
    if (landed.startsWith("tab-")) await expect(page.getByTestId(landed)).toHaveAttribute("aria-current", "page");
    await phoneTab(page, "home");
  }

  await page.getByTestId("home-search").fill("hello");
  await expect(page).toHaveURL(/\/chats$/);
  await expect(page.getByTestId("session-search")).toHaveValue("hello");
  await page.getByTestId("session-search").fill("");
  await phoneTab(page, "home");

  await page.getByTestId("home-starred-row").click();
  await expect(chat.input()).toBeVisible();
  // The keyboard waits for a tap, so the tab bar stays until the composer is focused.
  await expect(chat.input()).not.toBeFocused();
  await expect(page.getByTestId("tab-bar")).toBeVisible();
  await page.goBack();
  await expect(home).toBeVisible();
  await page.getByTestId("home-recent-row").first().click();
  await expect(chat.input()).toBeVisible();
  await expect(page.locator(".aui-user-message-content", { hasText: "hello from home" })).toBeVisible({ timeout: 20_000 });
});
