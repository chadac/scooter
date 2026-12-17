# The option preset every contrib gets. Lib-only, since only one of the three
# evals reading the schema has a `pkgs`; what a contrib builds to is derived from
# this spec by contrib/build.nix.
{ name, config, lib, ... }:

let
  inherit (lib) mkOption mkEnableOption types literalExpression;
  contribLib = import ./lib.nix { inherit lib; };

  # The services a contrib can plug into, as names only; the packages live in
  # contrib/build.nix.
  serviceNames = [ "broker" "webhooks" ];

  # The services this contrib plugs into, in serviceNames order; the first hosts its `db`.
  hostServices = lib.filter (s: config.services.${s}.enable) serviceNames;

  # The UI surface is metadata only: a brand row and tool-card entries.
  sourceModule = {
    options = {
      label = mkOption {
        type = types.str;
        example = "GitLab";
        description = "Human name for this contrib's resources.";
      };
      icon = mkOption {
        type = types.path;
        example = literalExpression "./icon.svg";
        description = ''
          The brand mark, as an SVG file in this contrib's own directory: a viewBox
          and a single <path d=…>, which contrib/ui-manifest.nix reads into the
          runtime manifest. A file rather than an icon-pack name because the
          manifest is fetched at runtime — resolving a name in the browser would
          mean bundling a whole react-icons pack. Simple Icons (CC0) is a good
          source.
        '';
      };
      color = mkOption {
        type = types.str;
        default = "currentColor";
        description = ''
          Brand color for the mark. `currentColor` inherits the theme -- use it for
          a mark whose brand color vanishes in one of the two themes.
        '';
      };
      linkProvider = mkOption {
        type = types.bool;
        default = false;
        description = ''
          Whether this source is a linked-resource provider, hence offered as a
          sidebar filter chip and a "Show:" label mode. False for a contrib that
          only renders tool cards.
        '';
      };
    };
  };

  toolModule = {
    options = {
      argKey = mkOption {
        type = types.str;
        example = "body";
        description = "Which tool argument holds the text the card shows.";
      };
      action = mkOption {
        type = types.str;
        example = "commented on GitLab";
        description = "Short verb for the card header.";
      };
      source = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "atlassian-confluence";
        description = "The source row the card shows; null is `ui.source`, keyed by the contrib name.";
      };
      titles = mkOption {
        type = types.listOf types.str;
        default = [ ];
        example = literalExpression ''[ "Comment on the GitLab MR" ]'';
        description = ''
          The tool's registerTool `title`s, accepted as a fallback: some ACP paths
          surface the title instead of the "<server>: <Name>" form. Matched
          case-insensitively.
        '';
      };
    };
  };

  # One step of the onboarding tour: something to show or set up.
  onboardingStepModule = {
    options = {
      enable = mkOption {
        type = types.bool;
        default = true;
        description = "Offer this step. A deployment sets it false to drop the step.";
      };
      title = mkOption {
        type = types.str;
        example = "Let Scooter use your SSH key";
        description = "The step's checklist line, in a few words.";
      };
      why = mkOption {
        type = types.str;
        example = "So it can push to your repos and reach your servers as you.";
        description = "Why the user would want it, in a sentence the agent can say.";
      };
      order = mkOption {
        type = types.int;
        default = 100;
        description = "Sort key in the tour; ties sort by id.";
      };
      settingsTab = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "ssh";
        description = "The settings tab the agent opens with `settings_show` for this step.";
      };
      anchor = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "settings.ssh";
        description = "The UI anchor the agent highlights for this step.";
      };
      optional = mkOption {
        type = types.bool;
        default = false;
        description = "The tour counts as finished without it.";
      };
    };
  };

  # One contrib settings page. `entry` is a string, not a path, so reading the
  # registry never copies a .tsx into the store.
  settingsTabModule = {
    options = {
      id = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "${name}-accounts";
        description = ''
          The URL segment, `/settings/<id>`. Defaults to the contrib name, which is
          the right id for a contrib's only tab. A second tab must set one, and every
          id must be the contrib name or start with `${name}-`, so two contribs can
          never claim the same URL. Checked by contrib/settings-tabs.nix.
        '';
      };
      label = mkOption {
        type = types.str;
        example = "Personalization";
        description = "The tab's name in the settings sidebar.";
      };
      section = mkOption {
        # SETTINGS_SECTIONS in services/ui/src/view.ts, minus admin.
        type = types.nullOr (types.enum [ "appearance" "sandbox" "identity" "integrations" ]);
        default = null;
        example = "identity";
        description = ''
          The sidebar heading the tab sits under: `appearance` (Appearance), `sandbox`
          (Workspace Customization), `identity` (Identity) or `integrations` (Integrations).
          Set exactly one of `section` and `parent`.
        '';
      };
      parent = mkOption {
        # SETTINGS_TABS in services/ui/src/view.ts, minus admin.
        type = types.nullOr (types.enum [ "appearance" "skills" "hooks" "tasks" "keep-awake" "claude" ]);
        default = null;
        example = "skills";
        description = ''
          A built-in tab to draw this one inside, as a section below the built-in's own
          content, instead of giving it a sidebar row. Its URL then opens the parent tab.
          Use it when the tab configures the same thing as a built-in one. Set exactly
          one of `section` and `parent`.
        '';
      };
      order = mkOption {
        type = types.int;
        default = 100;
        description = ''
          Sort key within its section, or among the sections in its `parent`. Built-in
          tabs take 10, 30 and 50; ties sort by id.
        '';
      };
      entry = mkOption {
        type = types.str;
        example = "ui/SettingsTab.tsx";
        description = ''
          The section's module, relative to this contrib's directory and inside its `ui/`.
          Its default export is a React component with no props. It may import only
          @/components/*, @/lib/*, @/src/contrib/sdk and services/ui/package.json deps (an
          ESLint rule enforces this). A string so the UI build resolves it; a path
          would pull the .tsx into every eval that reads the registry.
        '';
      };
      api = mkOption {
        type = types.bool;
        default = false;
        description = ''
          Open `/contrib-api//<rest>` for this tab: the agent-host relays it to
          this contrib's broker routes at `//user/<rest>`, naming the signed-in
          user. A broker route reads that user with `scooter_broker_lib.user.user_identity`
          and must scope every query to it. Needs `services.broker.enable`. The tab calls
          it with `contribFetch` from `@/src/contrib/sdk`.
        '';
      };
    };
  };

  # A collapsible section in the right-hand panel's Session tab.
  panelModule = {
    options = {
      label = mkOption {
        type = types.str;
        example = "Shares";
        description = "The section's label.";
      };
      order = mkOption {
        type = types.int;
        default = 100;
        description = "Sort key after the built-in sections (Services, Subagents); ties sort by contrib name.";
      };
      entry = mkOption {
        type = types.str;
        example = "ui/Panel.tsx";
        description = ''
          The section's module, relative to this contrib's directory and inside its `ui/`.
          Its default export is a React component taking `PanelProps` from
          @/src/contrib/sdk. It stays mounted while the section is collapsed, so its badge
          count stays current. Same import rules as a settings tab's `entry`.
        '';
      };
      api = mkOption {
        type = types.bool;
        default = false;
        description = ''
          Open `/conversations/<id>/contrib-api/<name>/<rest>` for this panel: the
          agent-host checks the user may see the conversation, then relays to this
          contrib's broker routes at `/<name>/conversation/<shortId>/<rest>`, naming the
          user. A broker route guards itself with `scooter_broker_lib.user.user_identity`.
          Needs `services.broker.enable`. The panel calls it with `conversationFetch`.
        '';
      };
    };
  };

  # An alternate view of the app at /<id>, beside the chat view.
  viewModule = {
    options = {
      label = mkOption {
        type = types.str;
        example = "Roadmap";
        description = "The view's name in the sidebar's nav.";
      };
      order = mkOption {
        type = types.int;
        default = 100;
        description = "Sort key among contrib views in the sidebar's nav; ties sort by id.";
      };
      entry = mkOption {
        type = types.str;
        example = "ui/Roadmap.tsx";
        description = ''
          The view's module, relative to this contrib's directory and inside its `ui/`.
          Its default export is a React component with no props; it reads what it needs
          from @/src/contrib/sdk. Same import rules as a settings tab's `entry`.
        '';
      };
      api = mkOption {
        type = types.bool;
        default = false;
        description = ''
          Open the /contrib-api relays to this contrib's broker routes, for itself and per
          conversation, as a settings tab's or panel's `api` does. Needs
          `services.broker.enable`.
        '';
      };
      switcher = mkOption {
        type = types.bool;
        default = true;
        description = "List the view in the sidebar's nav. False leaves it reachable only by its URL.";
      };
      badge = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "ui/useRoadmapCount.tsx";
        description = ''
          A count drawn as a red pill on the view's nav link, such as requests waiting on
          the user. The module, relative to this contrib's directory and inside its `ui/`,
          default-exports a React hook taking no arguments and returning a number; zero or
          less draws nothing. Same import rules as `entry`.
        '';
      };
    };
  };

  # An item this contrib adds to the sidebar, above the conversation list.
  sidebarModule = {
    options = {
      label = mkOption {
        type = types.str;
        example = "Getting started";
        description = "What the item is, in a few words; its anchor's label.";
      };
      order = mkOption {
        type = types.int;
        default = 100;
        description = "Sort key among contribs' sidebar items; ties sort by contrib name.";
      };
      entry = mkOption {
        type = types.str;
        example = "ui/SidebarItem.tsx";
        description = ''
          The item's module, relative to this contrib's directory and inside its `ui/`.
          Its default export is a React component with no props; it renders nothing
          when it has nothing to show. Same import rules as a settings tab's `entry`.
        '';
      };
      api = mkOption {
        type = types.bool;
        default = false;
        description = ''
          Open the /contrib-api relay to this contrib's broker routes, as a settings
          tab's `api` does. Needs `services.broker.enable`.
        '';
      };
    };
  };

  # Renders one fenced code block language in assistant messages.
  markdownFenceModule = {
    options.entry = mkOption {
      type = types.str;
      example = "ui/Embed.tsx";
      description = ''
        The renderer's module, relative to this contrib's directory and inside its `ui/`.
        Its default export is a React component taking `MarkdownFenceProps` from
        @/src/contrib/sdk. Same import rules as a settings tab's `entry`.
      '';
    };
  };

  # How this contrib draws its own linked resources (a PR row in the Linked panel).
  linkViewModule = {
    options.entry = mkOption {
      type = types.str;
      example = "ui/LinkView.tsx";
      description = ''
        The view's module, relative to this contrib's directory and inside its `ui/`. Its
        default export is a React component taking `LinkViewProps` from @/src/contrib/sdk,
        drawing the text of one link whose `source` is this contrib. Same import rules as a
        settings tab's `entry`.
      '';
    };
  };

  markdownSyntaxModule = {
    options.entry = mkOption {
      type = types.str;
      example = "ui/MathSyntax.tsx";
      description = ''
        The syntax module, relative to this contrib's directory and inside its `ui/`. Its
        default export is a `MarkdownSyntax` from @/src/contrib/sdk: remark plugins, and
        components for the `<contrib>-*` elements they emit. Loaded before first paint,
        so keep it small and lazy-load anything heavy from its components.
      '';
    };
  };

  # The card that draws one kind of request in the Approvals tab.
  interruptRendererModule = {
    options.entry = mkOption {
      type = types.str;
      example = "ui/QuestionCard.tsx";
      description = ''
        The renderer's module, relative to this contrib's directory and inside its `ui/`.
        Its default export is a React component taking `InterruptRendererProps` from
        @/src/contrib/sdk. Same import rules as a settings tab's `entry`.
      '';
    };
    options.placement = mkOption {
      type = types.enum [ "approvals" "thread" "overlay" ];
      default = "approvals";
      description = ''
        Where the card is drawn: in the Approvals tab, at the end of the chat thread,
        or over the whole app (for a coachmark, say), only for the conversation's
        owner while it is open. Thread and overlay cards don't count toward the
        Approvals badge.
      '';
    };
    options.requires = mkOption {
      type = types.listOf (types.enum (import ./permissions.nix { inherit lib; }).conditionNames);
      default = [ ];
      example = [ "sealed" ];
      description = ''
        What the conversation must be for a card of this kind to be raised, with the
        same meanings as a permission rule's `requires`. The broker checks it when
        the request is made and when the card is shown again after a restart; a card
        already open stays open. Only for kinds raised through the broker's approvals,
        so a kind an `agent.blockingTools` entry sends can't set it.
      '';
    };
  };

  # One named element the agent can point the user at.
  anchorModule = {
    options = {
      label = mkOption {
        type = types.str;
        example = "Board columns";
        description = "What the element is, in a few words.";
      };
      description = mkOption {
        type = types.str;
        default = "";
        description = "What it does, in a sentence the agent can read to the user.";
      };
      reveal = mkOption {
        default = { };
        description = "What to open before the element is on screen.";
        type = types.submodule {
          options = {
            route = mkOption {
              type = types.nullOr types.str;
              default = null;
              example = "settings/ssh";
              description = ''
                Where to go first: `chat`, `settings`, `settings/<tab>` or `view/<id>`.
                Null stays where the user is.
              '';
            };
            drawer = mkOption {
              type = types.nullOr (types.enum [ "sessions" "panel" ]);
              default = null;
              description = "The drawer to open on a narrow screen: the conversation list or the right panel.";
            };
            panelTab = mkOption {
              type = types.nullOr (types.enum [ "session" "approvals" ]);
              default = null;
              description = "The right panel's tab to select.";
            };
          };
        };
      };
    };
  };

  # One agent tool that blocks until the user answers a request of `kind`.
  blockingToolModule = {
    options = {
      kind = mkOption {
        type = types.str;
        example = "${name}.questions";
        description = ''
          The request kind the tool's input is sent as, which this contrib's
          `ui.interruptRenderers` should draw. Must start with `${name}.`.
        '';
      };
      title = mkOption {
        type = types.str;
        default = "The agent needs your input";
        description = "The request's heading, used when the renderer draws none and in the fallback card.";
      };
      dismissed = mkOption {
        type = types.str;
        default = "The user dismissed this request without answering. Do not ask again: proceed with your best judgement and say what you assumed.";
        description = "What the model is told when the user dismisses the request.";
      };
    };
  };

  uiModule = { config, ... }: {
    options = {
      enable = mkOption {
        type = types.bool;
        description = ''
          Contribute UI metadata. Defaults to true once any row below is set, so a declared row cannot
          silently render nothing; set it false to build the contrib with its UI half dropped.
        '';
      };

      source = mkOption {
        type = types.nullOr (types.submodule sourceModule);
        default = null;
        description = ''
          This contrib's row in the UI's source table -- the label, brand icon and
          color shown for its linked resources and tool cards. Keyed by the
          contrib name.
        '';
      };

      sources = mkOption {
        type = types.attrsOf (types.submodule sourceModule);
        default = { };
        example = literalExpression ''
          { atlassian-confluence = { label = "Confluence"; icon = ./confluence.svg; color = "#1868DB"; linkProvider = true; }; }
        '';
        description = ''
          More source rows, for a contrib whose links come from several products, keyed
          by the links' `source`. Each id must be `<contrib name>-<product>`. Leave
          `source` null when these replace it.
        '';
      };

      tools = mkOption {
        type = types.attrsOf (types.submodule toolModule);
        default = { };
        example = literalExpression ''
          { gitlab_comment = { argKey = "body"; action = "commented on GitLab"; }; }
        '';
        description = ''
          How this contrib's agent tools render as message cards, keyed by tool
          NAME (the identity the UI normalizes an incoming call down to).
        '';
      };

      settingsTabs = mkOption {
        type = types.listOf (types.submodule settingsTabModule);
        default = [ ];
        example = literalExpression ''
          [{ label = "Personalization"; section = "identity"; entry = "ui/SettingsTab.tsx"; }]
        '';
        description = ''
          Pages this contrib adds under /settings. Compiled into the main UI bundle
          as lazy chunks; the runtime manifest decides which appear, so a disabled
          contrib's tab is in the bundle but never fetched (see contrib/README.md).
          A list, not keyed by name: `contribs.<name>` already names the contrib,
          and a tab's id defaults to it.
        '';
      };

      interruptRenderers = mkOption {
        type = types.attrsOf (types.submodule interruptRendererModule);
        default = { };
        example = literalExpression ''
          { "${name}.questions" = { entry = "ui/QuestionCard.tsx"; }; }
        '';
        description = ''
          Cards this contrib draws, keyed by request kind. A
          pending request whose `kind` is listed here renders with this module
          instead of the plain option buttons, which stay underneath if it fails to
          load. Every kind must start with `${name}.`. Checked by
          contrib/interrupt-renderers.nix.
        '';
      };

      anchors = mkOption {
        type = types.attrsOf (types.submodule anchorModule);
        default = { };
        example = literalExpression ''
          { "${name}.columns" = { label = "Board columns"; description = "One per stage."; reveal.route = "view/${name}"; }; }
        '';
        description = ''
          Elements of this contrib's UI the agent may point at, keyed by id. Each
          element carries `data-tour="<id>"`. Every id must start with `${name}.`.
          Settings tabs, the panel section and views get anchors without one. Checked
          by contrib/ui-anchors.nix.
        '';
      };

      panel = mkOption {
        type = types.nullOr (types.submodule panelModule);
        default = null;
        example = literalExpression ''
          { label = "Shares"; entry = "ui/Panel.tsx"; api = true; }
        '';
        description = "This contrib's section in the right-hand panel's Session tab. Checked by contrib/conversation-ui.nix.";
      };

      sidebar = mkOption {
        type = types.nullOr (types.submodule sidebarModule);
        default = null;
        example = literalExpression ''
          { label = "Getting started"; entry = "ui/SidebarItem.tsx"; api = true; }
        '';
        description = "This contrib's item in the sidebar, under New conversation. Checked by contrib/conversation-ui.nix.";
      };

      threadHeader = mkOption {
        type = types.nullOr (types.submodule sidebarModule);
        default = null;
        example = literalExpression ''
          { label = "Welcome"; entry = "ui/Welcome.tsx"; api = true; }
        '';
        description = ''
          Drawn at the top of every conversation's thread, above its messages, as soon as it
          opens. Its component takes no props, reads the conversation with
          `useOpenConversation`, and renders nothing where it has nothing to say. Checked by contrib/conversation-ui.nix.
        '';
      };

      linkView = mkOption {
        type = types.nullOr (types.submodule linkViewModule);
        default = null;
        example = literalExpression ''
          { entry = "ui/LinkView.tsx"; }
        '';
        description = ''
          Draws the text of this contrib's linked resources (its number, its title, any
          styling), in the Linked panel and in sidebar rows set to show this provider. The
          app keeps the icon and the link; without a view, a link shows its title. Checked
          by contrib/conversation-ui.nix.
        '';
      };

      markdownSyntax = mkOption {
        type = types.nullOr (types.submodule markdownSyntaxModule);
        default = null;
        example = literalExpression ''
          { entry = "ui/MathSyntax.tsx"; }
        '';
        description = ''
          Markdown syntax this contrib adds to messages, such as inline math: remark
          plugins run after GFM, plus components for the elements they emit. Checked by
          contrib/conversation-ui.nix.
        '';
      };

      views = mkOption {
        type = types.attrsOf (types.submodule viewModule);
        default = { };
        example = literalExpression ''
          { roadmap = { label = "Roadmap"; entry = "ui/Roadmap.tsx"; api = true; }; }
        '';
        description = ''
          Alternate views this contrib adds beside the chat view, keyed by id: the view owns
          everything below the header at `/<id>/*`, and reads the path below it with
          `useViewRoute()`. An id may not shadow a route the app or its proxy already
          serves. Checked by contrib/conversation-ui.nix.
        '';
      };

      markdownFences = mkOption {
        type = types.attrsOf (types.submodule markdownFenceModule);
        default = { };
        example = literalExpression ''
          { "scooter-embed" = { entry = "ui/Embed.tsx"; }; }
        '';
        description = ''
          Fenced code blocks this contrib renders in assistant messages, keyed by the
          fence's language. A block whose language no enabled contrib claims renders as
          code. Two contribs may not claim one language. Checked by
          contrib/conversation-ui.nix.
        '';
      };
    };

    config.enable = lib.mkDefault
      (config.source != null || config.sources != { } || config.tools != { } || config.settingsTabs != [ ] || config.interruptRenderers != { } || config.anchors != { }
        || config.panel != null || config.sidebar != null || config.linkView != null || config.markdownFences != { } || config.markdownSyntax != null || config.views != { });
  };

  # One recurring task this contrib ships, built by mkScooterTask (contrib/tasks.nix)
  # and mapped into the platform's `scooter.systemTasks."<contrib>-<id>"`.
  systemTaskModule = { ... }: {
    options = {
      enable = mkOption {
        type = types.bool;
        default = true;
        description = "Ship this task. An operator can also turn it off at `scooter.systemTasks.\"${name}-<id>\".enable`.";
      };
      entry = mkOption {
        type = types.str;
        example = "scooter_contrib_${name}.tasks.refresh:main";
        description = ''
          `<module>:<command>`, a click command decorated with `scooter_task.task`
          (lib/py/scooter-task), importable from this contrib's source directory.
        '';
      };
      pythonDeps = mkOption {
        type = types.functionTo (types.listOf types.package);
        default = _: [ ];
        example = literalExpression "ps: [ ps.pyyaml ]";
        description = "Python packages the task needs beyond scooter-lib, scooter-task and click.";
      };
      args = mkOption {
        type = types.listOf types.str;
        default = [ ];
        example = literalExpression ''[ "--prompt-file" "''${./prompts/refresh.md}" ]'';
        description = "The task's arguments. A store path here ships in the scheduler image with the task.";
      };
      every = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "1h";
        description = "Run every this long (`<n>s|m|h|d`). Exactly one of `every` and `cron`.";
      };
      cron = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "0 9 * * 1";
        description = "Run on this cron schedule, in `timezone`. Exactly one of `every` and `cron`.";
      };
      timezone = mkOption {
        type = types.str;
        default = "UTC";
        description = "The timezone `cron` is read in.";
      };
      timeout = mkOption {
        type = types.str;
        default = "10m";
        description = "SIGTERM after this long (`<n>s|m|h|d`), then SIGKILL 30s later.";
      };
      model = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = "The model the task's conversations default to; null is the deployment's fast model.";
      };
    };
  };

  serviceModule = svc: { ... }: {
    options = {
      enable = mkEnableOption "the ${svc} half of this contrib";

      pythonDeps = mkOption {
        type = types.functionTo (types.listOf types.package);
        default = _: [ ];
        example = literalExpression "ps: [ ps.httpx ps.scooterContrib.jira ]";
        description = ''
          Extra deps for the ${svc} variant. Per service: a dep listed for both
          halves lands in both closures.

          Receives nixpkgs' python packages plus `scooterContrib.<name>` — the other
          contribs targeting THIS service, nested so a contrib cannot shadow nixpkgs
          (python3Packages.jira is the Jira client). Applied by contrib/build.nix,
          which is the only place a package is resolved.
        '';
      };

      env = mkOption {
        type = types.attrsOf (types.either types.str
          (types.submodule {
            options = {
              name = mkOption { type = types.str; description = "Secret name."; };
              key = mkOption { type = types.str; description = "Key within the Secret."; };
            };
          }));
        default = { };
        example = literalExpression ''
          { EXAMPLE_URL = config.url; EXAMPLE_TOKEN = config.tokenSecret; }
        '';
        description = ''
          Env the ${svc} container gets while this contrib is enabled and ${svc} is
          deployed. A string is the value; a `{ name; key; }` (what
          contrib/lib.nix's `mkSecretOption` holds) is a secretKeyRef. Rendered by
          modules/contrib-env.nix. Use `lib.mkIf` to leave a variable unset.
        '';
      };
    } // lib.optionalAttrs (svc == "broker") {
      publicPaths = mkOption {
        type = types.listOf (types.strMatching "/[A-Za-z0-9._~-]+/");
        default = [ ];
        example = [ "/s/" ];
        description = ''
          Path prefixes on the public origin that go straight to this contrib's broker
          routes, unauthenticated, e.g. `/s/` for published shares. The UI's nginx
          proxies each one to the broker, and with `scooter.ui.enable = false` the
          Ingress routes it there instead. Each prefix needs its own routes on the
          broker (`Provider(mount_at_root=True)`), and two contribs may not claim the same one.
        '';
      };
      notifyAwaitingInput = mkOption {
        type = types.bool;
        default = false;
        description = ''
          Tell this contrib's broker half whenever a conversation starts waiting on the
          user: a question the agent asked, or an approval. The agent-host POSTs each
          pending interrupt, with the conversation's links and URL, to
          `/<contrib>/awaiting-input`, so the contrib can surface it where the user is,
          e.g. the Slack thread the conversation came from. Delivery is best-effort.
        '';
      };
    };
  };
in
{
  options = {
    enable = mkOption {
      type = types.bool;
      default = false;
      description = ''
        Build this contrib and inject it into the images it targets. `false` means
        absent: no derivation, nothing in any image, and no skills. Its deployment
        options are still DECLARED — the platform imports every contrib (#719) — but
        setting one fails the render rather than being silently ignored, because
        `shipGate` in modules/platform.nix throws on a contrib configured but not
        shipped (#599). Setting this false alone is always legal — that is how a
        deployment trims the contrib set.

        OPT IN, not out. Defaulting true meant a deployment had to enumerate every
        integration it did NOT want, and five of them declare a credential with no
        default — so forgetting one failed the render instead of shipping nothing.
        mkDefault, so a deployment may still set it either way without mkForce.
      '';
    };

    src = mkOption {
      type = types.path;
      description = "The contrib's source directory.";
    };

    dependsOn = mkOption {
      type = types.listOf types.str;
      default = [ ];
      example = [ "jira" ];
      description = ''
        The other contribs this one uses: imports, `ps.scooterContrib.<name>`, or
        options it sets under `contribs.<name>`. Each of those fails the eval or
        build unless named here, and CI tests this contrib when one of them changes
        (scripts/ci-scope.mjs). Write it as a literal list, which CI reads without Nix.
      '';
    };

    version = mkOption {
      type = types.str;
      default = "0.0.0";
      description = "Version stamped on the built distribution.";
    };

    distName = mkOption {
      type = types.str;
      default = "scooter-contrib-${name}";
      readOnly = true;
      description = "Distribution name. Fixed by convention; the metadata check depends on it.";
    };

    pyModule = mkOption {
      type = types.str;
      # A Python identifier: ask-user's is scooter_contrib_ask_user.
      default = "scooter_contrib_${lib.replaceStrings [ "-" ] [ "_" ] name}";
      readOnly = true;
      description = "Import name. Fixed by convention; entry points resolve through it.";
    };

    ui = mkOption {
      default = { };
      type = types.submodule uiModule;
      description = ''
        What this contrib contributes to the frontend. Rendered into the runtime
        manifest the UI fetches (contrib/ui-manifest.nix), so changing a
        deployment's contrib set needs no UI rebuild.
      '';
    };

    agent = mkOption {
      default = { };
      description = "What this contrib changes about how the agent runs.";
      type = types.submodule {
        options.blockingTools = mkOption {
          type = types.attrsOf (types.submodule blockingToolModule);
          default = { };
          example = literalExpression ''
            { AskUserQuestion = { kind = "${name}.questions"; title = "The agent has a question"; }; }
          '';
          description = ''
            Agent tools that block until the user answers, keyed by the tool's name.
            The Claude provider sends the call's input as a request of `kind`, waits,
            and merges the user's result object into the tool's input. Rendered into
            the agent-host's `BLOCKING_TOOLS_JSON` by modules/platform.nix.
          '';
        };
        options.sensitiveTools = mkOption {
          type = types.listOf types.str;
          default = [ ];
          example = [ "k8s_secret_reveal" ];
          description = ''
            Agent tools whose results may disclose secrets. When such a tool returns a
            `{"scooter_sensitive": {"reference", "summary", "value"}}` envelope, the agent
            sees it all, but the conversation's history keeps only `reference` and
            `summary`, and later echoes of the values are scrubbed. Rendered into the
            agent-host's `SENSITIVE_TOOLS_JSON` by modules/platform.nix.
          '';
        };
        options.topics = mkOption {
          type = types.attrsOf (types.submodule {
            options = {
              description = mkOption { type = types.str; description = "One line on when the event fires, shown in list_subscriptions."; };
              resources = mkOption { type = types.listOf types.str; description = "Resource kinds it accepts, as prefixes such as `github:repo:`."; };
              scopes = mkOption { type = types.listOf types.str; default = [ ]; description = "Which of `resources` are scopes (a repo, a project) rather than one item."; };
              filters = mkOption { type = types.listOf types.str; default = [ ]; description = "Event data fields a subscription may filter on."; };
            };
          });
          default = { };
          example = literalExpression ''
            { "${name}.push" = { description = "A branch is pushed."; resources = [ "${name}:repo:" ]; scopes = [ "${name}:repo:" ]; filters = [ "ref" ]; }; }
          '';
          description = ''
            The notification-bus topics this contrib publishes, keyed by topic, which must
            start with `${name}.`. Rendered into the agent-host's `TOPICS_JSON`, so
            agents can only subscribe to topics an enabled contrib publishes.
          '';
        };
        options.hooks = mkOption {
          type = types.attrsOf (types.submodule (import ./hook-module.nix { inherit lib; }));
          default = { };
          description = ''
            Conversation hooks this contrib adds, keyed by id; the agent-host sees them as
            `${name}.<id>`. Same schema as `scooter.agent.hooks`.
          '';
        };
        options.skillProviders = mkOption {
          type = types.attrsOf (types.submodule (import ./skill-provider-module.nix { inherit lib; }));
          default = { };
          description = ''
            Skill providers this contrib adds, keyed by id; the agent-host sees them as
            `${name}.<id>`. Same schema as `scooter.agent.skillProviders`.
          '';
        };
      };
    };

    workspace = mkOption {
      default = { };
      description = "What this contrib adds to the agent's workspace image.";
      type = types.submodule {
        options.module = mkOption {
          type = types.nullOr types.path;
          default = null;
          example = literalExpression "./workspace.nix";
          description = ''
            A NixOS module layered into the workspace image — packages, systemd units,
            activation, anything NixOS offers. `null` means this contrib adds nothing
            to the workspace.

            Must sit directly in `src`. The in-pod re-converge rebuilds the system
            from a vendored copy of the repo, so the module and everything it refers
            to must be in that copy, or a `scooter-rebuild switch` would drop them. A
            contrib in this repo may refer to the rest of it (`../../pkgs/…`); one
            declared outside it has only its `src`, vendored to `contrib-ext/<name>/`.
          '';
        };

        options.stubs = {
          flakeLock = mkOption {
            type = types.nullOr types.path;
            default = null;
            example = literalExpression "../flake.lock";
            description = ''
              The flake.lock this contrib's stub set is synced to. A contrib with a
              `stubs.nix` and `stubs.lock` in `src` ships those tools as nix-stubs shims
              whenever it is enabled; regenerate the lock with
              `nix run github:chadac/nix-stubs#gen`. `null` means scooter's own
              flake.lock, which is right for a contrib in this repo. A contrib declared
              outside it names its own flake's, whose nixpkgs must follow scooter's.
            '';
          };

          args = mkOption {
            type = types.attrsOf types.path;
            default = { };
            example = literalExpression "{ acmeToolsSrc = inputs.acme-tools.outPath; }";
            description = ''
              Extra arguments for this contrib's `stubs.nix` beyond `pkgs`, such as a
              flake input's source. Each is a directory vendored into the in-pod
              re-converge. The names are shared with every other stub set, and a
              `stubs.nix` receives only the ones it declares.
            '';
          };
        };
      };
    };

    links.typeAliases = mkOption {
      type = types.attrsOf types.str;
      default = { };
      example = { pr = "pull_request"; pull_request = "pull_request"; };
      description = ''
        Every `resourceType` spelling this contrib's links use, mapped to the one
        stored in `resource_links`. The agent-host canonicalises links posted to it
        (the broker's auto-links, `agent-broker link add`) with this table, so a link
        and the same resource from the webhooks handler land on one row. Rendered
        into the agent-host's `LINK_TYPE_ALIASES_JSON` by modules/platform.nix; a
        source with no table is stored as written.
      '';
    };

    db = mkOption {
      default = { };
      description = ''
        This contrib's OWN Postgres database, holding the tables it wholly owns, with
        its own Atlas migration history under `<src>/sql` (`schema.sql` +
        `migrations/`). The platform derives the rest from this: the
        `scooter.db.<db.name>` spec entry, the database itself (owned by the host
        service's existing role, so no new user or Secret), the migrator env, and
        `CONTRIB_<NAME>_DB_NAME` on the host pod. A contrib reaches it through
        `BrokerContext.contrib_store_config("<name>")`.

        Tables a contrib only reads or writes but does not own stay in core.
      '';
      type = types.submodule {
        options = {
          enable = mkEnableOption "a database owned by this contrib";
          name = mkOption {
            type = types.str;
            default = "contrib_${builtins.replaceStrings [ "-" ] [ "_" ] name}";
            defaultText = literalExpression ''"contrib_''${name}"'';
            description = "Database name (also the Atlas env name).";
          };
          owner = mkOption {
            type = types.nullOr types.str;
            default = null;
            example = "agent-host";
            description = ''
              The service whose existing role owns this database and runs its
              migrations: any `scooter.postgres.consumers` key, e.g. `agent-host`.
              `null` means the first of `broker`, `webhooks` this contrib plugs into.
            '';
          };
          provides = mkOption {
            type = types.listOf (types.enum [ "awaiting-input" ]);
            default = [ ];
            description = ''
              Core features this database backs. Each puts `<FEATURE>_DB_NAME` (e.g.
              `AWAITING_INPUT_DB_NAME`) on every pod with access, so core finds the
              database without naming the contrib. At most one contrib may provide each.
              `awaiting-input`: table `conversation_awaiting_input (conversation_id, since)`,
              NOTIFY `conversation_awaiting_input_changed` with `{"conversationId"}`.
            '';
          };
          tables = mkOption {
            default = { };
            description = ''
              The tables in this database, keyed by name. Must match the
              `CREATE TABLE`s in `<src>/sql/schema.sql` (ownership.spec.ts checks).
            '';
            type = types.attrsOf (types.submodule {
              options = {
                writers = mkOption {
                  type = types.listOf types.str;
                  default = hostServices;
                  defaultText = literalExpression "the services this contrib plugs into";
                  description = "Services that write this table (see `scooter.db`).";
                };
                readers = mkOption {
                  type = types.listOf types.str;
                  default = [ ];
                  description = ''
                    Services granted SELECT only (see `scooter.db`). A service other
                    than the owner gets table-scoped grants on its own role.
                  '';
                };
                note = mkOption {
                  type = types.nullOr types.lines;
                  default = null;
                  description = "Rendered as a comment above the table in owners.toml.";
                };
                copyFrom = mkOption {
                  type = types.nullOr types.str;
                  default = null;
                  example = "broker";
                  description = ''
                    A one-time move: the database that held this table before the
                    contrib had its own. After migrating, the migrator copies the old
                    rows in when this table is EMPTY and the source table EXISTS, and
                    skips otherwise, so re-runs and fresh installs are no-ops. Both
                    databases must share an owner role. Remove it in the same change
                    that drops the source table.
                  '';
                };
              };
            });
          };
        };
      };
    };

    approvals = mkOption {
      default = null;
      description = ''
        This contrib raises HUMAN APPROVALS: the agent asks for something, a person
        answers Approve/Deny in the conversation, and the answer is relayed back to
        the contrib's broker half. `null` (the default) means it raises none.

        The platform deliberately learns only how to REACH this contrib's verbs —
        never what it is approving. The prose a human reads is rendered by the
        contrib and arrives already-formed, so adding an integration with a
        different notion of "risk" needs no platform change.

        This is the PRESENTATION half, and it is build-time metadata: it rides the
        contrib manifest into the UI image. Where the contrib's verbs actually live
        on the broker is DEPLOYMENT config, `scooter.approvals.<name>`. Setting this
        option derives that row, at `/<name>/approvals` where
        `scooter_broker_lib.approvals` mounts, for a deployment that enables both
        the contrib and the broker; the contrib's deployment module can override it.
      '';
      type = types.nullOr (types.submodule {
        options = {
          gatedOption = mkOption {
            type = types.str;
            default = "approve";
            description = ''
              Which option id the per-viewer authorization check gates. Only this one
              is greyed for a viewer the broker says may not act; the others (Deny,
              typically) stay live, because refusing is not a privileged action.
            '';
          };
          blockedTitle = mkOption {
            type = types.str;
            default = "You need an admin to approve this request.";
            description = "Tooltip on the gated option when this viewer may not use it.";
          };
          blockedHint = mkOption {
            type = types.str;
            default = "You don't have permission to approve this — an admin must.";
            description = "Text shown under the options when this viewer may not use the gated one.";
          };
          grants = mkOption {
            type = types.bool;
            default = false;
            description = ''
              Whether approving creates standing grants that the Approvals tab lists
              and lets a person extend, pin, revive or revoke. The broker half mounts
              `scooter_broker_lib.grants.Grants` at `/<name>/grants`, and the derived
              `scooter.approvals.<name>.grantsPrefix` points the agent-host there.
            '';
          };
        };
      });
    };

    onboarding.steps = mkOption {
      type = types.attrsOf (types.submodule onboardingStepModule);
      default = { };
      example = literalExpression ''
        { ssh-key = { title = "Let Scooter use your SSH key"; why = "So it can push as you."; settingsTab = "ssh"; }; }
      '';
      description = ''
        Steps this contrib adds to the onboarding tour, keyed by an id unique across
        contribs. A deployment reorders or drops one by setting it here. Read only by
        the tour contrib, which checks each `settingsTab` and `anchor` exists.
      '';
    };

    skills = mkOption {
      type = types.attrsOf types.path;
      default = { };
      example = literalExpression ''{ "scooter-aws.md" = ./skills/scooter-aws.md; }'';
      description = ''
        Agent skills documenting this contrib, keyed by the filename the agent sees.

        Gated on `enable` above: they ship only where this contrib is BUILT. A
        skill for an integration no image contains teaches the agent to call a
        route that 404s, and then to read that 404 as the feature being broken.

        Deployment config does NOT gate them — an agent should know an
        integration's interface even where this deployment has not wired it, and
        a 404 then means "not enabled here", which is the broker's answer to
        give rather than a gap in the agent's knowledge.

        Paths, not strings: the file stays a readable .md next to the code it
        documents, and modules/platform.nix reads it straight off `config.contribs`.
      '';
    };

    skillDirs = mkOption {
      default = { };
      example = literalExpression ''
        {
          marimo-pair = {
            source = "github:marimo-team/marimo-pair";
            dir = "skills/marimo-pair";
          };
        }
      '';
      description = ''
        Skill DIRECTORIES this contrib adds to the platform's `skillDirs`
        (modules/skills) when it is enabled. Same shape as `skillDirs.<name>`;
        see there for how a directory reaches the agent and the workspace.
      '';
      type = types.attrsOf (types.submodule ../modules/skills/dir.nix);
    };

    systemTasks = mkOption {
      type = types.attrsOf (types.submodule systemTaskModule);
      default = { };
      example = literalExpression ''
        {
          refresh-profile = {
            entry = "scooter_contrib_${name}.tasks.refresh:main";
            args = [ "--prompt-file" "''${./prompts/refresh.md}" ];
            every = "1h";
          };
        }
      '';
      description = ''
        Recurring tasks the scheduler runs for this contrib, keyed by id. Each is
        built from this contrib's source with mkScooterTask and lands in the
        platform as `scooter.systemTasks."${name}-<id>"`, where an operator can
        tune or disable it. See lib/py/scooter-task for how to write one.
      '';
    };

    services = mkOption {
      default = { };
      description = "Which services this contrib plugs into. Fixed key set, so a typo is an eval error.";
      type = types.submodule {
        options = lib.genAttrs serviceNames (svc: mkOption {
          type = types.submodule (serviceModule svc);
          default = { };
          description = "The ${svc} half of this contrib.";
        });
      };
    };

    fga.types = mkOption {
      type = types.attrsOf (types.attrsOf (types.listOf types.str));
      default = { };
      example = literalExpression ''{ aws_account.approver = [ "user" "role#member" ]; }'';
      description = ''
        OpenFGA types this contrib's tuples use, as `type.relation = [ user types ]`.
        Every relation is directly assignable; `role#member` lets a `role:<name>` entry
        stand for everyone in that role. With `scooter.broker.fga.enable`, the broker
        merges these with the core `user` and `role` types and writes the model.
      '';
    };

    permissions = mkOption {
      default = { };
      description = ''
        What the agent may do through this contrib's credential: a catalog of named
        capabilities and allow/deny rule layers over them, checked on every request
        before the credential is added. A `tokenproxy` with no capabilities and no
        `tokenproxy.readOnly` or `tokenproxy.methods` warns at render until
        `unclassified` says whether anything goes (`allow`) or nothing does (`deny`).
      '';
      type = types.submodule { inherit (import ./permissions.nix { inherit lib; }) options; };
    };

    type = mkOption {
      type = types.enum [ "python" "tokenproxy" ];
      default = "python";
      description = ''
        `python` is a contrib with a Python package in `src`. `tokenproxy` is one HTTP
        API and its token, declared entirely under `tokenproxy`: the broker serves it as
        provider `${name}` with no package, image build or `src`. Like any contrib it
        ships only with `enable = true`.
      '';
    };

    tokenproxy = mkOption {
      default = { };
      description = "The API a `type = \"tokenproxy\"` contrib proxies. Read only for that type.";
      type = types.submodule {
        options = {
          url = mkOption {
            type = types.str;
            example = "http://billing.tools.svc.cluster.local:8080";
            description = ''
              The API's base URL. An `https://` host is also intercepted by the forge proxy, so
              its own URL works in the workspace; a plain `http://` one (a Service in the cluster,
              say) is reached only as `agent-broker <name>/…`. Empty leaves the provider off.
            '';
          };
          apiPrefixes = mkOption {
            type = types.listOf types.str;
            default = [ "/" ];
            example = [ "/v1/" ];
            description = "Paths on that host that get the token; any other path passes through untouched.";
          };
          readOnly = mkOption {
            type = types.bool;
            default = false;
            description = ''
              Allow only `GET`, `HEAD` and `OPTIONS`; any other method gets a 403 with an
              `X-Scooter-Policy` header naming the refusal. Covers every path on the host,
              not only `apiPrefixes`. Shorthand for `methods = [ "GET" "HEAD" "OPTIONS" ]`.
            '';
          };
          methods = mkOption {
            type = types.nullOr (types.listOf (types.strMatching "[A-Z]+"));
            default = null;
            example = [ "GET" "HEAD" "POST" ];
            description = ''
              The HTTP methods the agent may send; any other gets a 403 with an `X-Scooter-Policy`
              header. `null` allows all. Set this or `readOnly`, not both.
            '';
          };
          credential = {
            kind = mkOption {
              type = types.enum [ "bearer" "header" "basic" "multi-header" "none" ];
              default = "bearer";
              description = ''
                How the token is sent: `Authorization: Bearer <token>`, the raw token in
                `headerName`, `Authorization: Basic <token>` (the token already base64
                `user:password`), `multi-header`: the token is a JSON object of header names
                and values, all sent (`X-Api-Key` and `X-Tenant`, say),
                or `none`: nothing, for an API that trusts the network.
              '';
            };
            source = mkOption {
              type = types.nullOr types.str;
              default = null;
              example = "my-sso";
              description = ''
                A credential source another enabled contrib registers under this name
                (`scooter_broker_lib.sources.custom.register_credential_source`), for auth no
                `kind` covers. It wraps the source reading `secret` (refreshing it, with
                scooter-local's `local.refresh`) and may change how the credential is sent
                and what counts as refused, which then triggers that refresh.
              '';
            };
            headerName = mkOption {
              type = types.nullOr types.str;
              default = null;
              example = "X-Api-Key";
              description = "The header for `kind = \"header\"`.";
            };
            secret = mkOption {
              type = contribLib.secretRef { key = "token"; holds = "the token"; };
              example = { name = "billing-token"; key = "token"; };
              description = ''
                Secret in the broker namespace holding the token, unless `kind = "none"`. Mounted as a
                file and re-read on every request, so a rotated token applies without a restart.
                A missing Secret or key sends no credential, and the upstream answers 401.
              '';
            };
          };
        };
      };
    };
  };

  # TODO(remove next release): the old name of `workspace`.
  options.sandbox = mkOption {
    type = types.nullOr types.attrs;
    default = null;
    visible = false;
    description = "Renamed to `workspace`.";
  };
  config.workspace = lib.mkIf (config.sandbox != null) (lib.warn
    "contribs.${name}.sandbox is renamed to contribs.${name}.workspace; the old name goes in the next release."
    config.sandbox);
}
