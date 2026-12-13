# tour's declaration: the agent points the user at a part of the app with a coachmark,
# and runs the onboarding tour built from every enabled contrib's `onboarding.steps`.
{ config, lib, ... }:

let
  top = config;
  enabled = lib.filterAttrs (_: c: c.enable) top.contribs;
  anchors = import ../ui-anchors.nix { inherit lib; } enabled;
  steps = import ../onboarding.nix { inherit lib; } enabled;
in
{
  contribs.tour = { config, ... }: {
    options.intro = lib.mkOption {
      type = lib.types.str;
      default = ''
        Welcome to Scooter. Each conversation is an agent with its own sandbox: a Linux
        machine where it runs commands, edits code and opens pull requests. This tour
        walks you through what it can do and sets up what it needs, one step at a time.
      '';
      description = ''
        What the user's "Getting started" conversation opens with, in plain words.
        Add the deployment's own steps under `contribs.tour.onboarding.steps`.
      '';
    };

    options.teams = lib.mkOption {
      type = lib.types.attrsOf (lib.types.submodule {
        options = {
          name = lib.mkOption { type = lib.types.str; description = "The team's name, as the user picks it."; };
          useCases = lib.mkOption {
            type = lib.types.listOf lib.types.str;
            default = [ ];
            description = "What the team uses Scooter for; the tour builds its examples from these.";
          };
          repos = lib.mkOption {
            type = lib.types.listOf lib.types.str;
            default = [ ];
            example = [ "chadac-me/scooter" ];
            description = "Repos the team works in, as owner/name; the tour starts its examples there.";
          };
        };
      });
      default = { };
      description = ''
        The teams using this deployment. With any set, the tour first asks the user which
        one they're on, and fits its examples to that team's use cases and repos.
      '';
    };

    config = {
      src = ./.;

      # Its own database, contrib_tour, with its own Atlas history.
      db = {
        enable = true;
        tables.tour_progress = { };
        tables.tour_users = { };
      };

      services.broker = {
        enable = true;
        pythonDeps = ps: [ ps.aiosqlite ];
        env.TOUR_ENABLED = "true";
        env.TOUR_ANCHORS = builtins.toJSON (lib.mapAttrs (_: a: { inherit (a) label description; }) anchors);
        env.TOUR_STEPS = builtins.toJSON (map (s: removeAttrs s [ "contrib" "order" ]) steps);
        env.TOUR_INTRO = config.intro;
        env.TOUR_TEAMS = builtins.toJSON (lib.mapAttrsToList (id: t: { inherit id; inherit (t) name useCases repos; }) config.teams);
      };

      # Only the owner sees and answers a highlight.
      approvals = {
        gatedOption = "ack";
        blockedTitle = "Only the conversation's owner sees this.";
        blockedHint = "Only the conversation's owner sees this.";
      };

      # Taking over a conversation for the tour is an admin's call by default.
      permissions = {
        capabilities.start = {
          description = "Make the current conversation the user's Getting started one and run the tour there.";
          tools = [ "tour_start" ];
        };
        # With no admins at all (the local preset), the owner approves instead.
        rules.start = lib.mkDefault (if builtins.elem "admin" top.scooter.unfillableRoles
          then { effect = "ask"; }
          else { effect = "ask"; approvers = [ "role:admin" ]; });
      };

      skills."scooter-tour.md" = ./skills/scooter-tour.md;

      # The tour's turns are short and many, so the manner is restated on each one.
      agent.hooks.guide = {
        event = "UserPromptSubmit";
        when = "getting-started";
        command = builtins.readFile ./hooks/guide.sh;
        description = "In the Getting started conversation, reminds the agent each turn that it is a patient guide.";
      };

      # The core's own steps; other contribs add theirs.
      onboarding.steps = {
        models = {
          title = "Pick a model";
          why = "Each conversation runs on one model; a faster one suits quick jobs, a stronger one hard problems.";
          order = 10;
          anchor = "composer.model-picker";
          optional = true;
        };
        privacy = {
          title = "Private or shared";
          why = "A shared conversation is visible to your team; a private one is yours alone, and only a private one can act as you.";
          order = 20;
          anchor = "header.privacy";
        };
        services = {
          title = "Open the sandbox's tools";
          why = "A terminal, notebooks and VS Code run in the sandbox, and open in your browser.";
          order = 80;
          anchor = "panel.services";
          optional = true;
        };
        scheduled-tasks = {
          title = "Run something on a schedule";
          why = "The agent can do a job every morning, or once at a set time, without you asking each time.";
          order = 90;
          settingsTab = "tasks";
          optional = true;
        };
        appearance = {
          title = "Make it look the way you like";
          why = "Pick a theme and light, dark or follow the system, and Scooter's tools match it.";
          order = 100;
          settingsTab = "appearance";
          optional = true;
        };
      };

      ui.interruptRenderers."tour.highlight" = {
        entry = "ui/Coachmark.tsx";
        placement = "overlay";
      };

      ui.sidebar = {
        label = "Getting started";
        order = 10;
        entry = "ui/SidebarItem.tsx";
        api = true;
      };

      # The intro, readable the moment the Getting started conversation opens.
      ui.threadHeader = {
        label = "Welcome";
        entry = "ui/Welcome.tsx";
        api = true;
      };

      # A link anyone can be sent: it opens their own "Getting started" conversation.
      ui.views.getting-started = {
        label = "Getting started";
        entry = "ui/GettingStarted.tsx";
        api = true;
        switcher = false;
      };
    };
  };
}
