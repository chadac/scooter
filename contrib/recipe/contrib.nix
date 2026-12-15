# Recipe cards in chat: a ```recipe fence with a servings stepper. UI-only and opt-in.
{ lib, ... }:
{
  contribs.recipe = {
    src = ./.;
    enable = lib.mkDefault false;
    skills."scooter-recipe.md" = ./skills/scooter-recipe.md;
    ui.markdownFences.recipe.entry = "ui/Recipe.tsx";
  };
}
