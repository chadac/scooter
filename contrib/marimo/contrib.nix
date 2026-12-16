# marimo's declaration: a notebook served as webServices.notebook, with this conversation in its sidebar, and marimo-pair, the
# skill the agent drives the running notebook with (its scripts run in the workspace;
# see contrib/README.md, "Contributing skill directories"). Workspace-only, plus
# skills. `enable` stays opt-in like every other contrib; this repo's own builds turn
# it on in .github/deployment/config.nix.
{
  contribs.marimo = {
    src = ./.;
    workspace.module = ./workspace.nix;
    skills."scooter-marimo.md" = ./skills/scooter-marimo.md;
    # Pinned in modules/skills/skills.lock (`just lock-skills`).
    skillDirs.marimo-pair = {
      source = "github:marimo-team/marimo-pair";
      dir = "skills/marimo-pair";
    };
  };
}
