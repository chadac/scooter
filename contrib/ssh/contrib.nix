# ssh's declaration: a per-user SSH key the broker holds. The workspace's ssh-agent
# forwards to it, so `ssh` and git over ssh:// authenticate as the user in their
# private conversations, and the key never enters a workspace.
{ ... }:

{
  contribs.ssh = {
    src = ./.;
    workspace.module = ./workspace.nix;

    # Its own database (contrib_ssh), so its Atlas history in ./sql is its own.
    db = {
      enable = true;
      tables.ssh_keys = { };
    };

    services.broker = {
      enable = true;
      pythonDeps = ps: [ ps.cryptography ps.aiosqlite ];
      env.SSH_ENABLED = "true";
    };

    skills."scooter-ssh.md" = ./skills/scooter-ssh.md;

    onboarding.steps.ssh-key = {
      title = "Use your SSH key";
      why = "In your private conversations, ssh and git over ssh sign in as you. Add the key's public half wherever you sign in.";
      order = 40;
      settingsTab = "ssh";
      optional = true;
    };

    ui.settingsTabs = [{
      label = "SSH key";
      section = "identity";
      order = 10;
      entry = "ui/SettingsTab.tsx";
      api = true;
    }];
  };
}
