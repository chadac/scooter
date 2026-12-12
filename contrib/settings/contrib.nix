# settings' declaration: the agent opens one of the user's settings tabs as a card
# in a sealed conversation, and hears only what the tab reports when they're done.
{ config, lib, ... }:

let
  # Mirrors SETTINGS_TABS in services/ui/src/view.ts, less the admin-only tab.
  builtins' = [
    { id = "tasks"; label = "Scheduled Tasks"; }
    { id = "skills"; label = "Skills"; }
    { id = "hooks"; label = "Hooks"; }
    { id = "claude"; label = "Bring Your Own Claude"; }
    { id = "appearance"; label = "Appearance"; }
  ];
  contribTabs = lib.concatLists (lib.mapAttrsToList
    (name: c: map (t: { id = if t.id == null then name else t.id; inherit (t) label; }) c.ui.settingsTabs)
    (lib.filterAttrs (_: c: c.enable && c.ui.enable) config.contribs));
in
{
  contribs.settings = {
    src = ./.;

    services.broker = {
      enable = true;
      env.SETTINGS_ENABLED = "true";
      env.SETTINGS_TABS = builtins.toJSON (builtins' ++ contribTabs);
    };

    # Only the owner fills the card in.
    approvals = {
      gatedOption = "done";
      blockedTitle = "Only the conversation's owner can fill this in.";
      blockedHint = "Only the conversation's owner can fill this in.";
    };

    skills."scooter-settings.md" = ./skills/scooter-settings.md;

    ui.interruptRenderers."settings.show" = {
      entry = "ui/SettingsCard.tsx";
      placement = "thread";
      requires = [ "sealed" ];
    };
  };
}
