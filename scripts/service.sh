#!/data/data/com.termux/files/usr/bin/bash
set -Eeuo pipefail
umask 077

[[ $(id -u) != 0 ]] || { echo 'MiniCloud services run as the Termux user'; exit 1; }
case "${1:-}" in
  dashboard|webhook|worker) service=$1 ;;
  *) echo 'Usage: service.sh dashboard|webhook|worker'; exit 1 ;;
esac

MINICLOUD_SOURCE="${MINICLOUD_SOURCE:-$(cd -- "$(dirname -- "$0")/.." && pwd)}"
export MINICLOUD_BASE="${MINICLOUD_BASE:-$HOME/phonecel}"
ENVFILE="$MINICLOUD_BASE/secrets/minicloud.env"

if [[ -f "$ENVFILE" ]]; then
  exec node --env-file="$ENVFILE" "$MINICLOUD_SOURCE/scripts/$service.js"
fi
exec node "$MINICLOUD_SOURCE/scripts/$service.js"
