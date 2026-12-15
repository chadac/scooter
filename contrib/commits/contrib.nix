# commits' declaration: the name and email a user's commits carry. The user sets it
# on a settings tab; an agent may propose one, which the user approves in Approvals.
{ ... }:

{
  contribs.commits = {
    src = ./.;
    workspace.module = ./workspace.nix;

    # Its own database, contrib_commits, with its own Atlas history.
    db = {
      enable = true;
      tables.commit_identities = { };
      # Unwritten; kept for decided rows, dropped next release.
      tables.commit_identity_proposals = { };
    };

    services.broker = {
      enable = true;
      pythonDeps = ps: [ ps.aiosqlite ];
      env.COMMITS_ENABLED = "true";
    };

    # Proposals are approved in-conversation, at /commits/approvals.
    approvals = { };
    ui.interruptRenderers."commits.identity".entry = "ui/ProposalCard.tsx";

    skills."commit-identity.md" = ./skills/commit-identity.md;

    onboarding.steps.commit-identity = {
      title = "Choose the name on your commits";
      why = "The name and email the agent's commits carry in your private conversations. Without one they use your linked forge account.";
      order = 30;
      settingsTab = "commits";
      optional = true;
    };

    ui.settingsTabs = [{
      label = "Commit identity";
      section = "identity";
      order = 20;
      entry = "ui/SettingsTab.tsx";
      api = true;
    }];
  };
}
