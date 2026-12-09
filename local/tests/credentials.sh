#!/usr/bin/env bash
# The sourced script reads the globals set here and sets `value` and `err`.
# shellcheck disable=SC2034,SC2154
# The command timeout and `refresh` (command, `login`, command) against a stub kubectl.
# Flake check `local-credentials`: credentials.sh <scooter-local.sh>.
set -euo pipefail
script="$1"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/secrets"
export STUB="$work"

# A kubectl that keeps Secrets as JSON files and records rollouts.
# The build sandbox has no /usr/bin/env.
printf '#!%s\n' "$BASH" > "$work/bin/kubectl"
cat >> "$work/bin/kubectl" <<'STUB'
set -euo pipefail
[ "$1" = -n ] && shift 2
f() { echo "$STUB/secrets/$1.json"; }
case "$1 $2" in
  "get secret") [ -e "$(f "$3")" ] || exit 1; [ "${4:-}" = -o ] && cat "$(f "$3")"; exit 0 ;;
  "get deploy") echo '{"items":[{"metadata":{"name":"agent-broker"},"spec":{"template":{"spec":{"containers":[{"envFrom":[{"secretRef":{"name":"env-tokens"}}]}]}}}}]}' ;;
  "patch secret") new=$(jq -s '.[0] * .[1]' "$(f "$3")" "$7"); [ "$new" = "$(cat "$(f "$3")")" ] && { echo "secret/$3 patched (no change)"; exit 0; }
    echo "$new" > "$(f "$3")"; echo "secret/$3 patched" ;;
  "create secret") k=${5#--from-file=}; jq -n --arg k "${k%%=*}" --arg v "$(base64 < "${k#*=}" | tr -d '\n')" '{data: {($k): $v}}' > "$(f "$4")"; echo "secret/$4 created" ;;
  "rollout restart") echo "$3" >> "$STUB/restarts" ;;
  *) echo "stub kubectl: unexpected $*" >&2; exit 2 ;;
esac
STUB
chmod +x "$work/bin/kubectl"
export PATH="$work/bin:$PATH"

fail() { echo "FAIL: $*" >&2; exit 1; }
secret_value() { jq -r --arg k "$2" '.data[$k]' "$work/secrets/$1.json" | base64 -d; }

# shellcheck disable=SC1090
source <(grep -v '^main "\$@"$' "$script")
set +e +u
NAMESPACE=scooter
STATE="$work/state"
CREDENTIAL_TIMEOUT=1
LOGIN_TIMEOUT=5
CREDENTIALS="$work/credentials.json"
# The login "signs in": it makes the command print a new token.
cat > "$CREDENTIALS" <<JSON
{
  "slow": {"token": {"command": "sleep 30; echo late"}},
  "sso-tokens": {
    "session": {"command": "cat $work/session", "login": "echo fresh > $work/session", "fix": "sso login"},
    "other": {"command": "echo keep"}
  },
  "env-tokens": {"token": {"command": "echo v2"}}
}
JSON

echo "--- a hung command times out"
dir=$(mktemp -d)
start=$SECONDS
read_credential slow token "$dir"
[ $((SECONDS - start)) -lt 10 ] || fail "the command ran $((SECONDS - start))s"
[ "$err" = "the command timed out after 1s" ] || fail "err is '$err'"
[ -z "$value" ] || fail "value is '$value'"

echo "--- a failing command reports its last stderr line"
echo '{"x": {"y": {"command": "echo boom >&2; exit 3"}}}' > "$work/c2.json"
CREDENTIALS="$work/c2.json" read_credential x y "$dir"
[ "$err" = "the command failed: boom" ] || fail "err is '$err'"

echo "--- refresh: the command fails, so login runs, then the command again"
rm -f "$work/session"
jq -n '{data: {session: ("stale" | @base64), other: ("keep" | @base64)}}' > "$work/secrets/sso-tokens.json"
refresh_credential sso-tokens session || fail "refresh failed"
[ "$(secret_value sso-tokens session)" = fresh ] || fail "session is $(secret_value sso-tokens session)"
[ "$(secret_value sso-tokens other)" = keep ] || fail "the other key changed"
jq -e '.["sso-tokens/session"].ok' "$STATE/credentials.json" >/dev/null || fail "status not ok"

echo "--- refresh: an unchanged value runs login too"
echo fresh > "$work/session"
jq '.["sso-tokens"].session.login = "echo newer > '"$work"'/session"' "$CREDENTIALS" > "$work/c3.json"
CREDENTIALS="$work/c3.json" refresh_credential sso-tokens session || fail "refresh failed"
[ "$(secret_value sso-tokens session)" = newer ] || fail "session is $(secret_value sso-tokens session)"

echo "--- refresh: a login that does not help keeps the value and reports it"
rm -f "$work/session"
jq '.["sso-tokens"].session.login = "true"' "$CREDENTIALS" > "$work/c4.json"
if CREDENTIALS="$work/c4.json" refresh_credential sso-tokens session; then fail "refresh succeeded"; fi
[ "$(secret_value sso-tokens session)" = newer ] || fail "the value was blanked"
jq -e '.["sso-tokens/session"] | (.ok | not) and .fix == "sso login"' "$STATE/credentials.json" >/dev/null || fail "status: $(cat "$STATE/credentials.json")"

echo "--- refresh: a new Secret is created; an env-read one restarts its readers"
# As the built script runs it: errexit, and not inside a condition, where bash ignores it.
( set -euo pipefail; refresh_credential env-tokens token )
rc=$?
[ "$rc" -eq 0 ] || fail "refresh failed ($rc)"
[ "$(secret_value env-tokens token)" = v2 ] || fail "not created"
[ "$(cat "$work/restarts")" = deploy/agent-broker ] || fail "restarts: $(cat "$work/restarts")"
: > "$work/restarts"
refresh_credential env-tokens token || fail "refresh failed"
[ ! -s "$work/restarts" ] || fail "an unchanged value restarted $(cat "$work/restarts")"

echo ok
