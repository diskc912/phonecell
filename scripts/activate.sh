#!/data/data/com.termux/files/usr/bin/bash
set -Eeuo pipefail

BASE="$HOME/phonecel"
NAME="${1:?Provide project name}"
ID="${2:?Provide release ID}"

[[ "$NAME" =~ ^[a-zA-Z0-9_-]+$ ]] || exit 1
[[ "$ID" =~ ^[a-zA-Z0-9_.-]+$ ]] || exit 1

RELEASE="$BASE/releases/$NAME/$ID"
[[ -f "$RELEASE/index.html" ]] || {
  echo "Release not found"
  exit 1
}

mkdir -p "$BASE/live"

LINK="$BASE/live/$NAME"
TMP="$BASE/live/.${NAME}.next"

rm -f "$TMP"
ln -s "$RELEASE" "$TMP"
mv -Tf "$TMP" "$LINK"

echo "Activated: $NAME / $ID"
