/** E2E: the header's mark opens Scooter's version and source link. */

import { readFileSync } from "node:fs";

import { test, expect } from "./fixtures.js";

const version = readFileSync(new URL("../../VERSION", import.meta.url), "utf8").trim();

test("clicking the header mark shows the release and the GitHub link", async ({ chat, page }) => {
  await chat.open();
  await page.locator('[data-testid="about-trigger"]').first().click();

  const panel = page.locator('[data-testid="about-panel"]');
  await expect(panel).toBeVisible();
  await expect(panel.locator('[data-testid="about-version"]')).toHaveText(`v${version}`);
  await expect(panel.locator('[data-testid="about-repo"]')).toHaveAttribute("href", "https://github.com/chadac-me/scooter");

  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
});

test("version.json reports the release for API clients", async ({ page }) => {
  const res = await page.request.get("/version.json");
  expect(res.ok()).toBe(true);
  expect((await res.json()).version).toBe(version);
});
