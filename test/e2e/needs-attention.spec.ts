/**
 * E2E for the Needs attention page: a conversation whose agent asked a question is counted on
 * the nav link and listed on the page, and its row opens the conversation.
 */

import { test, expect } from "./fixtures.js";

test.beforeEach(() => test.setTimeout(180_000));

test("Needs attention lists a conversation waiting on the user", async ({ chat, page }) => {
  await chat.open();
  await expect(page.getByTestId("nav-attention").getByTestId("nav-badge")).toHaveCount(0);
  await page.getByTestId("nav-attention").click();
  await expect(page).toHaveURL(/\/attention$/);
  await expect(page.getByTestId("attention-page")).toContainText("Nothing waiting on you");

  await page.goto("/");
  await chat.send("??Which database should we use?");
  await expect(page.getByTestId("nav-attention").getByTestId("nav-badge")).toHaveText("1", { timeout: 30_000 });

  await page.getByTestId("nav-attention").click();
  const row = page.getByTestId("attention-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Waiting");
  if (process.env.ATTENTION_SHOTS) await page.screenshot({ path: `${process.env.ATTENTION_SHOTS}/attention.png` });

  await row.click();
  await expect(page).not.toHaveURL(/\/attention/);
  await expect(page.locator('[data-testid="interrupt-request"], [data-testid="question-request"]')).toBeVisible();
});
