# scooter-local: run Scooter on this machine, in a k3d cluster, from the published
# images. Built into `nix run .#local` by local/default.nix, which fills in the
# @placeholders@. Docs: docs/tutorial/local.md.

VERSION="@version@"
# This flake's source, for the one eval `up` runs itself (the claude image tag).
FLAKE="@flake@"
# Set by scooter.lib.mkLocal: the one provider the baked configuration names.
FIXED_PROVIDER="@fixedProvider@"
MANIFESTS_CLAUDE_CODE="@manifestsClaudeCode@"
MANIFESTS_ANTHROPIC="@manifestsAnthropic@"
MANIFESTS_OLLAMA="@manifestsOllama@"
MANIFESTS_COPILOT="@manifestsCopilot@"
# Set by scooter.lib.mkLocal: scooter.local.credentials as JSON (empty for the generic app).
CREDENTIALS="@credentials@"
# A credential command that waits on a person (a browser sign-in) must not stall the sync.
CREDENTIAL_TIMEOUT="${SCOOTER_LOCAL_CREDENTIAL_TIMEOUT:-120}"
# A `login` runs only when the broker asks for a key, so someone is likely at the browser.
LOGIN_TIMEOUT="${SCOOTER_LOCAL_LOGIN_TIMEOUT:-150}"
REFRESHER_PORT="${SCOOTER_LOCAL_REFRESHER_PORT:-@refresherPort@}"
PYTHON="@python@"
REFRESHER="@refresher@"
# The agent-sandbox release the platform targets (same as test/support/cluster-up.sh).
AGENT_SANDBOX_VERSION="@agentSandboxVersion@"
# Set by scooter.lib.mkLocal for each scooter.images.<name>.local.build: a line of the
# image's ref in the render and the derivation that writes it out (n2c's copyTo).
LOCAL_IMAGES="@localImages@"
# A line per image local.build can build: its registry path in the render and its
# scooter.images name, so a missing one names the option.
BUILDABLE="@buildable@"
# The macOS builder: the flake's nixpkgs Nix. Its /nix volume is keyed on the version: a
# newer Nix fails on an older one's store ("group 'nixbld' does not exist").
NIX_VERSION="@nixVersion@"
NIX_IMAGE="nixos/nix:$NIX_VERSION"
NIX_VOLUME="scooter-local-nix-$NIX_VERSION"
# Userns needs >= 1.33; test/support/k3d-crun.sh pins the same.
K3S_IMAGE="@k3sImage@"
# crun for userns workspaces; empty when the render opts out.
CRUN_DRV="@crunDrv@"

CLUSTER="${SCOOTER_LOCAL_CLUSTER:-scooter}"
NAMESPACE="scooter"
PORT="${SCOOTER_LOCAL_PORT:-@defaultPort@}"
API_PORT="${SCOOTER_LOCAL_API_PORT:-6445}"
STATE="${SCOOTER_LOCAL_STATE:-${XDG_STATE_HOME:-$HOME/.local/state}/scooter-local}"
URL="http://localhost:${PORT}"
# Ollama as seen from inside the cluster: k3d's alias for the host.
OLLAMA_CLUSTER_HOST="${SCOOTER_LOCAL_OLLAMA_HOST:-http://host.k3d.internal:11434}"

KUBECONFIG="$STATE/kubeconfig"
export KUBECONFIG

log() { printf '[scooter-local] %s\n' "$*"; }
die() { printf '[scooter-local] error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<EOF
scooter-local ${VERSION} — Scooter on this machine (k3d + the published images)${FIXED_PROVIDER:+, provider: $FIXED_PROVIDER}

  scooter-local up         create or start the cluster and deploy; asks for a provider the first time
  scooter-local down       stop the cluster; conversations, workspaces and files are kept
  scooter-local destroy    delete the cluster and everything in it
  scooter-local status     cluster, pods, the URL and any stale credential
  scooter-local sync       refresh the Secrets in scooter.local.credentials from their sources
  scooter-local refresh S K  refresh one key now, running its \`login\` if the command alone fails
  scooter-local refresher  serve the broker's requests to refresh a key (keep it running)
  scooter-local logs [D]   follow a deployment's log (default agent-host; e.g. agent-broker)
  scooter-local config     choose the provider or credential again (then \`up\` applies it)
  scooter-local kubeconfig print the kubeconfig path, for kubectl
  scooter-local kubectl …  kubectl against the cluster, in the scooter namespace

Environment:
  SCOOTER_LOCAL_PORT       the UI port on localhost (default @defaultPort@), chosen when the cluster is created
  SCOOTER_LOCAL_USER       your user id on every request (default: your login name)
  SCOOTER_LOCAL_EMAIL      your email on every request (default: git config user.email)
  SCOOTER_LOCAL_STATE      state dir (default \$XDG_STATE_HOME/scooter-local)
  SCOOTER_LOCAL_PROVIDER   claude-code | anthropic | ollama | copilot, to skip the prompt
  CLAUDE_CODE_OAUTH_TOKEN  the \`claude setup-token\` token, to skip the prompt
  ANTHROPIC_API_KEY        the API key, to skip the prompt
  OLLAMA_MODEL             the Ollama model, to skip the prompt
  GITHUB_COPILOT_TOKEN     the GitHub token of a Copilot seat, to skip the prompt
  SCOOTER_LOCAL_CLAUDE_TAG the agent-host-claude image tag, instead of resolving it
  SCOOTER_LOCAL_K3D_ARGS   extra arguments for \`k3d cluster create\` (e.g. --agents 1)
  SCOOTER_LOCAL_CREDENTIAL_TIMEOUT  seconds a credential command may run (default 120)
  SCOOTER_LOCAL_LOGIN_TIMEOUT       seconds a credential's \`login\` may run (default 150)
  SCOOTER_LOCAL_REFRESHER_ADDR      the refresher's address (default: what host.k3d.internal reaches)
  SCOOTER_LOCAL_REFRESHER_PORT      the refresher's port (default @refresherPort@)
  SCOOTER_LOCAL_CA_BUNDLE  a full CA bundle (PEM) for the cluster's nodes, e.g. one with a
                           TLS-intercepting proxy's CA in it; used when the cluster is created
EOF
}

# --- preflight ---------------------------------------------------------------

need_docker() {
  command -v docker >/dev/null 2>&1 || die "docker is not on PATH; k3d runs the cluster in Docker (Docker Desktop, OrbStack, or the docker daemon)."
  docker info >/dev/null 2>&1 || die "docker is installed but the daemon is not reachable; start it and retry."
}

# What a fresh platform needs: 4 CPUs and 8 GB. Docker Desktop, OrbStack and colima
# run Docker in a VM whose default size (colima's is 2 CPUs / 2 GiB) is too small.
check_docker_size() {
  local info cpus mem_bytes mem_gib
  info=$(docker info --format '{{.NCPU}} {{.MemTotal}}' 2>/dev/null) || return 0
  read -r cpus mem_bytes <<<"$info"
  [[ "$cpus" =~ ^[0-9]+$ && "$mem_bytes" =~ ^[0-9]+$ ]] || return 0
  mem_gib=$(( mem_bytes / 1024 / 1024 / 1024 ))
  # 8 GB of VM memory reports a little under 8 GiB.
  if [ "$cpus" -lt 4 ] || [ "$mem_bytes" -lt $(( 7 * 1024 * 1024 * 1024 )) ]; then
    log "WARN: Docker has ${cpus} CPUs and ${mem_gib} GiB; Scooter wants at least 4 CPUs and 8 GiB, and pods stay Pending below that."
    if docker context show 2>/dev/null | grep -q colima || command -v colima >/dev/null 2>&1; then
      log "      colima: colima stop && colima start --cpu 6 --memory 16"
    else
      log "      raise the VM's CPUs and memory in Docker Desktop's or OrbStack's settings."
    fi
  fi
}

# Whether something on this machine already listens on 127.0.0.1:<port>.
port_in_use() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# The first free port after $1, for the error message.
free_port_after() {
  local p
  for p in $(seq $(( $1 + 1 )) $(( $1 + 50 ))); do
    port_in_use "$p" || { echo "$p"; return; }
  done
  echo "<port>"
}

# --- cluster -----------------------------------------------------------------

cluster_exists() { k3d cluster list -o json | jq -e --arg c "$CLUSTER" 'any(.[]; .name == $c)' >/dev/null; }
cluster_running() {
  # serversRunning counts only servers; the serverlb that publishes the API and UI
  # ports can be stopped while they run (e.g. after the Docker VM restarts).
  k3d cluster list -o json \
    | jq -e --arg c "$CLUSTER" 'any(.[]; .name == $c and .serversRunning == .serversCount and .serversRunning > 0
        and all(.nodes[]; .State.Running))' >/dev/null
}

# The nodes mount a copy under the state dir: a Docker VM (colima) shares only $HOME,
# and the host's bundle is often a symlink into /nix/store that the VM can't follow.
CA_COPY="$STATE/ca-certificates.crt"
NODE_CA=/etc/ssl/certs/ca-certificates.crt

sync_ca_bundle() {
  [ -n "${SCOOTER_LOCAL_CA_BUNDLE:-}" ] || return 0
  [ -s "$SCOOTER_LOCAL_CA_BUNDLE" ] || die "SCOOTER_LOCAL_CA_BUNDLE=$SCOOTER_LOCAL_CA_BUNDLE is not a readable, non-empty file"
  # Rewritten in place: the nodes bind-mount this inode, and a new file would not reach them.
  cat "$SCOOTER_LOCAL_CA_BUNDLE" > "$CA_COPY"
}

# An existing cluster created without the bundle can't gain the mount.
check_ca_mount() {
  [ -n "${SCOOTER_LOCAL_CA_BUNDLE:-}" ] || return 0
  docker inspect "k3d-${CLUSTER}-server-0" --format '{{range .Mounts}}{{println .Destination}}{{end}}' 2>/dev/null \
    | grep -qxF "$NODE_CA" && return 0
  log "WARN: cluster '$CLUSTER' was created without SCOOTER_LOCAL_CA_BUNDLE, so image pulls don't trust it;"
  log "      \`scooter-local destroy\` and \`up\` again to apply it (this deletes every conversation)."
}

CRUN_NODE=/usr/local/bin/crun

# Sets crun_mounts; a Mac wraps crun inside the builder volume.
crun_setup() {
  [ -n "$CRUN_DRV" ] || return 0
  command -v nix-store >/dev/null 2>&1 || die "nix is not on PATH, and the cluster's crun needs it."
  local out
  if [ "$(uname -s)" = Linux ]; then
    out=$(nix-store --realise "$CRUN_DRV") || die "building crun failed"
    crun_mounts=(-v "/nix/store:/nix/store:ro@server:*;agent:*"
      -v "$(readlink -f "$out/bin/crun"):$CRUN_NODE:ro@server:*;agent:*")
    return
  fi
  log "building crun in Docker..."
  # shellcheck disable=SC2046
  nix-store --export $(nix-store --query --requisites "$CRUN_DRV") > "$STATE/crun-drvs.nar" \
    || die "exporting crun's derivation failed"
  # shellcheck disable=SC2016
  out=$(docker run --rm -v "$NIX_VOLUME:/nix" -v "$STATE:/work" "$NIX_IMAGE" sh -ec '
    nix-store --import < /work/crun-drvs.nar >/dev/null
    nix-store --realise "$1"' sh "$CRUN_DRV") || die "building crun in Docker failed; the output above says why."
  rm -f "$STATE/crun-drvs.nar"
  printf '#!/bin/sh\nexec %s/bin/crun "$@"\n' "$out" > "$STATE/crun"
  chmod 755 "$STATE/crun"
  crun_mounts=(-v "$NIX_VOLUME:/nix:ro@server:*;agent:*" -v "$STATE/crun:$CRUN_NODE:ro@server:*;agent:*")
}

# Clusters made before confinement have no crun.
check_crun() {
  [ -n "$CRUN_DRV" ] || return 0
  docker inspect "k3d-${CLUSTER}-server-0" --format '{{range .Mounts}}{{println .Destination}}{{end}}' 2>/dev/null \
    | grep -qxF "$CRUN_NODE" \
    || die "cluster '$CLUSTER' predates confined workspaces (its node has no crun); \`scooter-local destroy\` and \`up\` again to recreate it (this deletes every conversation)."
  local _
  for _ in $(seq 1 60); do
    kubectl get runtimeclass crun >/dev/null 2>&1 && return
    sleep 2
  done
  die "k3s did not register the crun RuntimeClass; \`docker exec k3d-${CLUSTER}-server-0 crun --version\` shows whether the node can run it."
}

cluster_up() {
  mkdir -p "$STATE/assets"
  sync_ca_bundle
  local ca_mount=() crun_mounts=()
  [ -z "${SCOOTER_LOCAL_CA_BUNDLE:-}" ] || ca_mount=(-v "$CA_COPY:$NODE_CA@server:*;agent:*")
  if cluster_exists; then
    check_ca_mount
    if cluster_running; then
      log "cluster '$CLUSTER' is running"
    else
      log "starting cluster '$CLUSTER'..."
      k3d cluster start "$CLUSTER"
    fi
  else
    if port_in_use "$PORT"; then
      die "port ${PORT} on 127.0.0.1 is taken by another program; choose another, e.g. SCOOTER_LOCAL_PORT=$(free_port_after "$PORT") scooter-local up (or \`port\` in mkLocal / services.scooter-local)."
    fi
    crun_setup
    log "creating cluster '$CLUSTER' (http://localhost:${PORT} -> the cluster's ingress)..."
    # SCOOTER_LOCAL_K3D_ARGS is word-split on purpose: it is a list of arguments.
    # shellcheck disable=SC2086
    k3d cluster create "$CLUSTER" \
      --image "$K3S_IMAGE" \
      "${crun_mounts[@]}" \
      --api-port "127.0.0.1:${API_PORT}" \
      -p "127.0.0.1:${PORT}:80@loadbalancer" \
      -v "$STATE/assets:/var/lib/scooter/assets@server:0" \
      "${ca_mount[@]}" \
      --wait --timeout 300s \
      ${SCOOTER_LOCAL_K3D_ARGS:-}
  fi
  k3d kubeconfig get "$CLUSTER" > "$KUBECONFIG"
  chmod 600 "$KUBECONFIG"
  wait_for_node
  check_crun
}

wait_for_node() {
  log "waiting for the node..."
  for _ in $(seq 1 90); do
    if kubectl get nodes 2>/dev/null | grep -q ' Ready '; then return; fi
    sleep 2
  done
  die "the cluster's node did not become Ready; \`k3d cluster list\` and \`docker ps\` show its state."
}

install_controller() {
  if kubectl get crd sandboxes.agents.x-k8s.io >/dev/null 2>&1; then
    log "agent-sandbox controller is installed"
    return
  fi
  log "installing the agent-sandbox controller ${AGENT_SANDBOX_VERSION}..."
  local base="https://github.com/kubernetes-sigs/agent-sandbox/releases/download/${AGENT_SANDBOX_VERSION}"
  kubectl apply -f "${base}/sandbox.yaml"
  kubectl apply -f "${base}/extensions.yaml"
  kubectl wait --for=condition=Available deploy --all -n agent-sandbox-system --timeout=300s
}

# k3s installs Traefik (and its CRDs) with a Helm job a little after the node is
# Ready; the identity Middleware cannot be applied before the CRD exists.
wait_for_traefik_crd() {
  grep -q '^kind: Middleware' "$1" || return 0
  # Polled rather than `kubectl wait`: a CRD created a moment ago has no
  # status.conditions yet, and `kubectl wait` errors out instead of waiting.
  for _ in $(seq 1 120); do
    [ "$(kubectl get crd middlewares.traefik.io -o jsonpath='{.status.conditions[?(@.type=="Established")].status}' 2>/dev/null)" = True ] && return
    sleep 2
  done
  die "k3s's Traefik did not install its CRDs; \`kubectl -n kube-system get pods\` shows the helm-install-traefik job."
}

# --- identity ----------------------------------------------------------------

# The one user the ingress stamps on every request: remembered, so a GUI launch
# without the variable keeps the same identity (and the same conversations).
local_user() {
  local value="${SCOOTER_LOCAL_USER:-}"
  if [ -z "$value" ] && [ -s "$STATE/user" ]; then value=$(cat "$STATE/user"); fi
  [ -n "$value" ] || value=$(id -un)
  [[ "$value" =~ ^[A-Za-z0-9._@+-]+$ ]] || die "user '$value' has characters outside [A-Za-z0-9._@+-]; set SCOOTER_LOCAL_USER"
  echo "$value" > "$STATE/user"
  echo "$value"
}

local_email() {
  local value="${SCOOTER_LOCAL_EMAIL:-}"
  if [ -z "$value" ] && [ -f "$STATE/email" ]; then value=$(cat "$STATE/email"); fi
  if [ -z "$value" ] && command -v git >/dev/null 2>&1; then value=$(git config --global user.email 2>/dev/null || true); fi
  [ -z "$value" ] || [[ "$value" =~ ^[A-Za-z0-9._@+-]+$ ]] || die "email '$value' has characters outside [A-Za-z0-9._@+-]; set SCOOTER_LOCAL_EMAIL"
  echo "$value" > "$STATE/email"
  echo "$value"
}

# --- provider ----------------------------------------------------------------

provider_file="$STATE/provider"

current_provider() {
  if [ -n "$FIXED_PROVIDER" ]; then
    echo "$FIXED_PROVIDER"
  elif [ -n "${SCOOTER_LOCAL_PROVIDER:-}" ]; then
    echo "$SCOOTER_LOCAL_PROVIDER"
  elif [ -s "$provider_file" ]; then
    cat "$provider_file"
  fi
}

# Prompt on the terminal; refuses to guess when there is none.
ask() {
  local prompt="$1" var="$2" silent="${3:-}"
  [ -t 0 ] || die "$prompt — no terminal to ask on; set the environment variable instead (see \`scooter-local help\`)."
  if [ -n "$silent" ]; then
    read -r -s -p "$prompt" "${var?}" </dev/tty; echo
  else
    read -r -p "$prompt" "${var?}" </dev/tty
  fi
}

choose_provider() {
  local choice
  if [ -n "$FIXED_PROVIDER" ]; then
    choice="$FIXED_PROVIDER"
  elif [ -n "${SCOOTER_LOCAL_PROVIDER:-}" ]; then
    choice="$SCOOTER_LOCAL_PROVIDER"
  else
    cat <<EOF

Which model provider should the agent use?

  1) Claude subscription (claude-code)   needs a token from \`claude setup-token\`
  2) Anthropic API key                   needs a key from console.anthropic.com
  3) Ollama on this machine              needs \`ollama serve\` with a model pulled
  4) GitHub Copilot seat (copilot)       needs a GitHub token of a user with Copilot

EOF
    ask "Provider [1/2/3/4]: " choice
    case "$choice" in
      1|claude-code) choice=claude-code ;;
      2|anthropic) choice=anthropic ;;
      3|ollama) choice=ollama ;;
      4|copilot) choice=copilot ;;
      *) die "unknown choice '$choice'" ;;
    esac
  fi
  case "$choice" in claude-code|anthropic|ollama|copilot) ;; *) die "unknown provider '$choice' (claude-code, anthropic, ollama or copilot)" ;; esac
  mkdir -p "$STATE"
  echo "$choice" > "$provider_file"
  log "provider: $choice"
}

secret_exists() { kubectl -n "$NAMESPACE" get secret "$1" >/dev/null 2>&1; }

# The baked render for a provider.
render_source() {
  case "$1" in
    claude-code) echo "$MANIFESTS_CLAUDE_CODE" ;;
    anthropic) echo "$MANIFESTS_ANTHROPIC" ;;
    ollama) echo "$MANIFESTS_OLLAMA" ;;
    copilot) echo "$MANIFESTS_COPILOT" ;;
  esac
}
# Whether the render still carries a placeholder; a configuration that set the value
# itself (scooter.local.ollama.model, scooter.local.agentHostClaudeTag) has none.
render_has() { grep -q -- "$2" "$(render_source "$1")"; }

# `kubectl create secret` from a literal, replacing an existing one.
put_secret() {
  local name="$1" key="$2" value="$3"
  kubectl -n "$NAMESPACE" create secret generic "$name" --from-literal="$key=$value" \
    --dry-run=client -o yaml | kubectl apply -f - >/dev/null
}

# The provider's credential: asked once, kept only in the cluster. `force` re-asks.
ensure_provider_secret() {
  local provider="$1" force="${2:-}" value
  case "$provider" in
    claude-code)
      if [ -z "$force" ] && [ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] && secret_exists agent-claude-code-token; then return; fi
      value="${CLAUDE_CODE_OAUTH_TOKEN:-}"
      if [ -z "$value" ]; then
        echo
        echo "Run \`claude setup-token\` in another terminal and paste the sk-ant-oat01-... token it prints."
        ask "Token: " value silent
      fi
      case "$value" in sk-ant-oat01-*) ;; *) die "that does not look like a \`claude setup-token\` token (sk-ant-oat01-...)" ;; esac
      put_secret agent-claude-code-token token "$value"
      ;;
    anthropic)
      if [ -z "$force" ] && [ -z "${ANTHROPIC_API_KEY:-}" ] && secret_exists agent-anthropic-key; then return; fi
      value="${ANTHROPIC_API_KEY:-}"
      [ -n "$value" ] || ask "Anthropic API key: " value silent
      [ -n "$value" ] || die "no API key given"
      put_secret agent-anthropic-key api-key "$value"
      ;;
    ollama)
      render_has ollama '@OLLAMA_MODEL@' || return 0
      if [ -z "$force" ] && [ -z "${OLLAMA_MODEL:-}" ] && [ -s "$STATE/ollama-model" ]; then return; fi
      value="${OLLAMA_MODEL:-}"
      if [ -z "$value" ]; then
        echo
        if curl -fsS --max-time 3 http://localhost:11434/api/tags >/dev/null 2>&1; then
          echo "Models on the local Ollama:"
          curl -fsS http://localhost:11434/api/tags | jq -r '.models[].name' | sed 's/^/  /'
        else
          echo "Ollama is not answering on localhost:11434; the agent needs it running (\`ollama serve\`) when it works."
        fi
        ask "Model (e.g. qwen2.5-coder:7b): " value
      fi
      [[ "$value" =~ ^[A-Za-z0-9._:/-]+$ ]] || die "model id '$value' has characters outside [A-Za-z0-9._:/-]"
      echo "$value" > "$STATE/ollama-model"
      ;;
    copilot)
      if [ -z "$force" ] && [ -z "${GITHUB_COPILOT_TOKEN:-}" ] && secret_exists agent-copilot-token; then return; fi
      value="${GITHUB_COPILOT_TOKEN:-}"
      if [ -z "$value" ]; then
        echo
        echo "Paste a GitHub token of a user with a Copilot seat: \`gh auth token\` prints the"
        echo "gh CLI's, or make a fine-grained token at github.com/settings/tokens. goose"
        echo "exchanges it for a Copilot API token; it is kept only in the cluster."
        ask "Token: " value silent
      fi
      [ -n "$value" ] || die "no token given"
      case "$value" in gh[a-z]_*|github_pat_*) ;; *) die "that does not look like a GitHub token (gho_…, ghp_…, ghu_… or github_pat_…)" ;; esac
      put_secret agent-copilot-token token "$value"
      ;;
  esac
}

# --- render ------------------------------------------------------------------

# The agent-host-claude image is unfree, so its content tag is not in the render;
# resolve it as the deploy docs do (#824), once per flake revision.
claude_tag() {
  if [ -n "${SCOOTER_LOCAL_CLAUDE_TAG:-}" ]; then echo "$SCOOTER_LOCAL_CLAUDE_TAG"; return; fi
  local cache
  cache="$STATE/claude-tag.$(basename "$FLAKE" | cut -c1-12)"
  if [ -s "$cache" ]; then cat "$cache"; return; fi
  command -v nix >/dev/null 2>&1 || die "nix is not on PATH, and resolving the agent-host-claude tag needs it; or set SCOOTER_LOCAL_CLAUDE_TAG."
  log "resolving the agent-host-claude image tag (a one-time nix eval; a minute or two)..." >&2
  local out tag
  out=$(NIXPKGS_ALLOW_UNFREE=1 nix eval --impure --raw \
    "path:${FLAKE}#packages.x86_64-linux.agent-host-image-claude.outPath") \
    || die "could not evaluate the agent-host-claude image; set SCOOTER_LOCAL_CLAUDE_TAG to a published tag (e.g. latest)."
  tag=$(basename "$out" | cut -c1-12)
  echo "$tag" > "$cache"
  echo "$tag"
}

# Substitutes the placeholders; a value may not contain the sed delimiter.
subst() {
  local value="$2"
  case "$value" in *'|'*) die "value for $1 contains '|'" ;; esac
  sed "s|$1|$value|g"
}

render() {
  local provider="$1" out="$STATE/rendered.yaml"
  case "$provider" in
    claude-code)
      if render_has claude-code '@AGENT_HOST_CLAUDE_TAG@'; then
        local tag; tag=$(claude_tag)
        subst '@AGENT_HOST_CLAUDE_TAG@' "$tag" < "$MANIFESTS_CLAUDE_CODE" > "$out"
      else
        cp "$MANIFESTS_CLAUDE_CODE" "$out"
      fi
      ;;
    anthropic)
      cp "$MANIFESTS_ANTHROPIC" "$out"
      ;;
    ollama)
      local model=""
      if render_has ollama '@OLLAMA_MODEL@'; then model="${OLLAMA_MODEL:-$(cat "$STATE/ollama-model")}"; fi
      subst '@OLLAMA_HOST@' "$OLLAMA_CLUSTER_HOST" < "$MANIFESTS_OLLAMA" \
        | subst '@OLLAMA_MODEL@' "$model" > "$out"
      ;;
    copilot)
      cp "$MANIFESTS_COPILOT" "$out"
      ;;
  esac
  # The identity placeholders, in every render that still carries them.
  local user email
  user=$(local_user); email=$(local_email)
  subst '@LOCAL_USER@' "$user" < "$out" | subst '@LOCAL_EMAIL@' "$email" > "$out.tmp"
  mv "$out.tmp" "$out"
  chmod 644 "$out"
  echo "$out"
}

# Every ghcr image the render names must be published, or pods would sit in
# ImagePullBackOff; checked before apply, the way the deploy docs do. `value:`
# too: the workspace image reaches the agent-host as WORKSPACE_IMAGE, not as a container.
check_images() {
  local manifests="$1" missing=0 ref repo tag token name build=()
  while read -r ref; do
    repo="${ref#ghcr.io/}"; repo="${repo%%:*}"
    tag="${ref##*:}"
    token=$(curl -fsS --max-time 20 "https://ghcr.io/token?scope=repository:${repo}:pull" | jq -r .token) || token=""
    if [ -z "$token" ]; then
      log "WARN: could not reach ghcr.io to check ${ref}; applying anyway"
      continue
    fi
    if ! curl -fsSI --max-time 20 -o /dev/null -H "Authorization: Bearer $token" \
        -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' \
        "https://ghcr.io/v2/${repo}/manifests/${tag}"; then
      log "MISSING: ${ref}"
      missing=1
      name=$(awk -v r="${ref%:*}" '$1 == r { print $2 }' <<< "$BUILDABLE")
      [ -n "$name" ] && build+=("$name")
    fi
  done < <(grep -oE "(image|value): *['\"]?ghcr\.io/[^'\" ]+" "$manifests" | sed -E "s/^(image|value): *['\"]?//" | sort -u)
  if [ "$missing" = 1 ] && [ ${#build[@]} -gt 0 ]; then
    log "to build them on this machine instead, add to your scooter.lib.mkLocal module"
    log "(docs/tutorial/deploying/local.md, \"Images of your own\"):"
    for name in "${build[@]}"; do log "  scooter.images.${name}.local.build = true;"; done
  fi
  if [ "$missing" = 1 ]; then
    die "some images are not published for this revision (a commit CI has not published, e.g. a branch). Run scooter-local from main or a release (nix run github:chadac-me/scooter#local), or set SCOOTER_LOCAL_CLAUDE_TAG for the claude image alone."
  fi
}

# --- locally built images (scooter.images.<name>.local.build) ---------------------

# A tar per image and tag. Under $STATE, which is under $HOME by default: on macOS the
# Docker VM (colima, Docker Desktop) only shares $HOME with containers.
image_tar() { local ref="$1" name="${1%:*}"; echo "$STATE/images/${name##*/}-${ref##*:}.tar"; }

# Every builder volume, the unversioned one from before included.
nix_volumes() { docker volume ls -q | grep -E '^scooter-local-nix(-[0-9a-z.]+)?$' || true; }

# A Mac has no Linux builder: a nixos/nix container ($NIX_IMAGE) in the Docker VM builds
# the exported derivations instead, keeping its /nix in a volume ($NIX_VOLUME).
build_images() {
  [ -n "$LOCAL_IMAGES" ] || return 0
  local ref drv todo=() keep=()
  while read -r ref drv; do
    keep+=("$(image_tar "$ref")")
    [ -s "$(image_tar "$ref")" ] || todo+=("$ref" "$drv")
  done <<< "$LOCAL_IMAGES"
  mkdir -p "$STATE/images"
  # Drop the tars of earlier tags.
  local f; for f in "$STATE"/images/*.tar; do
    [ -e "$f" ] && [[ " ${keep[*]} " != *" $f "* ]] && rm -f "$f"
  done
  [ ${#todo[@]} -gt 0 ] || return 0
  command -v nix-store >/dev/null 2>&1 || die "nix is not on PATH, and building images (local.build) needs it."
  local i
  if [ "$(uname -s)" = Linux ]; then
    for ((i = 0; i < ${#todo[@]}; i += 2)); do
      ref=${todo[i]}; drv=${todo[i+1]}
      log "building ${ref} (the first build takes several minutes)..."
      local copy_to; copy_to=$(nix-store --realise "$drv") || die "building ${ref} failed"
      "$copy_to/bin/copy-to" "docker-archive:$(image_tar "$ref").tmp:$ref" >/dev/null || die "exporting ${ref} failed"
      mv "$(image_tar "$ref").tmp" "$(image_tar "$ref")"
    done
  else
    local drvs=() args=()
    for ((i = 0; i < ${#todo[@]}; i += 2)); do
      drvs+=("${todo[i+1]}")
      args+=("${todo[i+1]}" "$(basename "$(image_tar "${todo[i]}")")" "${todo[i]}")
    done
    log "building ${#drvs[@]} image(s) in Docker (the first build takes several minutes)..."
    # shellcheck disable=SC2046
    nix-store --export $(nix-store --query --requisites "${drvs[@]}") > "$STATE/images/drvs.nar" \
      || die "exporting the images' derivations failed"
    # Other Nix versions' stores: their Nix can't share this one's.
    local v; for v in $(nix_volumes); do
      [ "$v" = "$NIX_VOLUME" ] || docker volume rm "$v" >/dev/null 2>&1 || true
    done
    # shellcheck disable=SC2016
    docker run --rm -v "$NIX_VOLUME:/nix" -v "$STATE/images:/work" "$NIX_IMAGE" sh -ec '
      nix-store --import < /work/drvs.nar >/dev/null
      while [ $# -gt 0 ]; do
        out=$(nix-store --realise "$1")
        "$out/bin/copy-to" "docker-archive:/work/$2.tmp:$3" >/dev/null
        mv "/work/$2.tmp" "/work/$2"
        shift 3
      done' sh "${args[@]}" \
      || die "building the images in Docker failed; the output above says why."
    rm -f "$STATE/images/drvs.nar"
  fi
}

import_images() {
  [ -n "$LOCAL_IMAGES" ] || return 0
  local ref drv have
  have=$(docker exec "k3d-${CLUSTER}-server-0" crictl images 2>/dev/null || true)
  while read -r ref drv; do
    # crictl's own filter ignores the tag, so match the repository and tag columns.
    grep -qE "^(docker\.io/)?${ref%:*} +${ref##*:} " <<< "$have" && continue
    log "importing ${ref} into the cluster..."
    k3d image import -c "$CLUSTER" "$(image_tar "$ref")" >/dev/null || die "importing ${ref} failed"
  done <<< "$LOCAL_IMAGES"
}

# --- deploy ------------------------------------------------------------------

ensure_namespace() {
  kubectl get ns "$NAMESPACE" >/dev/null 2>&1 || kubectl create ns "$NAMESPACE" >/dev/null
}

# The conversation-token signing key: made once, never rotated by `up` (a new key
# would invalidate every live conversation token).
ensure_conv_token() {
  secret_exists agent-conv-token-secret && return
  put_secret agent-conv-token-secret secret "$(openssl rand -hex 32)"
}

# --- credentials (scooter.local.credentials) ---------------------------------

credential_field() { jq -r --arg s "$1" --arg k "$2" --arg f "$3" '.[$s][$k][$f] // empty' "$CREDENTIALS"; }

# Sets `value` and `err` from <secret>.<key>'s file or command; $3 is a private scratch dir.
read_credential() {
  local file command
  file=$(credential_field "$1" "$2" file)
  command=$(credential_field "$1" "$2" command)
  value="" err=""
  if [ -n "$file" ]; then
    if [ -r "$file" ]; then value=$(cat "$file"); else err="$file is unreadable"; fi
  elif [ -n "$command" ]; then
    if value=$(timeout -k 5 "$CREDENTIAL_TIMEOUT" bash -c "$command" 2>"$3/stderr" </dev/null); then :
    elif [ $? -eq 124 ]; then
      value="" err="the command timed out after ${CREDENTIAL_TIMEOUT}s"
    else
      value="" err="the command failed: $(tail -n 1 "$3/stderr")"
    fi
  else
    err="neither file nor command is set"
  fi
  value="${value%"${value##*[![:space:]]}"}"
  [ -n "$value" ] || [ -n "$err" ] || err="the source is empty"
}

# The status entry `scooter-local status` shows for <secret>/<key>, merged into $2 (JSON).
credential_status() {
  local fix; fix=$(credential_field "${1%%/*}" "${1#*/}" fix)
  jq --arg id "$1" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg err "$err" --arg fix "$fix" \
    '.[$id] = {ok: ($err == ""), checked: $at}
      + (if $err == "" then {} else {error: $err} end)
      + (if $fix == "" then {} else {fix: $fix} end)' <<<"$2"
}

# The Deployments that read Secret $1 as env, which a changed value reaches only on a restart.
env_readers() {
  kubectl -n "$NAMESPACE" get deploy -o json | jq -r --arg s "$1" \
    '.items[] | select([.spec.template.spec | (.containers + (.initContainers // []))[]
      | ((.env // [])[].valueFrom.secretKeyRef.name?), ((.envFrom // [])[].secretRef.name?)]
      | index($s)) | .metadata.name'
}

restart_deployments() {
  local d
  for d in $(printf '%s\n' "$@" | sort -u); do
    log "restarting $d (it reads a changed Secret as env)"
    kubectl -n "$NAMESPACE" rollout restart "deploy/$d" >/dev/null
  done
}

# A failing source keeps the key's current value, so a working token is never blanked.
# Mounted Secrets reach their pods without a restart; env-reading Deployments need one.
sync_credentials() {
  [ -s "$CREDENTIALS" ] || return 0
  local dir status secret key fix value err old out d
  local restart=()
  dir=$(mktemp -d) && chmod 700 "$dir"
  status='{}'
  while read -r secret; do
    old=$(kubectl -n "$NAMESPACE" get secret "$secret" -o json 2>/dev/null || echo '{}')
    local args=()
    while read -r key; do
      fix=$(credential_field "$secret" "$key" fix)
      read_credential "$secret" "$key" "$dir"
      if [ -z "$err" ]; then
        printf %s "$value" > "$dir/value"
      else
        jq -r --arg k "$key" '.data[$k] // empty' <<<"$old" | base64 -d > "$dir/value"
        log "WARN: $secret/$key: $err; ${fix:+run \`$fix\`; }keeping its current value" >&2
      fi
      if [ -s "$dir/value" ]; then
        mv "$dir/value" "$dir/$secret.$key"
        args+=(--from-file="$key=$dir/$secret.$key")
      fi
      status=$(credential_status "$secret/$key" "$status")
    done < <(jq -r --arg s "$secret" '.[$s] | keys[]' "$CREDENTIALS")
    [ "${#args[@]}" -gt 0 ] || continue
    # `up` rewrites the kubeconfig as it starts; a refresher reading it mid-write fails once.
    for _ in 1 2 3; do
      out=$(kubectl -n "$NAMESPACE" create secret generic "$secret" "${args[@]}" --dry-run=client -o yaml \
        | kubectl apply -f - 2>&1) && break
      out="" && sleep 3
    done
    [ -n "$out" ] || log "WARN: could not write the $secret Secret" >&2
    case "$out" in
      *unchanged*|"") ;;
      *) while read -r d; do restart+=("$d"); done < <(env_readers "$secret") ;;
    esac
  done < <(jq -r 'keys[]' "$CREDENTIALS")
  rm -rf "$dir"
  mkdir -p "$STATE" && printf '%s\n' "$status" > "$STATE/credentials.json"
  [ "${#restart[@]}" -gt 0 ] || return 0
  restart_deployments "${restart[@]}"
}

# One key, for the broker: its command; if that fails or changes nothing, its `login` and the
# command again. Only this key of the Secret is written.
refresh_credential() {
  local secret="$1" key="$2" dir old login value err status out d
  dir=$(mktemp -d) && chmod 700 "$dir"
  old=$(kubectl -n "$NAMESPACE" get secret "$secret" -o json 2>/dev/null \
    | jq -r --arg k "$key" '.data[$k] // empty' | base64 -d) || old=""
  read_credential "$secret" "$key" "$dir"
  login=$(credential_field "$secret" "$key" login)
  if [ -n "$login" ] && { [ -n "$err" ] || [ "$value" = "$old" ]; }; then
    log "$secret/$key: ${err:-the value has not changed}; running its login"
    if ! timeout -k 5 "$LOGIN_TIMEOUT" bash -c "$login" </dev/null >&2; then
      log "WARN: $secret/$key: the login failed or took over ${LOGIN_TIMEOUT}s" >&2
    fi
    read_credential "$secret" "$key" "$dir"
  fi
  if [ -z "$err" ]; then
    # Through stdin and files, never argv, where any local user could read it.
    printf %s "$value" | base64 | tr -d '\n' | jq -Rn --arg k "$key" '{data: {($k): input}}' > "$dir/patch"
    if [ -z "$old" ] && ! kubectl -n "$NAMESPACE" get secret "$secret" >/dev/null 2>&1; then
      printf %s "$value" > "$dir/value"
      out=$(kubectl -n "$NAMESPACE" create secret generic "$secret" --from-file="$key=$dir/value" 2>&1) || err="$out"
    else
      out=$(kubectl -n "$NAMESPACE" patch secret "$secret" --type merge --patch-file "$dir/patch" 2>&1) || err="$out"
    fi
  fi
  rm -rf "$dir"
  mkdir -p "$STATE"
  status=$(cat "$STATE/credentials.json" 2>/dev/null || echo '{}')
  credential_status "$secret/$key" "$status" > "$STATE/credentials.json.new" && mv "$STATE/credentials.json.new" "$STATE/credentials.json"
  if [ -n "$err" ]; then
    log "WARN: $secret/$key: $err; keeping its current value" >&2
    return 1
  fi
  if [ "$value" = "$old" ]; then
    log "$secret/$key: unchanged"
    return 0
  fi
  log "$secret/$key: updated"
  local readers=()
  while read -r d; do readers+=("$d"); done < <(env_readers "$secret")
  [ "${#readers[@]}" -eq 0 ] || restart_deployments "${readers[@]}"
}

# Where the refresher listens: the address host.k3d.internal reaches. Docker Desktop and
# colima forward it to the Mac's loopback; on Linux it is the k3d network's gateway.
refresher_addr() {
  if [ -n "${SCOOTER_LOCAL_REFRESHER_ADDR:-}" ]; then echo "$SCOOTER_LOCAL_REFRESHER_ADDR"; return; fi
  case "$(uname -s)" in
    Darwin) echo 127.0.0.1 ;;
    *) docker network inspect "k3d-$CLUSTER" -f '{{range .IPAM.Config}}{{.Gateway}} {{end}}' 2>/dev/null \
         | tr ' ' '\n' | grep -m1 -E '^[0-9.]+$' || echo 127.0.0.1 ;;
  esac
}

apply() {
  local manifests="$1"
  log "applying the platform..."
  kubectl apply -f "$manifests" >/dev/null
}

wait_ready() {
  log "waiting for the platform (the first run pulls about 1.3 GB of images)..."
  local d
  for d in $(kubectl -n "$NAMESPACE" get deploy -o name); do
    kubectl -n "$NAMESPACE" rollout status "$d" --timeout=900s >/dev/null \
      || die "$d did not become ready; \`scooter-local status\` shows the pods, \`scooter-local logs\` the agent-host."
  done
  # The UI answers through the ingress once Traefik has picked the Ingress up.
  for _ in $(seq 1 60); do
    if curl -fsS --max-time 3 -o /dev/null "$URL/"; then return; fi
    sleep 2
  done
  log "WARN: $URL is not answering yet; give Traefik a moment, then open it."
}

cmd_up() {
  need_docker
  check_docker_size
  mkdir -p "$STATE"
  build_images
  cluster_up
  import_images
  install_controller
  local provider; provider=$(current_provider)
  if [ -z "$provider" ]; then choose_provider; provider=$(current_provider); fi
  # Remembered, so `status` and a later `up` without the variable agree.
  echo "$provider" > "$provider_file"
  ensure_namespace
  ensure_conv_token
  ensure_provider_secret "$provider"
  sync_credentials
  local manifests; manifests=$(render "$provider")
  check_images "$manifests"
  wait_for_traefik_crd "$manifests"
  apply "$manifests"
  wait_ready
  cat <<EOF

  Scooter is up: ${URL}

  provider:   ${provider}
  user:       $(cat "$STATE/user")
  kubeconfig: ${KUBECONFIG}
  stop:       scooter-local down     (keeps everything)
  remove:     scooter-local destroy

EOF
}

cmd_down() {
  cluster_exists || { log "no cluster '$CLUSTER'"; return; }
  log "stopping cluster '$CLUSTER' (conversations, workspaces and files are kept)..."
  k3d cluster stop "$CLUSTER"
}

cmd_destroy() {
  if cluster_exists; then
    if [ -t 0 ] && [ -z "${SCOOTER_LOCAL_YES:-}" ]; then
      local answer
      ask "Delete cluster '$CLUSTER' and every conversation, workspace and uploaded file in it? [y/N] " answer
      case "$answer" in y|Y|yes) ;; *) log "kept"; return ;; esac
    fi
    k3d cluster delete "$CLUSTER"
  else
    log "no cluster '$CLUSTER'"
  fi
  rm -rf "$STATE"
  # The nix store local.build uses on a Mac.
  local v; for v in $(nix_volumes); do docker volume rm "$v" >/dev/null 2>&1 || true; done
  log "removed $STATE"
}

cmd_status() {
  if ! cluster_exists; then
    echo "cluster '$CLUSTER': not created (run \`scooter-local up\`)"
    return
  fi
  if ! cluster_running; then
    echo "cluster '$CLUSTER': stopped (run \`scooter-local up\`)"
    return
  fi
  echo "cluster '$CLUSTER': running — ${URL}"
  echo "provider: $(current_provider | grep . || echo '?')"
  echo
  kubectl -n "$NAMESPACE" get pods 2>/dev/null || echo "(platform not deployed)"
  if [ -s "$STATE/credentials.json" ]; then
    echo
    jq -r 'to_entries[] | "credential \(.key): " + (if .value.ok then "ok (\(.value.checked))"
      else "STALE (checked \(.value.checked)): \(.value.error)" + (if .value.fix then "; run `\(.value.fix)`" else "" end) end)' \
      "$STATE/credentials.json"
  fi
}

cmd_sync() {
  [ -s "$CREDENTIALS" ] || { log "no scooter.local.credentials in this build"; return; }
  if ! cluster_running || ! kubectl get ns "$NAMESPACE" >/dev/null 2>&1; then
    log "the platform is not up; nothing to sync"
    return
  fi
  sync_credentials
}

cmd_refresh() {
  [ $# -eq 2 ] || die "usage: scooter-local refresh <secret> <key>"
  [ -s "$CREDENTIALS" ] || die "no scooter.local.credentials in this build"
  jq -e --arg s "$1" --arg k "$2" '.[$s][$k]' "$CREDENTIALS" >/dev/null || die "no credential $1/$2 in scooter.local.credentials"
  cluster_running || die "the cluster is not running"
  refresh_credential "$1" "$2"
}

cmd_refresher() {
  [ -s "$CREDENTIALS" ] || die "no scooter.local.credentials in this build"
  [ -n "$PYTHON" ] || die "this build has no refresher"
  local addr; addr=$(refresher_addr)
  log "refresher listening on $addr:$REFRESHER_PORT for scooter.local.credentials (Ctrl-C stops it)"
  exec "$PYTHON" -I "$REFRESHER" --addr "$addr" --port "$REFRESHER_PORT" --credentials "$CREDENTIALS" -- "$0" refresh
}

cmd_logs() {
  cluster_running || die "the cluster is not running"
  local target="${1:-agent-host}"
  case "$target" in */*) ;; *) target="deploy/$target" ;; esac
  kubectl -n "$NAMESPACE" logs "$target" -f --tail=200
}

cmd_kubectl() {
  cluster_running || die "the cluster is not running"
  kubectl -n "$NAMESPACE" "$@"
}

cmd_config() {
  mkdir -p "$STATE"
  if [ -n "$FIXED_PROVIDER" ]; then
    log "provider: $FIXED_PROVIDER (set by this build's configuration)"
    echo "$FIXED_PROVIDER" > "$provider_file"
  else
    choose_provider
  fi
  if cluster_running; then
    ensure_namespace
    ensure_provider_secret "$(current_provider)" force
    log "saved; run \`scooter-local up\` to apply"
  else
    log "saved; the credential is asked for at \`scooter-local up\`"
  fi
}

main() {
  local cmd="${1:-help}"
  case "$cmd" in
    up) cmd_up ;;
    down|stop) cmd_down ;;
    destroy|delete) cmd_destroy ;;
    status) cmd_status ;;
    sync) cmd_sync ;;
    refresh) shift; cmd_refresh "$@" ;;
    refresher) cmd_refresher ;;
    logs) shift; cmd_logs "$@" ;;
    kubectl) shift; cmd_kubectl "$@" ;;
    config|configure) cmd_config ;;
    kubeconfig) echo "$KUBECONFIG" ;;
    version) echo "$VERSION" ;;
    help|-h|--help) usage ;;
    *) usage >&2; exit 2 ;;
  esac
}

main "$@"
