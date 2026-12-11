# Snowflake's catalog. The broker classifies each statement by its leading keyword
# (`statement`) and, when the agent asks for a role other than `role`, adds `role`.
# `read-only` is on by default; anything the catalog doesn't name (USE, SET, BEGIN...) is denied.
{ lib }:

let
  clib = import ../lib.nix { inherit lib; };
  layer = clib.permissionLayer;
  keywords = {
    read = [ "select" "with" "show" "describe" "desc" "explain" "list" "ls" ];
    write = [ "insert" "update" "delete" "merge" "truncate" "copy" "put" "get" "remove" "rm" ];
    ddl = [ "create" "alter" "drop" "undrop" "grant" "revoke" "comment" ];
    procedures = [ "call" "execute" ];
  };
  statement = kind: [ { params.statement = keywords.${kind}; } ];
in
{
  capabilities = {
    "read" = {
      description = "Run SELECT, WITH, SHOW, DESCRIBE, EXPLAIN or LIST.";
      match = statement "read";
    };
    "write" = {
      description = "Change data: INSERT, UPDATE, DELETE, MERGE, TRUNCATE, COPY, PUT, GET or REMOVE.";
      match = statement "write";
    };
    "ddl" = {
      description = "Create, change or drop objects, and grant or revoke privileges.";
      match = statement "ddl";
    };
    "procedures" = {
      description = "Call stored procedures or run scripts (CALL, EXECUTE).";
      match = statement "procedures";
    };
    "role" = {
      description = "Run a statement as a role other than the configured one.";
      # Only with a statement the catalog names, so USE or SET as another role stays unclassified.
      match = [ { params = { role = "{role}"; statement = lib.concatLists (builtins.attrValues keywords); }; } ];
    };
  };

  profiles = {
    # Reads only; another role needs an approval for that role.
    read-only = layer {
      rules = { "read" = "allow"; "role" = "ask"; "write" = "deny"; "ddl" = "deny"; "procedures" = "deny"; };
      unclassified = "deny";
    };
    # Reads, and a person approves each write, DDL statement or procedure call.
    standard = layer {
      rules = { "read" = "allow"; "role" = "ask"; "write" = "ask"; "ddl" = "ask"; "procedures" = "ask"; };
      unclassified = "deny";
    };
  };
}
