// The ```recipe fence: parse the agent's JSON, then scale and format amounts.

export interface RecipeImage {
  src: string;
  alt: string;
  /** Who the photo is from, e.g. "cookwithamilia.com". */
  credit?: string;
  /** Where the credit links, http(s) only. */
  href?: string;
}

export interface Ingredient {
  /** Lets a step quote it as {id}. */
  id?: string;
  /** For the recipe's servings; absent for "salt, to taste". */
  amount?: number;
  unit?: string;
  name: string;
  /** The name when the scaled amount is exactly 1, e.g. "avocado" for "avocados". */
  nameOne?: string;
}

export interface Step {
  title?: string;
  text: string;
}

export interface Recipe {
  title: string;
  description?: string;
  servings: number;
  images: RecipeImage[];
  ingredients: Ingredient[];
  steps: Step[];
}

export type RecipeParse = { ok: true; recipe: Recipe } | { ok: false; error: string };

const MAX = { images: 6, ingredients: 100, steps: 60, text: 2000, short: 200, servings: 99 };
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/i;

class Bad extends Error {}

function str(v: unknown, where: string, max: number, required: true): string;
function str(v: unknown, where: string, max: number, required?: false): string | undefined;
function str(v: unknown, where: string, max: number, required = false): string | undefined {
  if (v == null || v === "") {
    if (required) throw new Bad(`${where} is required`);
    return undefined;
  }
  if (typeof v !== "string") throw new Bad(`${where} must be a string`);
  const s = v.trim();
  if (s.length > max) throw new Bad(`${where} is longer than ${max} characters`);
  if (required && !s) throw new Bad(`${where} is required`);
  return s || undefined;
}

function list(v: unknown, where: string, max: number): unknown[] {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new Bad(`${where} must be a list`);
  if (v.length > max) throw new Bad(`${where} has more than ${max} items`);
  return v;
}

function obj(v: unknown, where: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Bad(`${where} must be an object`);
  return v as Record<string, unknown>;
}

function httpUrl(s: string | undefined): string | undefined {
  if (!s) return undefined;
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}

/** Parse and validate a fence body. The agent wrote it, so nothing is trusted. */
export function parseRecipe(body: string): RecipeParse {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (err) {
    return { ok: false, error: `recipe: not valid JSON (${(err as Error).message})` };
  }
  try {
    const r = obj(raw, "recipe");
    const title = str(r.title, "title", MAX.short, true);
    const description = str(r.description, "description", MAX.text);
    const servings = r.servings ?? 1;
    if (typeof servings !== "number" || !Number.isInteger(servings) || servings < 1 || servings > MAX.servings) {
      throw new Bad(`servings must be a whole number from 1 to ${MAX.servings}`);
    }
    const images = list(r.images, "images", MAX.images).map((v, i) => {
      const o = obj(v, `images[${i}]`);
      return {
        src: str(o.src, `images[${i}].src`, MAX.text, true),
        alt: str(o.alt, `images[${i}].alt`, MAX.short) ?? "",
        credit: str(o.credit, `images[${i}].credit`, MAX.short),
        href: httpUrl(str(o.href, `images[${i}].href`, MAX.text)),
      };
    });
    const ids = new Set<string>();
    const ingredients = list(r.ingredients, "ingredients", MAX.ingredients).map((v, i) => {
      const where = `ingredients[${i}]`;
      const o = obj(v, where);
      const id = str(o.id, `${where}.id`, MAX.short);
      if (id !== undefined) {
        if (!ID_RE.test(id)) throw new Bad(`${where}.id must be letters, digits, - or _`);
        if (ids.has(id)) throw new Bad(`ingredient id "${id}" is used twice`);
        ids.add(id);
      }
      const amount = o.amount;
      if (amount != null && (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0)) {
        throw new Bad(`${where}.amount must be a positive number`);
      }
      return {
        id,
        amount: amount ?? undefined,
        unit: str(o.unit, `${where}.unit`, MAX.short),
        name: str(o.name, `${where}.name`, MAX.short, true),
        nameOne: str(o.name_one, `${where}.name_one`, MAX.short),
      } as Ingredient;
    });
    const steps = list(r.steps, "steps", MAX.steps).map((v, i) => {
      if (typeof v === "string") return { text: str(v, `steps[${i}]`, MAX.text, true) };
      const o = obj(v, `steps[${i}]`);
      return { title: str(o.title, `steps[${i}].title`, MAX.short), text: str(o.text, `steps[${i}].text`, MAX.text, true) };
    });
    if (!ingredients.length && !steps.length) throw new Bad("a recipe needs ingredients or steps");
    return {
      ok: true,
      recipe: {
        title,
        description,
        servings,
        images,
        ingredients,
        steps,
      },
    };
  } catch (err) {
    if (err instanceof Bad) return { ok: false, error: `recipe: ${err.message}` };
    throw err;
  }
}

const FRACTIONS: [number, string][] = [
  [1 / 8, "⅛"], [1 / 4, "¼"], [1 / 3, "⅓"], [3 / 8, "⅜"], [1 / 2, "½"],
  [5 / 8, "⅝"], [2 / 3, "⅔"], [3 / 4, "¾"], [7 / 8, "⅞"],
];

/** A scaled amount as a cook reads it: 750, 2½, ⅓, 0.2. */
export function formatAmount(n: number): string {
  if (n >= 20) return String(Math.round(n));
  const whole = Math.floor(n);
  const frac = n - whole;
  if (frac < 0.02) return String(whole);
  if (frac > 0.98) return String(whole + 1);
  for (const [v, glyph] of FRACTIONS) {
    if (Math.abs(frac - v) < 0.02) return whole ? `${whole}${glyph}` : glyph;
  }
  if (n >= 10) return String(Math.round(n));
  return String(Math.round(n * 10) / 10);
}

// Units that read wrong with an "s" added; anything abbreviated never changes.
const PLURALS: Record<string, string> = {
  pinch: "pinches", dash: "dashes", bunch: "bunches", leaf: "leaves", loaf: "loaves", box: "boxes",
};
const PLURALIZE = new Set([
  "cup", "teaspoon", "tablespoon", "clove", "gram", "kilogram", "ounce", "pound", "can", "slice",
  "stick", "sprig", "head", "handful", "jar", "litre", "liter", "milliliter", "millilitre", "piece", "fillet",
]);

function unitFor(unit: string, n: number): string {
  if (n <= 1) return unit;
  const lower = unit.toLowerCase();
  if (PLURALS[lower]) return PLURALS[lower];
  return PLURALIZE.has(lower) ? `${unit}s` : unit;
}

/** One ingredient's line at `factor` times the recipe's servings. */
export function ingredientLine(ing: Ingredient, factor: number): string {
  if (ing.amount == null) return ing.name;
  const n = ing.amount * factor;
  const shown = formatAmount(n);
  const one = shown === "1" || /^[⅛¼⅓⅜½⅝⅔¾⅞]$/.test(shown);
  const name = one && ing.nameOne ? ing.nameOne : ing.name;
  return [shown, ing.unit ? unitFor(ing.unit, one ? 1 : n) : "", name].filter(Boolean).join(" ");
}

export type StepPart = { text: string } | { ingredient: string };

/** A step's text with each {id} swapped for that ingredient's scaled line. */
export function stepParts(text: string, ingredients: Ingredient[], factor: number): StepPart[] {
  const byId = new Map(ingredients.filter((i) => i.id).map((i) => [i.id!, i]));
  const parts: StepPart[] = [];
  let last = 0;
  for (const m of text.matchAll(/\{([a-z0-9][a-z0-9_-]{0,39})\}/gi)) {
    const ing = byId.get(m[1]);
    if (!ing) continue;
    if (m.index > last) parts.push({ text: text.slice(last, m.index) });
    parts.push({ ingredient: ingredientLine(ing, factor) });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}
