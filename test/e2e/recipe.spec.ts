/**
 * E2E (fast): an assistant ```recipe block renders as a recipe card whose servings
 * stepper rescales amounts. The fence comes from a `!printf` (backticks via octal, as in
 * share-embed.spec.ts); a route serves the recipe contrib's manifest row.
 */

import type { Page } from "@playwright/test";

import { test, expect } from "./fixtures.js";

const BT = `"$(printf '\\140\\140\\140')"`;
const PHOTO = "https://photos.example.com/bowl.jpg";

const RECIPE = JSON.stringify({
  title: "Lentil Bowl",
  servings: 4,
  images: [{ src: PHOTO, alt: "the bowl", credit: "example.com" }],
  ingredients: [
    { id: "lentils", amount: 240, unit: "grams", name: "dry lentils" },
    { id: "salt", amount: 1, unit: "teaspoon", name: "salt" },
  ],
  steps: [{ title: "Simmer", text: "Cover {lentils} with water." }, "Season with {salt}."],
});

const fenceCmd = (lang: string, body: string) => `!printf '%s\\n' ${BT}${lang} '${body}' ${BT}`;

const MANIFEST = { markdownFences: { recipe: { contrib: "recipe", entry: "recipe/ui/Recipe.tsx" } } };

async function serveManifest(page: Page, rows: object) {
  await page.route("**/contrib/manifest.json", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(rows) }),
  );
}

test.describe("recipe cards", () => {
  test.setTimeout(120_000);

  test("a recipe block renders a card whose stepper rescales amounts", async ({ chat, page }) => {
    await serveManifest(page, MANIFEST);
    let photoRequests = 0;
    await page.route(PHOTO, (route) => {
      photoRequests++;
      return route.fulfill({ status: 404 });
    });
    await chat.open();
    await chat.sendTurn(fenceCmd("recipe", RECIPE), 90_000);

    const card = page.getByTestId("recipe");
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card.getByTestId("recipe-ingredients")).toContainText("240 grams dry lentils");
    await expect(card.getByTestId("recipe-steps")).toContainText("Simmer: Cover 240 grams dry lentils with water.");

    await card.getByRole("button", { name: "More servings" }).click();
    await card.getByRole("button", { name: "More servings" }).click();
    await card.getByRole("button", { name: "More servings" }).click();
    await card.getByRole("button", { name: "More servings" }).click();
    await expect(card.getByTestId("recipe-servings")).toHaveText("8");
    await expect(card.getByTestId("recipe-ingredients")).toContainText("480 grams dry lentils");
    await expect(card.getByTestId("recipe-ingredients")).toContainText("2 teaspoons salt");
    await expect(card.getByTestId("recipe-steps")).toContainText("Season with 2 teaspoons salt.");

    // A remote photo waits for the reader.
    expect(photoRequests).toBe(0);
    await card.getByRole("button", { name: "Load from photos.example.com" }).click();
    await expect(card.locator(`img[src="${PHOTO}"]`)).toHaveCount(1);
  });

  test("a bad recipe shows its error, not a card", async ({ chat, page }) => {
    await serveManifest(page, MANIFEST);
    await chat.open();
    await chat.sendTurn(fenceCmd("recipe", JSON.stringify({ title: "Nothing" })), 90_000);
    await expect(page.getByTestId("recipe-error")).toContainText("a recipe needs ingredients or steps", { timeout: 30_000 });
    await expect(page.getByTestId("recipe")).toHaveCount(0);
  });

  test("without the contrib, the block is code", async ({ chat, page }) => {
    await serveManifest(page, {});
    await chat.open();
    await chat.sendTurn(fenceCmd("recipe", RECIPE), 90_000);
    await expect(chat.assistantMessages().last()).toContainText('"title":"Lentil Bowl"', { timeout: 30_000 });
    await expect(page.getByTestId("recipe")).toHaveCount(0);
  });
});
