# shellcheck shell=bash
# Sourced: k3d node setup for user-namespaced workspaces.

# Userns needs Kubernetes >= 1.33; production's k3s line.
K3S_IMAGE="${K3S_IMAGE:-rancher/k3s:v1.35.4-k3s1}"

# k3d create args mounting nix crun; $1 is the repo root.
k3d_crun_args() {
  local crun
  crun=$(nix build --inputs-from "$1" --no-link --print-out-paths nixpkgs#crun) || return
  crun=$(readlink -f "$crun/bin/crun")
  printf '%s\n' \
    --image "$K3S_IMAGE" \
    -v "/nix/store:/nix/store:ro@server:*;agent:*" \
    -v "$crun:/usr/local/bin/crun:ro@server:*;agent:*"
}

# Waits for k3s to register crun found on PATH.
wait_for_crun_runtimeclass() {
  local _
  for _ in $(seq 60); do
    kubectl get runtimeclass crun >/dev/null 2>&1 && return
    sleep 2
  done
  echo "the cluster has no crun RuntimeClass, so user-namespaced workspaces cannot boot;" >&2
  echo "delete the cluster and create it again (a cluster made before crun lacks it)" >&2
  return 1
}
