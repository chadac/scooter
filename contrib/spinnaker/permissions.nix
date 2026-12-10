# Spinnaker's catalog and the layers a deployment composes; none is on by default.
# allowWrites and its read checks still run, and the stricter decision wins.
# Paths start with `**`, so Gate under a context path matches too.
{ lib }:

let
  clib = import ../lib.nix { inherit lib; };
  layer = clib.permissionLayer;
in
{
  capabilities = {
    "read" = {
      description = "Read applications, pipelines, executions, clusters and tasks.";
      match = [ { method = "GET|HEAD|OPTIONS"; } ];
    };
    "pipelines.run" = {
      description = "Trigger, cancel, pause or resume pipelines, and answer manual judgments.";
      match = [
        { method = "POST"; path = "**/pipelines/{*/*,v2/*/*}"; }
        { method = "PUT"; path = "**/pipelines/*/{cancel,pause,resume}"; }
        { method = "PATCH"; path = "**/pipelines/*/stages/*"; }
      ];
    };
    "pipelines.configure" = {
      description = "Save, change or delete pipelines and pipeline templates.";
      match = [
        { method = "POST|PUT"; path = "**/pipelines{,/batchUpdate,/*}"; }
        { method = "DELETE"; path = "**/pipelines/*/*"; }
        { method = "POST|PUT|DELETE"; path = "**/{,v2/}pipelineTemplates{,/**}"; }
      ];
    };
    "tasks.run" = {
      description = "Run orchestrations (deploy, resize, rollback, disable), or cancel them.";
      match = [
        { method = "POST"; path = "**/{tasks,applications/*/tasks}"; }
        { method = "PUT"; path = "**/tasks/*/cancel"; }
      ];
    };
    "proxies" = {
      description = "Call the backends Gate's /proxies forwards to.";
      match = [ { path = "**/proxies/**"; } ];
    };
    "expressions" = {
      description = "Evaluate SpEL expressions, which run inside Spinnaker.";
      match = [ { path = "**/evaluate{Expression,Variables}{,/**}"; } ];
    };
  };

  profiles = {
    # Runs and orchestrations, but no pipeline edits, proxies or expressions.
    standard = layer {
      rules = { "*" = "allow"; "pipelines.configure" = "deny"; "proxies" = "deny"; "expressions" = "deny"; };
      unclassified = "allow";
    };
    # A mixin: reads only.
    read-only = layer {
      rules = clib.pinned 100 { "pipelines.run" = "deny"; "pipelines.configure" = "deny"; "tasks.run" = "deny"; "proxies" = "deny"; "expressions" = "deny"; };
      unclassified = "deny";
    };
  };
}
