# scooter-notify: let workspace scripts wake the agent with an event.

usage() {
  cat >&2 <<'USAGE'
usage: scooter-notify [--topic sandbox.<name>] [--resource sandbox:<what>] [--dedupe KEY] TEXT
  The first line of TEXT is the title, the rest the body; "-" reads TEXT from stdin.
USAGE
  exit 2
}

topic="sandbox.notify"
resource=""
dedupe=""
while [ $# -gt 0 ]; do
  case "$1" in
    --topic) topic="${2:?--topic needs a value}"; shift 2 ;;
    --resource) resource="${2:?--resource needs a value}"; shift 2 ;;
    --dedupe) dedupe="${2:?--dedupe needs a value}"; shift 2 ;;
    -h | --help) usage ;;
    --) shift; break ;;
    -?*) echo "scooter-notify: unknown option $1" >&2; usage ;;
    *) break ;;
  esac
done
[ $# -eq 1 ] || usage
text="$1"
[ "$text" = "-" ] && text="$(cat)"
case "$topic" in
  sandbox.*) ;;
  *) echo "scooter-notify: --topic must start with \"sandbox.\"" >&2; exit 2 ;;
esac
case "$resource" in
  "" | sandbox:*) ;;
  *) echo "scooter-notify: --resource must start with \"sandbox:\"" >&2; exit 2 ;;
esac

# Services only see the self-access settings on PID 1's environment.
pid1() { tr '\0' '\n' < /proc/1/environ 2>/dev/null | sed -n "s/^$1=//p" | head -1 || true; }
url="${SCOOTER_SELF_URL:-$(pid1 SCOOTER_SELF_URL)}"
token_path="${SCOOTER_SELF_TOKEN_PATH:-$(pid1 SCOOTER_SELF_TOKEN_PATH)}"
conversation="${CONVERSATION_ID:-$(pid1 CONVERSATION_ID)}"
if [ -z "$url" ] || [ -z "$conversation" ] || [ ! -r "$token_path" ]; then
  echo "scooter-notify: this workspace has no self-access (SCOOTER_SELF_URL, its token, CONVERSATION_ID)" >&2
  exit 1
fi

title="$(printf '%s\n' "$text" | head -n 1)"
body="$(printf '%s\n' "$text" | tail -n +2)"
payload="$(jq -n --arg topic "$topic" --arg title "$title" --arg body "$body" \
  --arg resource "$resource" --arg dedupe "$dedupe" \
  '{topic: $topic, title: $title, body: $body}
   + (if $resource != "" then {resource: $resource} else {} end)
   + (if $dedupe != "" then {dedupe_key: $dedupe} else {} end)')"

response="$(curl -sS -w '\n%{http_code}' -X POST \
  -H "authorization: Bearer $(cat "$token_path")" \
  -H 'content-type: application/json' \
  --data "$payload" \
  "${url%/}/conversations/$conversation/notifications")" || exit 1
status="${response##*$'\n'}"
if [ "$status" != "202" ]; then
  echo "scooter-notify: HTTP $status: ${response%$'\n'*}" >&2
  exit 1
fi
