# Slack's catalog and the layers a deployment composes; none is on by default.
{ lib }:

let
  clib = import ../lib.nix { inherit lib; };
  layer = clib.permissionLayer;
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
    read-only = layer { rules = clib.pinned 100 { "post" = "deny"; }; unclassified = "deny"; };
    # A mixin: the agent posts only through its tools, never the raw proxy.
    tools-only = layer {
      rules = { "read.channels" = "deny"; "post" = { effect = "allow"; via = [ "mcp" ]; }; };
      unclassified = "deny";
    };
  };
}
