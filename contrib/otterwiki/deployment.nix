# otterwiki's deployment half: the wiki, its volume and access policy.
{ config, lib, ... }:

let
  cfg = config.contribs.otterwiki;
  ns = cfg.namespace;
  labels."app.kubernetes.io/name" = "otterwiki";
  roles = l: lib.concatStringsSep "," l;
  writers = cfg.editors ++ cfg.admins;
  pluginRoot = "/opt/scooter-plugin";
  plugin = ./otterwiki_plugin;
  dist = "scooter_otterwiki_api-0.1.0.dist-info";
  pluginFiles = {
    "init.py" = "scooter_otterwiki_api/__init__.py";
    "METADATA" = "${dist}/METADATA";
    "entry_points.txt" = "${dist}/entry_points.txt";
  };
  env = lib.mapAttrsToList (name: value: { inherit name value; }) ({
    AUTH_METHOD = "PROXY_HEADER";
    AUTH_HEADERS_USERNAME = cfg.headers.user;
    AUTH_HEADERS_EMAIL = cfg.headers.email;
    AUTH_HEADERS_PERMISSIONS = cfg.headers.user;
    AUTH_ROLES_READ = roles (cfg.readers ++ writers);
    AUTH_ROLES_WRITE = roles writers;
    AUTH_ROLES_UPLOAD = roles writers;
    AUTH_ROLES_ADMIN = roles cfg.admins;
    SITE_NAME = cfg.siteName;
    GIT_WEB_SERVER = "True";
    # Page paths keep their case, so Designs/Foo stays Designs/Foo.
    RETAIN_PAGE_NAME_CASE = "True";
    PYTHONPATH = pluginRoot;
    UWSGI_PYTHONPATH = pluginRoot;
  } // lib.optionalAttrs (cfg.mirror != null) {
    GIT_REMOTE_PUSH_ENABLED = "True";
    GIT_REMOTE_PUSH_URL = cfg.mirror.url;
    GIT_REMOTE_PUSH_PRIVATE_KEY_FILE = "/etc/otterwiki-mirror/key";
  });
in
{
  config = lib.mkIf (cfg.enable && cfg.server.enable) {
    kubernetes.resources = {
      namespaces.${ns}.metadata.name = ns;

      persistentVolumeClaims.otterwiki = {
        metadata = { name = "otterwiki"; namespace = ns; };
        spec = {
          accessModes = [ "ReadWriteOnce" ];
          resources.requests.storage = cfg.storage.size;
        } // lib.optionalAttrs (cfg.storage.storageClass != null) {
          storageClassName = cfg.storage.storageClass;
        };
      };

      # The plugin, plus the dist-info pluggy finds it by.
      configMaps.otterwiki-plugin = {
        metadata = { name = "otterwiki-plugin"; namespace = ns; };
        data = lib.mapAttrs (_: p: builtins.readFile (plugin + "/${p}")) pluginFiles;
      };

      deployments.otterwiki = {
        metadata = { name = "otterwiki"; namespace = ns; inherit labels; };
        spec = {
          replicas = 1;
          # One RWO volume, so the old pod must stop first.
          strategy.type = "Recreate";
          selector.matchLabels = labels;
          template = {
            metadata = {
              inherit labels;
              # Rolls the pod when the plugin changes.
              annotations."scooter/plugin-hash" =
                builtins.hashString "sha256" (builtins.toJSON config.kubernetes.resources.configMaps.otterwiki-plugin.data);
            };
            spec = {
              # www-data (uid 82) must be able to write the volume.
              securityContext.fsGroup = 82;
              containers.otterwiki = {
                image = cfg.image;
                ports = [{ name = "http"; containerPort = 8080; }];
                inherit env;
                volumeMounts = [
                  { name = "data"; mountPath = "/app-data"; }
                  { name = "plugin"; mountPath = pluginRoot; readOnly = true; }
                ] ++ lib.optional (cfg.mirror != null)
                  { name = "mirror-key"; mountPath = "/etc/otterwiki-mirror"; readOnly = true; };
                readinessProbe.httpGet = { path = "/-/healthz"; port = "http"; };
                livenessProbe.httpGet = { path = "/-/healthz"; port = "http"; };
                resources = cfg.resources;
              };
              volumes = [
                { name = "data"; persistentVolumeClaim.claimName = "otterwiki"; }
                {
                  name = "plugin";
                  configMap = {
                    name = "otterwiki-plugin";
                    items = lib.mapAttrsToList (key: path: { inherit key path; }) pluginFiles;
                  };
                }
              ] ++ lib.optional (cfg.mirror != null) {
                name = "mirror-key";
                secret = {
                  secretName = cfg.mirror.deployKeySecret.name;
                  # 0440: www-data reads it through fsGroup.
                  items = [{ key = cfg.mirror.deployKeySecret.key; path = "key"; mode = 288; }];
                };
              };
            };
          };
        };
      };

      services.otterwiki = {
        metadata = { name = "otterwiki"; namespace = ns; };
        spec = {
          selector = labels;
          ports = [{ name = "http"; port = 8080; targetPort = "http"; }];
        };
      };

      # It trusts identity headers: admit only the proxy and broker.
      networkPolicies.otterwiki-ingress = {
        metadata = { name = "otterwiki-ingress"; namespace = ns; };
        spec = {
          podSelector.matchLabels = labels;
          policyTypes = [ "Ingress" ];
          ingress = [{
            from = [
              {
                namespaceSelector.matchLabels."kubernetes.io/metadata.name" = cfg.proxy.namespace;
                podSelector.matchLabels = cfg.proxy.podLabels;
              }
              {
                namespaceSelector.matchLabels."kubernetes.io/metadata.name" = config.scooter.namespace;
                podSelector.matchLabels.app = "agent-broker";
              }
            ];
            ports = [{ protocol = "TCP"; port = 8080; }];
          }];
        };
      };
    };
  };
}
