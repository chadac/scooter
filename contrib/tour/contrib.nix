# tour's declaration: the agent points the user at a part of the app with a coachmark.
{ config, lib, ... }:

let
  enabled = lib.filterAttrs (_: c: c.enable) config.contribs;
  anchors = import ../ui-anchors.nix { inherit lib; } enabled;
in
{
  contribs.tour = {
    src = ./.;

    services.broker = {
      enable = true;
      env.TOUR_ENABLED = "true";
      env.TOUR_ANCHORS = builtins.toJSON (lib.mapAttrs (_: a: { inherit (a) label description; }) anchors);
    };

    # Only the owner sees and answers a highlight.
    approvals = {
      gatedOption = "ack";
      blockedTitle = "Only the conversation's owner sees this.";
      blockedHint = "Only the conversation's owner sees this.";
    };

    skills."scooter-tour.md" = ./skills/scooter-tour.md;

    ui.interruptRenderers."tour.highlight" = {
      entry = "ui/Coachmark.tsx";
      placement = "overlay";
    };
  };
}
