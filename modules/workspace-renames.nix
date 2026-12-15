# TODO(remove next release): the scooter.sandbox* options, renamed to workspace.
{ lib, ... }:

let
  rename = from: to: lib.mkRenamedOptionModule ([ "scooter" ] ++ from) ([ "scooter" ] ++ to);
in
{
  imports = [
    (rename [ "sandboxImage" ] [ "workspace" "image" ])
    (rename [ "sandboxRuntimeClass" ] [ "workspace" "runtimeClass" ])
    (rename [ "sandboxUserNamespace" ] [ "workspace" "userNamespace" ])
    (rename [ "allowUnconfinedSandbox" ] [ "workspace" "allowUnconfined" ])
    (rename [ "sandboxGpuResource" ] [ "workspace" "gpuResource" ])
    (rename [ "sandboxSizes" ] [ "workspace" "sizes" ])
    (rename [ "sandboxResources" ] [ "workspace" "resources" ])
    (rename [ "sandboxUpdatePolicy" ] [ "workspace" "updatePolicy" ])
    (rename [ "sandbox" "volumes" "workspace" ] [ "workspace" "volumes" "workspace" ])
    (rename [ "sandbox" "volumes" "overlay" ] [ "workspace" "volumes" "overlay" ])
    (rename [ "deployTools" "sandboxManifestOverlay" ] [ "deployTools" "workspaceManifestOverlay" ])
    (rename [ "auth" "sandboxSessionCheckUrl" ] [ "auth" "workspaceSessionCheckUrl" ])
    (rename [ "ingress" "sandboxDomain" ] [ "ingress" "workspaceDomain" ])
    (rename [ "ingress" "sandboxAnnotations" ] [ "ingress" "workspaceAnnotations" ])
    (rename [ "ingress" "sandboxTlsSecretName" ] [ "ingress" "workspaceTlsSecretName" ])
    (rename [ "networkPolicy" "sandboxExtraIngress" ] [ "networkPolicy" "workspaceExtraIngress" ])
    (rename [ "conversationController" "sandboxRetentionSeconds" ] [ "conversationController" "workspaceRetentionSeconds" ])
  ];
}
