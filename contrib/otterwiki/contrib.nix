# otterwiki's declaration: An Otter Wiki that trusts a forward-auth proxy's headers.
{ lib, ... }:
let
  clib = import ../lib.nix { inherit lib; };
  users = holds: lib.mkOption {
    type = lib.types.listOf lib.types.str;
    default = [ ];
    example = [ "alice" ];
    description = "User ids, as Scooter knows them (the user header), that ${holds}.";
  };
in
{
  contribs.otterwiki = { config, ... }: {
    options = {
      server.enable = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = ''
          Run the wiki in this cluster and give agents the `wiki_*` tools. `enable` only
          builds the contrib into the images; this deploys it, and needs `proxy`.
        '';
      };

      namespace = lib.mkOption {
        type = lib.types.str;
        default = "scooter-otterwiki";
        description = "Namespace the wiki, its volume and its NetworkPolicy live in.";
      };

      image = lib.mkOption {
        type = lib.types.str;
        default = "redimp/otterwiki:2.28.0-slim";
        description = ''
          The Otter Wiki image. The scooter-api plugin uses its internals, so check the
          plugin tests against a new version before changing this.
        '';
      };

      host = lib.mkOption {
        type = lib.types.str;
        default = "";
        example = "wiki.example.com";
        description = "Public hostname of the wiki, for links agents give people.";
      };

      siteName = lib.mkOption {
        type = lib.types.str;
        default = "Wiki";
        description = "The wiki's name, shown in its header and page titles.";
      };

      botUser = lib.mkOption {
        type = lib.types.str;
        default = "scooter";
        description = ''
          The wiki user id agents act as outside their owner's untainted private
          conversation, where edits are authored as the deployment's bot and credit the
          owner as co-author. Put it in `editors` for those writes, and in `readers` or
          `editors` for those reads; `permissions` decides which conversations may write.
        '';
      };

      readers = users "may read the wiki";
      editors = users "may read, edit and upload attachments";
      admins = users "may change the wiki's settings";

      headers = {
        user = lib.mkOption {
          type = lib.types.str;
          default = "x-forwarded-user";
          description = ''
            Header holding the signed-in user's id: the header Scooter reads it from, so
            people and their agents match the same `readers`, `editors` and `admins`.
          '';
        };
        email = lib.mkOption {
          type = lib.types.str;
          default = "x-forwarded-email";
          description = "Header holding the signed-in user's email, which their commits carry.";
        };
      };

      proxy = {
        namespace = lib.mkOption {
          type = lib.types.str;
          example = "oauth2-proxy";
          description = ''
            Namespace of the forward-auth proxy in front of the wiki. The wiki trusts
            the identity headers on every request, so its NetworkPolicy admits only this
            proxy and the broker.

            For oauth2-proxy, copy the instance that guards Scooter and set
            `upstreams = ["http://otterwiki.<namespace>.svc:8080"]`. Keep its cookie
            domain and allowed users, so people signed in to Scooter go straight through.
            oauth2-proxy replaces any `X-Forwarded-*` header a browser sends.
          '';
        };
        podLabels = lib.mkOption {
          type = lib.types.attrsOf lib.types.str;
          example = { "app.kubernetes.io/name" = "oauth2-proxy-wiki"; };
          description = "Labels selecting the proxy's pods.";
        };
      };

      storage = {
        size = lib.mkOption {
          type = lib.types.str;
          default = "2Gi";
          description = "Size of the volume holding the git repository and the SQLite file.";
        };
        storageClass = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = "StorageClass for the volume; null uses the cluster default.";
        };
      };

      mirror = lib.mkOption {
        default = null;
        description = ''
          Push every change to a git remote over SSH, as an off-site copy. Push-only:
          the wiki stays the source of truth. Null turns it off.
        '';
        type = lib.types.nullOr (lib.types.submodule {
          options.url = lib.mkOption {
            type = lib.types.str;
            example = "git@github.com:example/wiki.git";
            description = "SSH URL of the remote, with write access for the deploy key.";
          };
          options.deployKeySecret = clib.mkSecretOption {
            key = "id_ed25519";
            holds = "the deploy key's private half";
            description = "Secret in the wiki's namespace holding the SSH deploy key.";
          };
        });
      };

      resources = lib.mkOption {
        type = lib.types.attrs;
        default = {
          requests = { cpu = "50m"; memory = "128Mi"; };
          limits.memory = "256Mi";
        };
        description = "The wiki container's resources.";
      };
    };

    config = {
      src = ./.;
      workspace.module = ./workspace.nix;
      services.broker = {
        enable = true;
        env = lib.mkIf config.server.enable {
          OTTERWIKI_URL = "http://otterwiki.${config.namespace}.svc.cluster.local:8080";
          OTTERWIKI_PUBLIC_URL = lib.optionalString (config.host != "") "https://${config.host}";
          OTTERWIKI_USER_HEADER = config.headers.user;
          OTTERWIKI_EMAIL_HEADER = config.headers.email;
          OTTERWIKI_BOT_USER = config.botUser;
        };
      };

      skills."otterwiki.md" = ./skills/otterwiki.md;
      skills."otterwiki-designs.md" = ./skills/otterwiki-designs.md;

      # A deployment may tighten these, never loosen them.
      permissions = {
        # Changes need the owner's untainted private conversation unless a rule says otherwise.
        defaultRequires = lib.mkDefault [ "untainted" ];
        capabilities = let api = "/-/api/v1"; in {
          read = {
            description = "Search, list and read wiki pages and their history, or clone and pull it with git.";
            tools = [ "wiki_search" "wiki_list" "wiki_read" "wiki_history" "wiki_changes" ];
            match = [
              { method = "GET"; path = "${api}/**"; }
              { kind = "git"; method = "GET"; }
              { kind = "git"; git.service = "upload-pack"; }
            ];
          };
          write = {
            description = "Create or replace a wiki page, or add an attachment to one.";
            tools = [ "wiki_write" ];
            match = [ { method = "PUT"; path = "${api}/pages/**"; } ];
          };
          rename = {
            description = "Move a wiki page to a new path.";
            tools = [ "wiki_rename" ];
            match = [ { method = "POST"; path = "${api}/pages/**/rename"; } ];
          };
          delete = {
            description = "Delete a wiki page (it stays in history).";
            tools = [ "wiki_delete" ];
            match = [ { method = "DELETE"; path = "${api}/pages/**"; } ];
          };
          push = {
            description = "Push commits to the wiki with git, which can change many pages at once.";
            match = [ { kind = "git"; method = "POST"; git.service = "receive-pack"; } ];
          };
        };
        rules = {
          read = lib.mkDefault { effect = "allow"; requires = [ ]; };
          write = lib.mkDefault "allow";
          rename = lib.mkDefault "ask";
          delete = lib.mkDefault "ask";
          push = lib.mkDefault "ask";
        };
      };
    };
  };
}
