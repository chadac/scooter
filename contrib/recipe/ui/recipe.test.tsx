// The recipe fence: what parses, how amounts scale, and what the card draws.

import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import Recipe from "./Recipe";
import { formatAmount, ingredientLine, parseRecipe, stepParts, type Ingredient } from "./recipe";

const BOWL = {
  title: "Salmon, Lentil & Quinoa Power Bowl",
  description: "A meal-prep bowl.",
  servings: 4,
  images: [{ src: "https://example.com/bowl.jpg", alt: "the bowl", credit: "example.com", href: "javascript:alert(1)" }],
  ingredients: [
    { id: "salmon", amount: 600, unit: "grams", name: "salmon fillets" },
    { id: "lentils", amount: 240, unit: "grams", name: "dry green or brown lentils" },
    { id: "avocado", amount: 2, name: "avocados", name_one: "avocado" },
    { id: "oil", amount: 2, unit: "tablespoon", name: "extra virgin olive oil" },
    { id: "salt", amount: 1, unit: "teaspoon", name: "salt" },
    { name: "black pepper, to taste" },
  ],
  steps: [{ title: "Simmer the lentils", text: "Cover {lentils} with water, then simmer." }, "Season with {salt} and {nope}."],
};

const ok = (v: object) => {
  const p = parseRecipe(JSON.stringify(v));
  if (!p.ok) throw new Error(p.error);
  return p.recipe;
};
const err = (v: unknown) => {
  const p = parseRecipe(typeof v === "string" ? v : JSON.stringify(v));
  return p.ok ? "" : p.error;
};

describe("parseRecipe", () => {
  it("reads a full recipe, with steps as objects or strings", () => {
    const r = ok(BOWL);
    expect(r.servings).toBe(4);
    expect(r.ingredients[2]).toMatchObject({ name: "avocados", nameOne: "avocado" });
    expect(r.steps[1]).toEqual({ text: "Season with {salt} and {nope}." });
  });

  it("drops a credit link that is not http(s)", () => {
    expect(ok(BOWL).images[0].href).toBeUndefined();
  });

  it("refuses bad JSON and bad shapes with a reason", () => {
    expect(err("{nope")).toMatch(/^recipe: not valid JSON/);
    expect(err({ ...BOWL, title: "" })).toBe("recipe: title is required");
    expect(err({ ...BOWL, servings: 0 })).toMatch(/servings must be a whole number/);
    expect(err({ ...BOWL, servings: 2.5 })).toMatch(/servings must be a whole number/);
    expect(err({ ...BOWL, ingredients: [{ name: "x", amount: -1 }] })).toMatch(/amount must be a positive number/);
    expect(err({ ...BOWL, ingredients: [{ id: "a", name: "x" }, { id: "a", name: "y" }] })).toMatch(/used twice/);
    expect(err({ ...BOWL, ingredients: [{ id: "a b", name: "x" }] })).toMatch(/\.id must be/);
    expect(err({ title: "t" })).toMatch(/needs ingredients or steps/);
    expect(err({ ...BOWL, images: Array(7).fill(BOWL.images[0]) })).toMatch(/more than 6/);
    expect(err([])).toBe("recipe: recipe must be an object");
  });
});

describe("scaling", () => {
  it("formats amounts as a cook reads them", () => {
    expect(formatAmount(750)).toBe("750");
    expect(formatAmount(97.5)).toBe("98");
    expect(formatAmount(2.5)).toBe("2½");
    expect(formatAmount(1 / 3)).toBe("⅓");
    expect(formatAmount(0.75)).toBe("¾");
    expect(formatAmount(3)).toBe("3");
    expect(formatAmount(1.99)).toBe("2");
    expect(formatAmount(0.2)).toBe("0.2");
    expect(formatAmount(12.4)).toBe("12");
  });

  it("scales lines, pluralizes known units and picks the singular name", () => {
    const [salmon, , avocado, oil, salt, pepper] = ok(BOWL).ingredients as Ingredient[];
    expect(ingredientLine(salmon, 1.25)).toBe("750 grams salmon fillets");
    expect(ingredientLine(avocado, 0.5)).toBe("1 avocado");
    expect(ingredientLine(avocado, 0.25)).toBe("½ avocado");
    expect(ingredientLine(oil, 0.5)).toBe("1 tablespoon extra virgin olive oil");
    expect(ingredientLine(salt, 2)).toBe("2 teaspoons salt");
    expect(ingredientLine(salt, 1.5)).toBe("1½ teaspoons salt");
    expect(ingredientLine(pepper, 3)).toBe("black pepper, to taste");
  });

  it("swaps {id} in step text for the scaled line, leaving unknown ids", () => {
    const r = ok(BOWL);
    expect(stepParts(r.steps[1].text, r.ingredients, 2)).toEqual([
      { text: "Season with " },
      { ingredient: "2 teaspoons salt" },
      { text: " and {nope}." },
    ]);
  });
});

describe("<Recipe>", () => {
  it("draws the card, and asks before loading a remote photo", () => {
    const html = renderToStaticMarkup(<Recipe body={JSON.stringify(BOWL)} />);
    expect(html).toContain('data-testid="recipe"');
    expect(html).toContain("Salmon, Lentil &amp; Quinoa Power Bowl");
    expect(html).toContain("240 grams dry green or brown lentils");
    expect(html).toContain("Load from example.com");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("javascript:");
  });

  it("shows the parse error instead of the card", () => {
    const html = renderToStaticMarkup(<Recipe body="{}" />);
    expect(html).toContain('data-testid="recipe-error"');
    expect(html).toContain("recipe: title is required");
  });
});
