{ lib, ... }:
let
  clib = import ../lib.nix { inherit lib; };
  # Slack's catalog and the layers a deployment composes; none is on by default.
  permissions =
    let
      # Every shipped effect is a default, so a deployment's own value replaces it.
      layer = { rules, unclassified }: {
        rules = lib.mapAttrs (_: lib.mkDefault) rules;
        unclassified = lib.mkDefault unclassified;
      };
      history = "/api/conversations.{history,replies}";
    in
    {
      capabilities = {
        "read.channels" = {
          description = "Read channel and thread history.";
          match = [ { method = "GET|POST"; path = history; } ];
        };
        "read.dms" = {
          description = "Read DMs and group DMs the bot is in.";
          # The same endpoints as read.channels; the channel id's prefix tells them apart.
          match = [ { path = history; params.channel = [ "D*" "G*" ]; } ];
        };
        "read.users" = {
          description = "List users and read their profiles and emails.";
          match = [ { path = "/api/users.*"; } ];
        };
        "post" = {
          description = "Post, update or react to messages as the bot.";
          match = [ { method = "POST"; path = "/api/chat.{postMessage,update}"; } ];
          tools = [ "slack_respond" "slack_react" ];
        };
        "post.as-other" = {
          description = "Post under a custom username or icon.";
          match = map (p: { method = "POST"; path = "/api/chat.postMessage"; params.${p} = "*"; })
            [ "username" "icon_url" "icon_emoji" ];
        };
        "files.read" = {
          description = "Download attachments.";
          match = [ { method = "GET"; host = "files.slack.com"; } ];
        };
      };

      profiles = {
        # Today's access minus DMs, the user directory and impersonation.
        standard = layer {
          rules = {
            "read.channels" = "allow"; "post" = "allow"; "files.read" = "allow";
            "read.dms" = "deny"; "read.users" = "deny"; "post.as-other" = "deny";
          };
          unclassified = "allow";
        };
        # A mixin: nothing is posted, and only listed reads remain.
        read-only = layer { rules."post" = "deny"; unclassified = "deny"; };
        # A mixin: the agent posts only through its tools, never the raw proxy.
        tools-only = layer {
          rules = { "read.channels" = "deny"; "post" = { effect = "allow"; via = [ "mcp" ]; }; };
          unclassified = "deny";
        };
      };
    };
in
{
  contribs.slack = { config, ... }: {
    options.botTokenSecret = clib.mkSecretOption {
      key = "SLACK_BOT_TOKEN";
      holds = "the Slack bot token";
      description = ''
        Secret holding the Slack bot token (xoxb-…). Injected as SLACK_BOT_TOKEN. The
        secret must exist in the broker namespace.

        Enabling this contrib enables the Slack provider: an http-proxy to
        slack.com/api with the bot token injected, and read-only access to
        files.slack.com through the forge proxy, so sandboxes can download
        attachments.
      '';
    };

    options.webhooksEnabled = lib.mkOption {
      type = lib.types.bool;
      default = config.enable;
      defaultText = lib.literalExpression "config.contribs.slack.enable";
      description = "Enable webhooks.";
    };

    config = {
      src = ./.;
      links.typeAliases = lib.importJSON ./scooter_contrib_slack/link_type_aliases.json;
      # The tool cards the UI renders for these calls, matched on the tool name.
      ui.tools = {
        slack_respond = { argKey = "text"; action = "replied in Slack"; };
        slack_react = { argKey = "emoji"; action = "reacted in Slack"; };
        get_slack_context = { argKey = ""; action = "read the Slack context"; };
      };
      services.broker = {
        enable = true;
        env.SLACK_BOT_TOKEN = config.botTokenSecret;
        # Post pending questions to the thread, so a Slack user sees the agent waiting.
        notifyAwaitingInput = true;
      };
      services.webhooks = {
        enable = true;
        env.SLACK_ENABLED = lib.boolToString config.webhooksEnabled;
      };
      # How to format for Slack (mrkdwn, not Markdown).
      skills."slack-formatting.md" = ./skills/slack-formatting.md;
      # Opt in with `contribs.slack.permissions.profile`, e.g. [ "standard" "tools-only" ].
      inherit permissions;
    };
  };
}
