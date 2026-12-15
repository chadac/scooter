# k8s: cluster tools and kubectl/helm via the broker; contribs.k8s.permissions says what needs a person.
{ lib, ... }:

let
  inherit (lib) mkOption types;
  clib = import ../lib.nix { inherit lib; };

  checkName = name:
    lib.throwIf (builtins.match "[a-z0-9]([a-z0-9-]*[a-z0-9])?" name == null)
      "contribs.k8s.clusters.${name}: a cluster name is lowercase letters, digits and dashes"
      name;

  # The env var a cluster's kubeconfig Secret is mounted as.
  # The impersonated user, after checks that need the whole cluster.
  impersonateUser = name: c:
    let
      i = c.impersonate;
      where = "contribs.k8s.clusters.${name}.impersonate";
    in
    lib.throwIf (i.user != null && lib.hasPrefix "system:" i.user)
      "${where}.user: system: names belong to Kubernetes"
    (lib.throwIf (i.user == null && (i.clusterRoles != [ ] || i.namespaceRoles != { }))
      "${where}: roles need a user to bind them to"
    (lib.throwIf (!(c.auth ? inCluster) && (i.clusterRoles != [ ] || i.namespaceRoles != { }))
      "${where}: roles are bound only on inCluster clusters; bind the user on the cluster itself"
      i.user));

  retiredOption = mkOption { type = types.unspecified; default = null; visible = false; internal = true; };
  # The retired options a cluster sets, as errors naming their replacement.
  retiredIn = name: c:
    let
      rule = caps: "contribs.k8s.permissions.rules.\"${name}.${caps}\"";
      why = {
        readOnly = "set ${rule "{write,write.cluster,exec,secrets.read}"} = \"deny\", or add \"read-only\" to permissions.profile";
        approvers = "set `approvers` on ${rule "*"}, or contribs.k8s.permissions.approvers";
        grants = "an approval now lasts up to its rule's `ttl` (${rule "write"} = { effect = \"ask\"; ttl = \"1h\"; }), and the agent asks ahead with permissions_request";
      };
    in
    lib.concatMap (o: lib.optional (c.${o} != null) "contribs.k8s.clusters.${name}.${o} is removed: ${why.${o}}")
      (builtins.attrNames why);

  # The clusters, once nothing retired is set and permissions are in force.
  checked = config:
    let
      errors = lib.concatLists (lib.mapAttrsToList retiredIn config.clusters);
      p = config.permissions;
    in
    if errors != [ ] then throw (lib.concatStringsSep "\n" errors)
    else if config.clusters != { } && p.profile == [ ] && p.rules == { } && p.unclassified == null then
      throw "contribs.k8s.permissions: no layer is in force, which closes every write, exec and Secret read; keep \"standard\" in profile"
    else config.clusters;

  globs = example: description: mkOption {
    type = types.nullOr (types.listOf types.str);
    default = null;
    inherit example description;
  };
  catalogEntry = types.submodule {
    options = {
      description = mkOption { type = types.str; example = "Restart Deployments"; description = "What it lets the agent do; \" on <cluster>.\" is appended."; };
      verbs = mkOption {
        type = types.listOf (types.enum [ "get" "list" "watch" "create" "update" "patch" "delete" "deletecollection" ]);
        default = [ ];
        example = [ "patch" ];
        description = "RBAC verbs. Writes leave out `dryRun=All`, which the shipped `read` covers.";
      };
      apiGroups = globs [ "apps" ] "API groups, `\"\"` being core; `null` is any.";
      resources = globs [ "deployments" ] "Resource globs, plural; `null` is any.";
      subresources = globs [ "scale" ] ''
        Subresource globs, `""` being the object itself; `null` is the object only.
      '';
      namespaces = globs [ "payments-*" ] ''
        Namespace globs. `[ "{namespace}" ]` lets an approval be narrowed to one namespace.
        `null` is any namespace and cluster-scoped objects; `[ ]` is cluster-scoped objects only.
      '';
      names = globs [ "web-*" ] ''
        Object name globs, for get, update, patch and delete; `null` is any. `[ "{name}" ]`
        lets an approval be narrowed to one object.
      '';
      clusters = mkOption {
        type = types.listOf types.str;
        default = [ "*" ];
        example = [ "prod-*" ];
        description = "The cluster name globs that get it.";
      };
      # The shipped entries' shapes RBAC can't name.
      match = mkOption { type = types.listOf types.attrs; default = [ ]; internal = true; visible = false; };
      scope = mkOption { type = types.listOf types.str; default = [ ]; internal = true; visible = false; };
    };
  };

  kubeconfigEnv = name: "K8S_KUBECONFIG_${lib.toUpper (lib.replaceStrings [ "-" ] [ "_" ] (checkName name))}";

  authType = types.attrTag {
    inCluster = mkOption {
      description = "The cluster Scooter runs in, as the broker's own ServiceAccount.";
      type = types.submodule {
        options.clusterRoles = mkOption {
          type = types.listOf types.str;
          default = [ "view" ];
          example = [ "view" "edit" ];
          description = ''
            ClusterRoles bound to the agent-broker ServiceAccount. They cap what any
            approval can do: `view` reads everything but Secrets; add `edit`
            (or your own role) before approved writes can succeed. The broker is
            also bound `agent-broker-k8s-helm-releases` (get and list Secrets), so
            `helm list` works; the proxy narrows those reads to Helm's release Secrets.
          '';
        };
      };
    };
    kubeconfig = mkOption {
      description = "A kubeconfig held in a Kubernetes Secret.";
      type = types.submodule {
        options = {
          secret = clib.mkSecretOption {
            key = "config";
            holds = "the kubeconfig";
            description = ''
              The kubeconfig. Tokens and client certificates only: a user with
              an `exec` plugin or `auth-provider` is refused, since it would run
              a binary in the broker.
            '';
          };
          context = mkOption {
            type = types.str;
            default = "";
            description = "Context to use; empty means the kubeconfig's current-context.";
          };
        };
      };
    };
    eks = mkOption {
      description = ''
        An EKS cluster, over AWS IAM. The broker signs a token with its own AWS
        credentials (IRSA via `scooter.broker.serviceAccountAnnotations`, or the
        default chain), so no kubeconfig or `exec` plugin is involved. Map the
        signing principal to a Kubernetes user with an EKS access entry (or
        `aws-auth`), and give it what `impersonate` and the tools need there.
      '';
      type = types.submodule {
        options = {
          clusterName = mkOption {
            type = types.str;
            example = "prod";
            description = "The EKS cluster's name.";
          };
          region = mkOption {
            type = types.str;
            example = "us-east-1";
            description = "The AWS region the cluster is in.";
          };
          roleArn = mkOption {
            type = types.nullOr types.str;
            default = null;
            example = "arn:aws:iam::123456789012:role/scooter-k8s";
            description = ''
              A role the broker assumes before signing, e.g. one in the cluster's
              account. Null signs as the broker's own credentials.
            '';
          };
          endpoint = mkOption {
            type = types.str;
            default = "";
            example = "https://ABCDEF.gr7.us-east-1.eks.amazonaws.com";
            description = ''
              The API server URL. Empty, or an empty `certificateAuthority`, looks
              both up with `eks:DescribeCluster`, which the signer must be allowed.
            '';
          };
          certificateAuthority = mkOption {
            type = types.str;
            default = "";
            description = "The cluster's base64 CA bundle, as `aws eks describe-cluster` prints it.";
          };
        };
      };
    };
  };

  clusterType = types.submodule {
    options = {
      auth = mkOption {
        type = authType;
        example = lib.literalExpression "{ inCluster = { }; }";
        description = "How the broker authenticates to this cluster. Set exactly one.";
      };
      defaultNamespace = mkOption {
        type = types.str;
        default = "default";
        description = "Namespace the tools use when the agent names none.";
      };
      protectedNamespaces = mkOption {
        type = types.nullOr (types.listOf types.str);
        default = null;
        example = [ "scooter" "kube-system" "vault-*" ];
        description = ''
          Namespace globs where `k8s_exec`, kubectl exec and Secret reads are refused
          outright, before anyone is asked; no approval or permissions rule opens them.
          Null is the broker's own namespace plus `kube-system` on an `inCluster`
          cluster (Scooter's control plane and database live there), and none
          elsewhere. `[ ]` protects nothing.
        '';
      };
      impersonate = {
        user = mkOption {
          type = types.nullOr types.str;
          default = null;
          example = "scooter-k8s";
          description = ''
            A Kubernetes username that writes, exec and Secret reads run as, via
            impersonation, so the broker's own identity can stay on `view`. Reads
            still run as the broker. Null runs everything as the broker. The audit
            log records each call with the conversation as an extra.
            For `inCluster`, the broker is allowed to impersonate this user;
            for `kubeconfig` and `eks`, grant the broker's user there
            `impersonate` yourself.
          '';
        };
        clusterRoles = mkOption {
          type = types.listOf types.str;
          default = [ ];
          example = [ "edit" ];
          description = "ClusterRoles bound cluster-wide to `impersonate.user`. `inCluster` only.";
        };
        namespaceRoles = mkOption {
          type = types.attrsOf (types.listOf types.str);
          default = { };
          example = { agent-sandbox = [ "edit" ]; };
          description = ''
            ClusterRoles bound to `impersonate.user` in one namespace each, by
            namespace. `edit` covers exec and Secret reads. `inCluster` only.
          '';
        };
      };
      # Retired; `retiredIn` names what replaces each.
      readOnly = retiredOption;
      approvers = retiredOption;
      grants = retiredOption;
    };
  };
in
{
  contribs.k8s = { config, ... }: {
    options.clusters = mkOption {
      type = types.attrsOf clusterType;
      default = { };
      example = lib.literalExpression ''
        {
          home.auth.inCluster = { };
          prod.auth.kubeconfig.secret.name = "k8s-prod-kubeconfig";
        }
      '';
      description = ''
        Clusters the agent may reach, by name (lowercase letters, digits and
        dashes). The name is what the agent passes as `cluster`.
      '';
    };

    options.permissions = mkOption {
      type = types.submodule {
        options.catalog = mkOption {
          type = types.attrsOf catalogEntry;
          example = lib.literalExpression ''
            { "payments.write" = { description = "Change objects in the payments namespaces";
                verbs = [ "create" "update" "patch" "delete" ]; namespaces = [ "payments-*" ]; clusters = [ "prod-*" ]; };
              scale.clusters = [ "dev-*" ]; }
          '';
          description = ''
            The capabilities each cluster gets, named `<cluster>.<name>`, so rules can target
            them (`"*.payments.write" = { effect = "allow"; priority = 10; }`). Entries add to
            the shipped `read`, `secrets.helm`, `secrets.helm.all`, `secrets.read`, `write`, `write.cluster`, `exec`,
            `deployments.restart`, `scale`, `configmaps.write` and `pods.delete`, and lists
            merge into theirs. An entry with no rule falls to `unclassified`, which the shipped
            profiles deny. A narrow entry decides over a broad one only with a higher rule
            `priority`; the shipped narrow ones sit at -1, below `write`, so its approvals cover them.
          '';
        };
      };
    };

    config = {
      src = ./.;

      # One capability set per cluster, from the catalog.
      permissions = import ./permissions.nix { inherit lib; inherit (config) clusters; inherit (config.permissions) catalog; };

      services.broker = {
        enable = true;
        pythonDeps = ps: [ ps.httpx ps.websocket-client ps.certifi ps.pyyaml ps.boto3 ];
        env = {
          # No clusters: tools stay off, so shipping enabled is safe.
          K8S_ENABLED = lib.boolToString (config.clusters != { });
          K8S_CLUSTERS_JSON = builtins.toJSON (lib.mapAttrs' (name: c: lib.nameValuePair (checkName name) {
            auth =
              if c.auth ? inCluster then { type = "inCluster"; }
              else if c.auth ? eks then
                let e = c.auth.eks; in {
                  type = "eks";
                  cluster_name = e.clusterName;
                  inherit (e) region endpoint;
                  role_arn = e.roleArn;
                  certificate_authority = e.certificateAuthority;
                }
              else { type = "kubeconfig"; env = kubeconfigEnv name; context = c.auth.kubeconfig.context; };
            default_namespace = c.defaultNamespace;
            protected_namespaces = c.protectedNamespaces;
            impersonate = impersonateUser name c;
          }) (checked config));
        } // lib.mapAttrs' (name: c: lib.nameValuePair (kubeconfigEnv name) c.auth.kubeconfig.secret)
          (lib.filterAttrs (_: c: c.auth ? kubeconfig) config.clusters);
      };

      # Their results reach the agent but only a reference reaches history.
      agent.sensitiveTools = [ "k8s_secret_reveal" "k8s_exec" ];

      workspace.module = ./workspace.nix;
      skills."scooter-k8s.md" = ./skills/scooter-k8s.md;

      ui.source = { label = "Kubernetes"; icon = ./icon.svg; };
    };
  };
}
