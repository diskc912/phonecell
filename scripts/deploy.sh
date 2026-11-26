#!/data/data/com.termux/files/usr/bin/bash
set -Eeuo pipefail

BASE="$HOME/phonecel"

NAME="${1:?Usage: deploy.sh PROJECT GITHUB_URL [BRANCH]}"
REPO="${2:?Provide a GitHub repository URL}"
BRANCH="${3:-main}"

# Validate project name and repository
[[ "$NAME" =~ ^[a-zA-Z0-9_-]+$ ]] || {
  echo "Invalid project name"
  exit 1
}

[[ "$REPO" =~ ^https://github\.com/[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+(\.git)?$ ]] || {
  echo "Only public HTTPS GitHub repositories are supported"
  exit 1
}

mkdir -p "$BASE"/{repos,releases,logs}

WORK=$(mktemp -d "$BASE/repos/${NAME}.XXXXXX")
trap 'rm -rf "$WORK"' EXIT

echo "==> Cloning $REPO"
git clone --depth 1 --branch "$BRANCH" -- "$REPO" "$WORK"

cd "$WORK"
SHA=$(git rev-parse --short=12 HEAD)

if [[ -f package.json ]]; then
  echo "==> Installing dependencies"

  if [[ -f package-lock.json ]]; then
    npm ci
  else
    npm install
  fi

  echo "==> Running production build"
  npm run build

  if [[ -d dist ]]; then
    OUTPUT="$WORK/dist"
  elif [[ -d build ]]; then
    OUTPUT="$WORK/build"
  else
    echo "ERROR: No dist/ or build/ directory"
    exit 1
  fi
else
  echo "==> Static HTML project"
  OUTPUT="$WORK"
fi

if [[ ! -f "$OUTPUT/index.html" ]]; then
  echo "ERROR: No index.html in build output"
  exit 1
fi

ID="$(date +%Y%m%d-%H%M%S)-${SHA}"
DEST="$BASE/releases/$NAME/$ID"

mkdir -p "$DEST"
cp -R "$OUTPUT/." "$DEST/"

echo "==> Build successful!"
echo "Release: $ID"
echo "Location: $DEST"
echo ""
echo "Next: activate this release."

echo "==> Activating new release"
"$BASE/scripts/activate.sh" "$NAME" "$ID"

echo "==> Deployment LIVE!"
echo "URL: https://$NAME.imnowhereinthe.space"
