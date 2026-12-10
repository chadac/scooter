# k8s' capability catalog, one set per cluster, and the profiles a deployment composes.
{ lib, clusters }:

let
  clib = import ../lib.nix { inherit lib; };
  layer = clib.permissionLayer;
  writes = "POST|PUT|PATCH|DELETE";
  dry = { dryRun = "All"; };
  # A Namespace's own status and finalize live under its path.
  nsObject = "/api/*/namespaces/*/{status,finalize}";
  helmRelease = "/api/v1/namespaces/*/secrets/sh.helm.release.v1.*";

  forCluster = c:
    let host = "${c}.k8s.scooter"; in {
      "${c}.read" = {
        description = "Read anything on ${c} but Secret values, and dry-run any write.";
        match = [
          { method = "GET|HEAD|OPTIONS"; inherit host; }
          { method = writes; inherit host; params = dry; }
        ];
      };
      "${c}.secrets.helm" = {
        description = "Read Helm's release Secrets on ${c}.";
        match = [
          { method = "GET"; inherit host; path = "/api/v1/namespaces/{namespace}/secrets/sh.helm.release.v1.*"; }
          # A list the proxy narrows to Helm's release type.
          { method = "GET"; inherit host; path = "/api/v1/namespaces/{namespace}/secrets"; }
        ];
      };
      "${c}.secrets.read" = {
        description = "Read a Secret's values on ${c}.";
        match = [ { method = "GET"; inherit host; path = "/api/v1/namespaces/{namespace}/secrets/{name}"; exceptPath = helmRelease; } ];
      };
      "${c}.write" = {
        description = "Create, change or delete objects in a namespace on ${c}.";
        match = [ {
          method = writes; inherit host; exceptParams = dry;
          path = "/api{,s/*}/*/namespaces/{namespace}/{*,*/**}";
          exceptPath = [ nsObject "/api/*/namespaces/*/pods/*/{exec,attach,portforward}" ];
        } ];
      };
      "${c}.write.cluster" = {
        description = "Create, change or delete cluster-scoped objects on ${c}, Namespaces included.";
        match = [
          { method = writes; inherit host; exceptParams = dry; path = "/api{,s/*}/*/{*,*/**}"; exceptPath = "/api{,s/*}/*/namespaces/*/{*,*/**}"; }
          { method = writes; inherit host; exceptParams = dry; path = nsObject; }
        ];
      };
      "${c}.exec" = {
        description = "Run a command in a container on ${c}.";
        match = [ { method = "GET|POST"; inherit host; path = "/api/v1/namespaces/{namespace}/pods/*/exec"; } ];
        # KubeHooks: the pod's labels, the container and the argv.
        scope = [ "labels" "container" "argv" ];
      };
    };
  # Without capabilities a glob rule matches nothing, which fails the render.
  any = clusters != { };
in
{
  capabilities = lib.concatMapAttrs (c: _: forCluster c) clusters;

  profiles = lib.optionalAttrs any {
    # Reads at once; writes, exec and Secret reads need a person.
    standard = layer {
      rules = {
        "*.read" = "allow";
        "*.secrets.helm" = "allow";
        "*.secrets.read" = { effect = "ask"; ttl = "1h"; };
        "*.write" = { effect = "ask"; ttl = "1h"; };
        "*.write.cluster" = { effect = "ask"; ttl = "1h"; };
        # kubectl exec has no stream through the proxy; k8s_exec is the way.
        "*.exec" = { effect = "ask"; ttl = "1h"; via = [ "mcp" ]; };
      };
      unclassified = "deny";
    };
    # A mixin: nothing but reads.
    read-only = layer {
      rules = clib.pinned 100 { "*.write*" = "deny"; "*.exec" = "deny"; "*.secrets.read" = "deny"; };
      unclassified = "deny";
    };
    # A mixin: writes and Secret reads only through the k8s_* tools, which show a diff.
    tools-only = layer {
      rules = {
        "*.write*" = { effect = "ask"; ttl = "1h"; via = [ "mcp" ]; };
        "*.secrets.read" = { effect = "ask"; ttl = "1h"; via = [ "mcp" ]; };
      };
      unclassified = "deny";
    };
  };

  profile = lib.mkDefault (lib.optional any "standard");
}
