/**
 * The ```recipe fence (`ui.markdownFences`): a recipe card with photos, a servings
 * stepper that rescales every amount, ingredients and numbered steps. The body is JSON
 * the agent wrote; see skills/scooter-recipe.md for the format.
 */

import { useState } from "react";
import { ImageOffIcon, MinusIcon, PlusIcon } from "lucide-react";

import { Button, cn, useAgentImage, type MarkdownFenceProps } from "@/src/contrib/sdk";

import { ingredientLine, parseRecipe, stepParts, type Recipe as RecipeData, type RecipeImage } from "./recipe";

function Photo({ image }: { image: RecipeImage }) {
  const img = useAgentImage(image.src);
  const credit = image.credit && (
    <span className="absolute right-2 bottom-1.5 max-w-[90%] truncate text-xs text-white [text-shadow:0_1px_2px_rgb(0_0_0/0.8)]">
      {image.href ? (
        <a href={image.href} target="_blank" rel="noreferrer noopener" className="hover:underline">
          {image.credit}
        </a>
      ) : (
        image.credit
      )}
    </span>
  );
  return (
    <figure data-testid="recipe-photo" className="relative m-0 aspect-[4/3] overflow-hidden rounded-lg bg-muted">
      {img.status === "show" ? (
        <img src={img.src} alt={image.alt} loading="lazy" referrerPolicy="no-referrer" className="size-full object-cover" />
      ) : (
        <div className="flex size-full flex-col items-center justify-center gap-1.5 p-2 text-center text-xs text-muted-foreground">
          <ImageOffIcon className="size-4" />
          <span className="line-clamp-2">{image.alt || "photo"}</span>
          {img.status === "ask" && (
            <button
              type="button"
              className="font-medium text-primary underline underline-offset-2 hover:text-primary/80"
              onClick={img.load}
            >
              Load from {img.host}
            </button>
          )}
        </div>
      )}
      {credit}
    </figure>
  );
}

function Card({ recipe }: { recipe: RecipeData }) {
  const [servings, setServings] = useState(recipe.servings);
  const factor = servings / recipe.servings;
  const scales = recipe.ingredients.some((i) => i.amount != null);
  return (
    <section data-testid="recipe" className="not-prose my-3 rounded-xl border border-border bg-card p-3 text-card-foreground">
      {recipe.images.length > 0 && (
        <div className={cn("mb-4 grid gap-1.5", recipe.images.length === 1 ? "grid-cols-1" : recipe.images.length === 2 ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-3")}>
          {recipe.images.map((image, i) => (
            <Photo key={i} image={image} />
          ))}
        </div>
      )}
      <div className="px-2">
        <h3 className="mt-0 mb-1 text-xl font-semibold">{recipe.title}</h3>
        {recipe.description && <p className="my-0 text-sm text-muted-foreground">{recipe.description}</p>}

        {scales && (
          <div className="mt-3 flex items-center gap-2 text-sm">
            <Button
              variant="outline"
              size="icon"
              className="size-7"
              aria-label="Fewer servings"
              disabled={servings <= 1}
              onClick={() => setServings((s) => Math.max(1, s - 1))}
            >
              <MinusIcon className="size-3.5" />
            </Button>
            <span data-testid="recipe-servings" className="min-w-[2ch] text-center tabular-nums">
              {servings}
            </span>
            <Button
              variant="outline"
              size="icon"
              className="size-7"
              aria-label="More servings"
              disabled={servings >= 99}
              onClick={() => setServings((s) => Math.min(99, s + 1))}
            >
              <PlusIcon className="size-3.5" />
            </Button>
            <span className="text-muted-foreground">{servings === 1 ? "serving" : "servings"}</span>
          </div>
        )}

        {recipe.ingredients.length > 0 && (
          <>
            <h4 className="mt-4 mb-1.5 text-base font-semibold">Ingredients</h4>
            <ul data-testid="recipe-ingredients" className="m-0 list-none space-y-1 p-0 text-sm">
              {recipe.ingredients.map((ing, i) => (
                <li key={i}>{ingredientLine(ing, factor)}</li>
              ))}
            </ul>
          </>
        )}

        {recipe.steps.length > 0 && (
          <>
            <h4 className="mt-4 mb-2 text-base font-semibold">Steps</h4>
            <ol data-testid="recipe-steps" className="m-0 list-none space-y-3 p-0 text-sm">
              {recipe.steps.map((step, i) => (
                <li key={i} className="flex gap-3">
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs tabular-nums text-muted-foreground">
                    {i + 1}
                  </span>
                  <p className="my-0 pt-0.5 leading-relaxed">
                    {step.title && <span className="font-semibold">{step.title}: </span>}
                    {stepParts(step.text, recipe.ingredients, factor).map((p, j) =>
                      "ingredient" in p ? (
                        <span key={j} className="font-medium">
                          {p.ingredient}
                        </span>
                      ) : (
                        p.text
                      ),
                    )}
                  </p>
                </li>
              ))}
            </ol>
          </>
        )}
      </div>
    </section>
  );
}

export default function Recipe({ body }: MarkdownFenceProps) {
  const parsed = parseRecipe(body);
  if (!parsed.ok) {
    return (
      <div
        data-testid="recipe-error"
        className="my-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
      >
        {parsed.error}
      </div>
    );
  }
  return <Card recipe={parsed.recipe} />;
}
