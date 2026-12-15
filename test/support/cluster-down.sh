#!/usr/bin/env bash
# Tear down the local cluster created by cluster-up.sh.

set -euo pipefail
PROVIDER="${1:-k3s}"

case "$PROVIDER" in
  existing) echo "[cluster-down] existing context — nothing to tear down" ;;
  k3s)      echo "[cluster-down] TODO: k3s-uninstall.sh (or leave a shared k3s running)" ;;
  kind)     echo "[cluster-down] TODO: kind delete cluster --name scooter" ;;
  minikube) echo "[cluster-down] TODO: minikube delete -p scooter" ;;
  k3d)      echo "[cluster-down] TODO: k3d cluster delete scooter" ;;
  *) echo "unknown provider: $PROVIDER" >&2; exit 1 ;;
esac
