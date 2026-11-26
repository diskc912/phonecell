#!/data/data/com.termux/files/usr/bin/bash
set -Eeuo pipefail

umask 077
BASE="${MINICLOUD_BASE:-$HOME/phonecel}"
NAME="${1:?Provide project name}"
ID="${2:?Provide release ID}"

[[ $(id -u) != 0 ]] || { echo 'Activation requires the unprivileged Termux user'; exit 1; }
[[ "$NAME" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ && ${#NAME} -le 40 ]] || exit 1
[[ "$ID" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$ ]] || exit 1

RELEASE="$BASE/releases/$NAME/$ID"
mkdir -p "$BASE/live" "$BASE/state/locks"
exec 9>"$BASE/state/locks/$NAME.lock"
flock -n 9 || { echo 'Another operation holds the project lock'; exit 1; }

[[ ! -L "$BASE/releases/$NAME" && ! -L "$RELEASE" && -f "$RELEASE/index.html" && ! -L "$RELEASE/index.html" ]] || {
  echo "Release not found"
  exit 1
}

LINK="$BASE/live/$NAME"
TMP=$(mktemp -d "$BASE/live/.${NAME}.XXXXXXXX")
trap 'rm -rf -- "$TMP"' EXIT

[[ ! -e "$LINK" || -L "$LINK" ]] || { echo 'Live path is not a symlink'; exit 1; }
ln -s -- "$RELEASE" "$TMP/site"
mv -Tf -- "$TMP/site" "$LINK"

echo "Activated: $NAME / $ID"
