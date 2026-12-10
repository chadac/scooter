# gh drops every remote not on GH_HOST, so follow the clone's origin when it's a served
# host. A GH_HOST other than the deployment's default was set on purpose and wins.
if [ -z "${GH_HOST:-}" ] || [ "${GH_HOST:-}" = "${SCOOTER_GH_DEFAULT_HOST:-}" ]; then
  url=$(git remote get-url origin 2>/dev/null) || url=
  # https://[user@]host[:port]/o/r, ssh://git@host/o/r, git@host:o/r
  rest=${url#*://}
  rest=${rest#*@}
  remote_host=$(printf '%s' "${rest%%[:/]*}" | tr '[:upper:]' '[:lower:]')
  case " ${SCOOTER_GH_HOSTS:-} " in
    *" $remote_host "*) [ -n "$remote_host" ] && export GH_HOST="$remote_host" ;;
  esac
fi
exec @gh@ "$@"
