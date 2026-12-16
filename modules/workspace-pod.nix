# The seams a contrib reaches the per-conversation workspace pod through. Both
# renderers of the pod (modules/conversation.nix and the agent-host provisioner,
# via the manifest-overlay ConfigMap) read these same options, so they cannot
# disagree about what a contrib added.
{ lib, ... }:

let
  inherit (lib) mkOption types literalExpression;
  gitIdentityGuard = import ./git-identity-env-guard.nix { inherit lib; };
in
{
  # TODO(remove next release): the old scooter.sandboxPod name.
  imports = map (o: lib.mkRenamedOptionModule [ "scooter" "sandboxPod" o ] [ "scooter" "workspace" "pod" o ])
    [ "extraEnv" "extraVolumes" "extraVolumeMounts" ];

  options.scooter.workspace.pod = {
    extraEnv = mkOption {
      type = types.listOf (types.attrsOf types.anything);
      default = [ ];
      example = literalExpression ''[ { name = "AWS_ACCOUNTS_FILE"; value = "/etc/scooter/aws/accounts.json"; } ]'';
      description = ''
        Extra env entries on the workspace container. A contrib must own its prefix:
        a name declared twice is not an error and k8s silently keeps the last.

        Merged UNDER the consumer's deployTools.workspaceManifestOverlay, so a
        deployment can still override a contrib's value by name
        (session/workspaceOverlay.ts merges env strategically).

        GIT_AUTHOR_* / GIT_COMMITTER_* are rejected: they would override the
        commit identity the workspace reads from the broker.
      '';
      apply = gitIdentityGuard "scooter.workspace.pod.extraEnv";
    };
    extraVolumes = mkOption {
      type = types.listOf (types.attrsOf types.anything);
      default = [ ];
      description = "Extra volumes on the workspace pod (a contrib's ConfigMap mount).";
    };
    extraVolumeMounts = mkOption {
      type = types.listOf (types.attrsOf types.anything);
      default = [ ];
      description = "Extra volumeMounts on the workspace container, paired with extraVolumes.";
    };
  };
}
