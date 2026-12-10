# Jenkins's catalog and the layers a deployment composes; none is on by default.
# allowWrites and its read allowlist still run, and the stricter decision wins.
# Paths start with `**`, so a controller under a context path matches too.
{ lib }:

let
  clib = import ../lib.nix { inherit lib; };
  layer = clib.permissionLayer;
  job = p: "**/job/**/${p}";
in
{
  capabilities = {
    "read" = {
      description = "Read jobs, builds, console logs, test reports, artifacts and the queue.";
      match = [ { method = "GET|HEAD|OPTIONS"; } ];
    };
    "secrets.read" = {
      description = "Read job configs and workspaces, which can hold credentials.";
      match = [ { method = "GET|HEAD"; path = job "{config.xml,ws{,/**}}"; } ];
    };
    "build" = {
      description = "Start, rebuild or restart builds.";
      match = [ { method = "POST"; path = job "{build,buildWithParameters,rebuild{,/**},restart{,/**}}"; } ];
    };
    "stop" = {
      description = "Stop builds or cancel queued ones.";
      match = [
        { method = "POST"; path = job "{stop,term,kill,doStop}"; }
        { method = "POST"; path = "**/queue/cancelItem"; }
      ];
    };
    "script" = {
      description = "Run Groovy: the script console, or replaying a pipeline with edits.";
      match = [
        { path = "**/{script,scriptText}"; }
        { method = "POST"; path = job "replay{,/**}"; }
      ];
    };
    "configure" = {
      description = "Create, change, rename, disable or delete jobs.";
      match = [
        { method = "POST"; path = job "{config.xml,configSubmit,doDelete,disable,enable,confirmRename,doRename}"; }
        { method = "POST|DELETE"; path = "**/{createItem,job/**/createItem}"; }
        { method = "DELETE"; path = "**/job/*"; }
      ];
    };
    "admin" = {
      description = "Manage Jenkins: plugins, nodes, credentials, security, restarts.";
      match = [
        {
          method = "POST|PUT|DELETE";
          path = "**/{manage,pluginManager,configureSecurity,credentials,computer,safeRestart,restart,quietDown,cancelQuietDown,exit,reload}{,/**}";
        }
      ];
    };
  };

  profiles = {
    # Builds and stops, but no Groovy, job changes or administration.
    standard = layer {
      rules = { "*" = "allow"; "script" = "deny"; "configure" = "deny"; "admin" = "deny"; };
      unclassified = "allow";
    };
    # A mixin: reads only, and not the secret-bearing ones.
    read-only = layer {
      rules = clib.pinned 100 { "secrets.read" = "deny"; "build" = "deny"; "stop" = "deny"; "script" = "deny"; "configure" = "deny"; "admin" = "deny"; };
      unclassified = "deny";
    };
  };
}
