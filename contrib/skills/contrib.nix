# skills' declaration: skill sources from Settings, installed into each workspace.
{
  contribs.skills = {
    src = ./.;
    workspace.module = ./workspace.nix;

    # Its own database (contrib_skills), so its Atlas history in ./sql is its own.
    db = {
      enable = true;
      tables.skill_sources = { };
    };

    services.broker = {
      enable = true;
      pythonDeps = ps: [ ps.aiosqlite ];
      env.SKILLS_ENABLED = "true";
    };

    # Installs the owner's sources, then offers ~/.scooter/skills.
    agent.skillProviders.sandbox = {
      command = "scooter-skills provide";
      timeout = 300;
      wait = 20;
      description = "Skills in ~/.scooter/skills, and the sources from Settings.";
    };

    # Agents propose sources; each is approved in-conversation, at /skills/approvals.
    approvals = { };
    ui.interruptRenderers."skills.source" = {
      entry = "ui/SourceCard.tsx";
      requires = [ "untainted" ];
    };

    skills."scooter-skills.md" = ./skills/scooter-skills.md;

    ui.settingsTabs = [{
      id = "skills-sources";
      label = "Skill sources";
      parent = "skills";
      entry = "ui/SettingsTab.tsx";
      api = true;
    }];
  };
}
