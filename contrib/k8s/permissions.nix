# k8s' shipped catalog, per-cluster capabilities and composable profiles.
{ lib, clusters, catalog }:

let
  clib = import ../lib.nix { inherit lib; };
  perms = import ../permissions.nix { inherit lib; };
  layer = clib.permissionLayer;
  inherit (builtins) length head elem filter;

  writes = "POST|PUT|PATCH|DELETE";
  dry = { dryRun = "All"; };
  # A Namespace's own status and finalize live under its path.
  nsObject = "/api/*/namespaces/*/{status,finalize}";
  # Any path below a namespace: never cluster-scoped.
  belowNamespace = "/api{,s/*}/*/namespaces/*/{*,*/**}";
  helmRelease = "/api/v1/namespaces/*/secrets/sh.helm.release.v1.*";
  writeVerbs = [ "create" "update" "patch" "delete" "deletecollection" ];

  shipped = {
    "read" = {
      description = "Read anything but Secret values, and dry-run any write";
      # Non-resource paths too, like /version, which RBAC can't name.
      match = [
        { method = "GET|HEAD|OPTIONS"; }
        { method = writes; params = dry; }
      ];
    };
    "secrets.helm" = {
      description = "Read Helm's release Secrets";
      match = [
        { method = "GET"; path = "/api/v1/namespaces/{namespace}/secrets/sh.helm.release.v1.*"; }
        # A list the proxy narrows to Helm's release type.
        { method = "GET"; path = "/api/v1/namespaces/{namespace}/secrets"; }
      ];
    };
    "secrets.helm.all" = {
      description = "List Helm's release Secrets across namespaces";
      # helm list -A; the proxy keeps it to Helm releases.
      match = [ { method = "GET"; path = "/api/v1/secrets"; } ];
    };
    "secrets.read" = {
      description = "Read a Secret's values";
      match = [ { method = "GET"; path = "/api/v1/namespaces/{namespace}/secrets/{name}"; exceptPath = helmRelease; } ];
      # KubeHooks: the keys k8s_secret_reveal names, `*` for all.
      scope = [ "keys" ];
    };
    "write" = {
      description = "Create, change or delete objects in a namespace";
      match = [ {
        method = writes; exceptParams = dry;
        path = "/api{,s/*}/*/namespaces/{namespace}/{*,*/**}";
        exceptPath = [ nsObject "/api/*/namespaces/*/pods/*/{exec,attach,portforward}" ];
      } ];
    };
    "write.cluster" = {
      description = "Create, change or delete cluster-scoped objects and Namespaces";
      match = [
        { method = writes; exceptParams = dry; path = "/api{,s/*}/*/{*,*/**}"; exceptPath = belowNamespace; }
        { method = writes; exceptParams = dry; path = nsObject; }
      ];
    };
    "exec" = {
      description = "Run a command in a container";
      match = [ { method = "GET|POST"; path = "/api/v1/namespaces/{namespace}/pods/*/exec"; } ];
      # KubeHooks: the pod's labels, the container and the argv.
      scope = [ "labels" "container" "argv" ];
    };
    "deployments.restart" = {
      description = "Restart a Deployment, StatefulSet or DaemonSet";
      verbs = [ "patch" ];
      apiGroups = [ "apps" ];
      resources = [ "deployments" "statefulsets" "daemonsets" ];
      namespaces = [ "{namespace}" ];
    };
    "scale" = {
      description = "Scale a workload";
      verbs = [ "update" "patch" ];
      subresources = [ "scale" ];
      namespaces = [ "{namespace}" ];
    };
    "configmaps.write" = {
      description = "Create, change or delete ConfigMaps";
      verbs = writeVerbs;
      apiGroups = [ "" ];
      resources = [ "configmaps" ];
      namespaces = [ "{namespace}" ];
    };
    "pods.delete" = {
      description = "Delete Pods";
      verbs = [ "delete" "deletecollection" ];
      apiGroups = [ "" ];
      resources = [ "pods" ];
      namespaces = [ "{namespace}" ];
    };
  };

  # Globs as one alternation, which can't hold a {key} capture.
  hasKey = s: builtins.match ".*\\{[A-Za-z_][A-Za-z0-9_]*}.*" s != null;
  oneOf = where: xs:
    if xs == [ ] then throw "${where}: an empty list matches nothing"
    else if length xs > 1 && lib.any hasKey xs then throw "${where}: a {key} capture must be the list's only entry"
    else if length xs == 1 then head xs
    else "{${lib.concatStringsSep "," xs}}";

  # An entry's RBAC fields as path matchers, per forge.parse.
  compile = id: e:
    let
      where = "contribs.k8s.permissions.catalog.${id}";
      collectionVerbs = filter (v: elem v [ "create" "list" "watch" "deletecollection" ]) e.verbs;
      itemVerbs = filter (v: elem v [ "get" "update" "patch" "delete" ]) e.verbs;
      subVerbs = filter (v: elem v [ "get" "create" "update" "patch" "delete" ]) e.verbs;
      object = e.subresources == null || elem "" e.subresources;
      subs = filter (s: s != "") (if e.subresources == null then [ ] else e.subresources);

      prefix = if e.apiGroups == null then "/api{,s/*}/*"
        else oneOf "${where}.apiGroups" (map (g: if g == "" then "/api/*" else "/apis/${g}/*") e.apiGroups);
      resource = if e.resources == null then "*" else oneOf "${where}.resources" e.resources;
      name = if e.names == null then "*" else oneOf "${where}.names" e.names;
      sub = oneOf "${where}.subresources" subs;
      # `namespaces = [ ]` is cluster-scoped objects only.
      namespaced = e.namespaces != [ ];
      cluster = e.namespaces == null || e.namespaces == [ ];
      ns = if e.namespaces == null then "*" else oneOf "${where}.namespaces" e.namespaces;

      method = vs: lib.concatStringsSep "|" (lib.unique (map (v: {
        get = "GET"; list = "GET"; watch = "GET"; create = "POST"; update = "PUT";
        patch = "PATCH"; delete = "DELETE"; deletecollection = "DELETE";
      }.${v}) vs));
      watchFlag = [ "1" "true" ];
      # Reads as one matcher, writes but not dry runs another.
      split = path: vs: except:
        let
          base = { inherit path; } // lib.optionalAttrs (except != [ ]) { exceptPath = except; };
          reads = filter (v: elem v [ "get" "list" "watch" ]) vs;
          ws = filter (v: !(elem v [ "get" "list" "watch" ])) vs;
          watchOnly = reads == [ "watch" ];
          listOnly = elem "list" reads && !(elem "watch" reads);
        in
        lib.optional (reads != [ ]) (base // { method = "GET"; }
          // lib.optionalAttrs watchOnly { params.watch = watchFlag; }
          // lib.optionalAttrs listOnly { exceptParams.watch = watchFlag; })
        ++ lib.optional (ws != [ ]) (base // { method = method ws; exceptParams = dry; });

      # Below a namespace, status and finalize are the Namespace's own.
      nsExcept = lib.optional (object && (e.resources == null || lib.any (r: perms.globMatches r "status" || perms.globMatches r "finalize") e.resources)) nsObject;
      shapes = base: except:
        lib.optionals object (split base collectionVerbs except ++ split "${base}/${name}" itemVerbs except)
        ++ lib.optionals (subs != [ ]) (split "${base}/${name}/${sub}" subVerbs except);
      # A Namespace's status or finalize, which `belowNamespace` leaves out.
      nsObjectSubs = filter (s: lib.any (g: perms.globMatches g s) subs) [ "status" "finalize" ];
      coversNamespaces = (e.apiGroups == null || elem "" e.apiGroups)
        && (e.resources == null || lib.any (r: perms.globMatches r "namespaces") e.resources);

      compiled =
        lib.optionals namespaced (shapes "${prefix}/namespaces/${ns}/${resource}" nsExcept)
        ++ lib.optionals cluster (shapes "${prefix}/${resource}" [ belowNamespace ])
        ++ lib.optionals (cluster && coversNamespaces && nsObjectSubs != [ ])
          (split "/api/*/namespaces/${name}/${oneOf where nsObjectSubs}" subVerbs [ ]);
    in
    if e.names != null && collectionVerbs != [ ] && object then
      throw "${where}: names narrows get, update, patch and delete only, not ${lib.concatStringsSep ", " collectionVerbs}"
    else if !object && lib.any (v: elem v [ "list" "watch" "deletecollection" ]) e.verbs then
      throw "${where}: list, watch and deletecollection have no subresource; add \"\" to subresources"
    else if e.verbs == [ ] && e.match == [ ] then throw "${where}: sets no verbs"
    else lib.optionals (e.verbs != [ ]) compiled ++ e.match;

  forCluster = c:
    let host = "${c}.k8s.scooter"; in
    lib.mapAttrs' (id: e: lib.nameValuePair "${c}.${id}" ({
      description = "${e.description} on ${c}.";
      match = map (m: m // { inherit host; }) (compile id e);
    } // lib.optionalAttrs (e.scope != [ ]) { inherit (e) scope; }))
    (lib.filterAttrs (_: e: lib.any (g: perms.globMatches g c) e.clusters) catalog);

  # Below `write`, so its approvals cover them, until raised.
  narrow = lib.genAttrs [ "*.deployments.restart" "*.scale" "*.configmaps.write" "*.pods.delete" ]
    (_: { effect = "ask"; ttl = "1h"; priority = -1; });
  # Without capabilities a glob rule matches nothing, which fails the render.
  any = clusters != { };
in
{
  catalog = shipped;

  capabilities = lib.concatMapAttrs (c: _: forCluster c) clusters;

  profiles = lib.optionalAttrs any {
    # Reads at once; writes, exec and Secret reads need a person.
    standard = layer {
      rules = {
        "*.read" = "allow";
        "*.secrets.helm" = "allow";
        "*.secrets.helm.all" = "allow";
        "*.secrets.read" = { effect = "ask"; ttl = "1h"; };
        "*.write" = { effect = "ask"; ttl = "1h"; };
        "*.write.cluster" = { effect = "ask"; ttl = "1h"; };
        # kubectl exec has no stream through the proxy; k8s_exec is the way.
        "*.exec" = { effect = "ask"; ttl = "1h"; via = [ "mcp" ]; };
      } // narrow;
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
