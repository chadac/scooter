---
name: scooter-recipe
description: >-
  Writing a recipe in chat. Scooter's chat draws a ```recipe fenced block of JSON
  as a recipe card: photos, ingredients, numbered steps, and a servings stepper
  that rescales every amount. Read it before you give the user a recipe.
---

# Recipes in chat

When you give the user a recipe, write it as one ` ```recipe ` fenced block of
JSON. The chat draws it as a card: photos, the ingredients, numbered steps, and
a −/+ servings stepper that rescales every amount, including the amounts you
quote inside the steps. Put any extra talk (substitutions, why it works) in
ordinary markdown before or after the block.

````markdown
```recipe
{
  "title": "Salmon, Lentil & Quinoa Power Bowl",
  "description": "A meal-prep bowl built for protein and fiber. Per serving: about 900 kcal, 55 g protein.",
  "servings": 4,
  "images": [
    { "src": "https://example.com/bowl.jpg", "alt": "Salmon bowl with avocado", "credit": "example.com", "href": "https://example.com/salmon-bowl" }
  ],
  "ingredients": [
    { "id": "salmon", "amount": 600, "unit": "grams", "name": "salmon fillets" },
    { "id": "lentils", "amount": 240, "unit": "grams", "name": "dry green or brown lentils" },
    { "id": "avocado", "amount": 2, "name": "avocados", "name_one": "avocado" },
    { "id": "oil", "amount": 2, "unit": "tablespoon", "name": "extra virgin olive oil" },
    { "name": "black pepper, to taste" }
  ],
  "steps": [
    { "title": "Simmer the lentils", "text": "Cover {lentils} with plenty of water, bring to a boil, then simmer until tender, about 22 minutes. Drain." },
    { "title": "Roast the salmon", "text": "Heat the oven to 200 °C (400 °F). Brush {salmon} with half of the oil and roast 12–15 minutes." },
    "Slice {avocado} and build the bowls."
  ]
}
```
````

## Fields

| Field | Required | Notes |
|---|---|---|
| `title` | yes | |
| `description` | no | One or two sentences; a good place for nutrition per serving. |
| `servings` | no | Whole number, 1–99 (default 1). Every `amount` is for this many. |
| `images` | no | Up to 6. `src` (https URL), `alt`, optional `credit` and `href` (the page it came from). |
| `ingredients` | yes* | Up to 100. See below. |
| `steps` | yes* | Up to 60. A string, or `{ "title", "text" }`. |

\* At least one of `ingredients` and `steps`.

Each ingredient:

- `name` (required): what it is, with any prep: `"dry quinoa, rinsed"`.
- `amount`: a positive number for the recipe's `servings`, e.g. `0.5`, never `"1/2"`.
  Leave it out for things that don't scale ("salt, to taste").
- `unit`: singular (`"cup"`, `"tablespoon"`, `"clove"`, `"gram"`) or an
  abbreviation (`"g"`, `"ml"`, `"tbsp"`). Full words get an "s" when the
  amount is above 1.
- `name_one`: the name for exactly one, when `name` is plural (`"avocado"`).
- `id`: letters, digits, `-` or `_`. Write `{id}` in a step's text and the card
  shows that ingredient's full, scaled line there ("240 grams dry green or brown lentils").

## Rules

- **Valid JSON only**: double quotes, no comments, no trailing commas. If it
  does not parse, the user sees an error instead of the card.
- **Quote amounts in steps with `{id}`**, not as typed numbers, so they follow the
  stepper. Times and temperatures stay as text.
- **Photos load only when the user clicks.** Use real image URLs you found (with
  the page as `href` and its site as `credit`); never invent one. Leave
  `images` out if you have none.
- **One recipe per block.** For a menu, write one block per dish.
- **Other places don't render it.** Slack, commit messages and files show the
  raw JSON; write a plain markdown recipe there.
