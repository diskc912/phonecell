#!/data/data/com.termux/files/usr/bin/bash
set -Eeuo pipefail
umask 077

BASE="${MINICLOUD_BASE:-$HOME/phonecel}"
SCRIPTS="$(cd -- "$(dirname -- "$0")" && pwd)"
NAME="${1:?Usage: deploy.sh PROJECT GITHUB_URL [BRANCH] [COMMIT] [RELEASE]}"
REPO="${2:?Provide a GitHub repository URL}"
BRANCH="${3:-main}"
EXPECTED="${4:-}"
ID="${5:-}"
FRAMEWORK="${MINICLOUD_FRAMEWORK:-auto}"
ROOT_DIRECTORY="${MINICLOUD_ROOT_DIRECTORY:-}"
OUTPUT="${MINICLOUD_OUTPUT:-}"
RUNNER="${MINICLOUD_RUNNER_HOST:-}"

if [[ "$FRAMEWORK" == static || -n "$RUNNER" ]]; then
  export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
fi

fail() { printf 'Build failed: %s\n' "$*" >&2; exit 1; }

[[ $(id -u) != 0 ]] || fail 'run builds as the unprivileged Termux user'
[[ "$NAME" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ && ${#NAME} -le 40 ]] || fail 'invalid project name'
[[ "$REPO" =~ ^https://github\.com/[a-zA-Z0-9][a-zA-Z0-9-]*/[a-zA-Z0-9_.-]+$ && "$REPO" != */. && "$REPO" != */.. ]] || fail 'invalid GitHub URL'
git check-ref-format "refs/heads/$BRANCH" || fail 'invalid branch'
[[ -z "$EXPECTED" || "$EXPECTED" =~ ^[a-f0-9]{40}$ ]] || fail 'invalid commit SHA'
[[ -z "$ID" || "$ID" =~ ^[a-z0-9][a-z0-9-]{0,79}$ ]] || fail 'invalid release ID'
if [[ "${MINICLOUD_PREBUILT_ONLY:-0}" == 1 ]]; then
  [[ "$FRAMEWORK" == static ]] || fail 'member releases require prebuilt static files'
fi
if [[ "${MINICLOUD_PREBUILT_ONLY:-0}" == 1 || -n "$RUNNER" ]]; then
  ulimit -f 524288
fi

mkdir -p -- "$BASE"/{repos,releases,live,state/locks,state/builds}
exec 9>"$BASE/state/locks/$NAME.lock"
flock -n 9 || fail 'another operation holds the project lock'
[[ ! -L "$BASE/releases/$NAME" ]] || fail 'unexpected release storage path'
AVAILABLE=$(df -Pk "$BASE" | awk 'END {print $4}')
(( AVAILABLE >= 1048576 )) || fail 'at least 1 GiB of free space is required'

WORK=$(mktemp -d "$BASE/repos/$NAME.XXXXXXXX")
STAGING=''
REMOTE_OUTPUT=''
cleanup() {
  rm -rf -- "$WORK"
  if [[ -n "$STAGING" ]]; then rm -rf -- "$STAGING"; fi
  if [[ -n "$REMOTE_OUTPUT" ]]; then rm -rf -- "$REMOTE_OUTPUT"; fi
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

find "$BASE/repos" -mindepth 1 -maxdepth 1 -type d -name "$NAME.????????" -mmin +60 -exec rm -rf -- {} +
if [[ -d "$BASE/releases/$NAME" ]]; then
  find "$BASE/releases/$NAME" -mindepth 1 -maxdepth 1 -type d -name '.incoming.????????' -mmin +60 -exec rm -rf -- {} +
fi

printf 'Fetching %s (%s)\n' "$REPO" "$BRANCH"
git init -q "$WORK"
git -C "$WORK" remote add origin "$REPO"
(
  export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
  if [[ -n "${MINICLOUD_GITHUB_TOKEN:-}" ]]; then
    AUTH=$(printf 'x-access-token:%s' "$MINICLOUD_GITHUB_TOKEN" | base64 | tr -d '\r\n')
    export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader
    export GIT_CONFIG_VALUE_0="Authorization: Basic $AUTH"
    export GIT_CONFIG_KEY_1=http.followRedirects GIT_CONFIG_VALUE_1=false
  fi
  git -C "$WORK" fetch -q --no-tags --depth=1 origin "${EXPECTED:-refs/heads/$BRANCH}"
)
if [[ -z "$RUNNER" ]]; then unset MINICLOUD_GITHUB_TOKEN; fi
git -C "$WORK" -c core.hooksPath=/dev/null checkout -q --detach FETCH_HEAD
SHA=$(git -C "$WORK" rev-parse HEAD)
[[ -z "$EXPECTED" || "$SHA" == "$EXPECTED" ]] || fail 'fetched commit differs from the delivery commit'
printf 'Commit %s\n' "$SHA"
ID="${ID:-$(date +%Y%m%d-%H%M%S)-${SHA:0:12}-${WORK##*.}}"
DEST="$BASE/releases/$NAME/$ID"
[[ ! -e "$DEST" && ! -L "$DEST" ]] || fail 'release already exists'

RELATIVE_DIRECTORY='^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*$'
if [[ -z "$ROOT_DIRECTORY" && "$FRAMEWORK" == auto && -z "$OUTPUT" &&
      -z "${MINICLOUD_INSTALL:-}" && -z "${MINICLOUD_BUILD:-}" &&
      ! -f "$WORK/package.json" && ! -f "$WORK/index.html" && -f "$WORK/frontend/package.json" ]]; then
  ROOT_DIRECTORY=frontend
fi
[[ -z "$ROOT_DIRECTORY" || "$ROOT_DIRECTORY" =~ $RELATIVE_DIRECTORY ]] || fail 'invalid project folder'
BUILD_ROOT=$(realpath -e -- "$WORK/${ROOT_DIRECTORY:-.}") || fail 'project folder is missing'
[[ "$BUILD_ROOT" == "$WORK" || "$BUILD_ROOT" == "$WORK/"* ]] || fail 'project folder is outside the repository'
[[ -d "$BUILD_ROOT" ]] || fail 'project folder must be a directory'
printf 'Project folder %s\n' "${ROOT_DIRECTORY:-.}"
cd -- "$BUILD_ROOT"
if [[ "$FRAMEWORK" == auto ]]; then
  [[ ! -L package.json ]] || fail 'package.json must be a regular file'
  if [[ ! -f package.json ]]; then
    FRAMEWORK=static
  else
    FRAMEWORK=$(node -e '
      const fs = require("node:fs");
      let p;
      try {
        if (fs.statSync("package.json").size > 1048576) process.exit(1);
        p = JSON.parse(fs.readFileSync("package.json", "utf8"));
      } catch { process.exit(1); }
      const deps = {...p.dependencies, ...p.devDependencies};
      const detected = deps.vite ? "vite" : deps["react-scripts"] ? "cra" : deps.astro ? "astro" :
        typeof p.scripts?.build === "string" ? "npm" : "unknown";
      process.stdout.write(detected);
    ') || fail 'package.json must contain valid JSON and be under 1 MiB'
  fi
fi
case "$FRAMEWORK" in
  static) : ;;
  vite|cra|astro|npm|custom) [[ -f package.json && ! -L package.json ]] || fail 'a regular package.json is required' ;;
  *) fail 'unknown static framework. Select a custom build command and output folder.' ;;
esac
printf 'Framework %s\n' "$FRAMEWORK"

if [[ "$FRAMEWORK" != static ]]; then
  if [[ -f package-lock.json || -f npm-shrinkwrap.json ]]; then
    DEFAULT_INSTALL='npm ci --no-audit --no-fund'
  else
    DEFAULT_INSTALL='npm install --no-audit --no-fund'
  fi
  if [[ -z "$OUTPUT" ]]; then
    case "$FRAMEWORK" in
      vite|astro) OUTPUT=dist ;;
      cra) OUTPUT=build ;;
      custom) fail 'custom builds require an output folder' ;;
    esac
  fi
  if [[ -n "$RUNNER" ]]; then
    REMOTE_OUTPUT=$(mktemp -d "$BASE/repos/.runner.XXXXXXXX")
    printf '%s\n' 'Building on the isolated VPS runner'
    python3 "$SCRIPTS/runner-client.py" "$WORK" "$REPO" "$SHA" "$ROOT_DIRECTORY" npm "${MINICLOUD_INSTALL:-$DEFAULT_INSTALL}" \
      "${MINICLOUD_BUILD:-npm run build}" "$OUTPUT" "$REMOTE_OUTPUT" "$NAME"
    unset MINICLOUD_GITHUB_TOKEN
    OUTPUT="$REMOTE_OUTPUT"
  else
    (
      ulimit -t 600
      ulimit -f 524288
      export NODE_OPTIONS='--max-old-space-size=512'
      printf '%s\n' 'Installing dependencies'
      bash -c "${MINICLOUD_INSTALL:-$DEFAULT_INSTALL}"
      printf '%s\n' 'Building production static files'
      bash -c "${MINICLOUD_BUILD:-npm run build}"
    )
    if [[ "$FRAMEWORK" == npm && -z "$OUTPUT" ]]; then
      for candidate in dist build out; do
        if [[ -f "$candidate/index.html" ]]; then OUTPUT="$candidate"; break; fi
      done
      [[ -n "$OUTPUT" ]] || fail 'choose the static output folder containing index.html'
    fi
  fi
fi

if [[ -z "$REMOTE_OUTPUT" ]]; then
  [[ -z "$OUTPUT" || "$OUTPUT" =~ $RELATIVE_DIRECTORY ]] || fail 'invalid output folder'
  OUTPUT=$(realpath -e -- "$BUILD_ROOT/${OUTPUT:-.}") || fail 'output folder is missing'
  [[ "$OUTPUT" == "$BUILD_ROOT" || "$OUTPUT" == "$BUILD_ROOT/"* ]] || fail 'output is outside the project folder'
fi
[[ -f "$OUTPUT/index.html" && ! -L "$OUTPUT/index.html" ]] || fail 'output must contain index.html'

if [[ "$FRAMEWORK" == static && -n "$RUNNER" ]]; then
  IMAGE=$(find "$OUTPUT" -mindepth 1 \( -name '.*' -o -name node_modules \) -prune -o \
    -type f -size +49151c \( -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.png' -o -iname '*.gif' \) -print -quit)
  if [[ -n "$IMAGE" ]]; then
    RELATIVE_OUTPUT=''
    if [[ "$OUTPUT" != "$BUILD_ROOT" ]]; then RELATIVE_OUTPUT="${OUTPUT#"$BUILD_ROOT"/}"; fi
    REMOTE_OUTPUT=$(mktemp -d "$BASE/repos/.runner.XXXXXXXX")
    printf '%s\n' 'Optimizing static assets on the isolated VPS runner'
    if timeout --kill-after=3s 90s python3 "$SCRIPTS/runner-client.py" "$WORK" "$REPO" "$SHA" \
      "$ROOT_DIRECTORY" static '' '' "$RELATIVE_OUTPUT" "$REMOTE_OUTPUT" "$NAME"; then
      OUTPUT="$REMOTE_OUTPUT"
    else
      printf '%s\n' 'Image optimization unavailable. Publishing the original static files.'
      rm -rf -- "$REMOTE_OUTPUT"
      REMOTE_OUTPUT=''
    fi
  fi
  unset MINICLOUD_GITHUB_TOKEN
fi

if [[ "${MINICLOUD_PREBUILT_ONLY:-0}" == 1 && -f "$OUTPUT/package.json" && ! -L "$OUTPUT/package.json" ]]; then
  if node -e '
    const fs = require("node:fs");
    const file = process.argv[1];
    if (fs.statSync(file).size > 262144) process.exit(0);
    const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
    process.exitCode = pkg?.scripts?.build ? 0 : 1;
  ' "$OUTPUT/package.json"; then
    fail 'this folder contains a build script. Choose an already built output folder containing index.html.'
  fi
fi

cd -- "$OUTPUT"
HIDDEN=( -name '.*' -o -name node_modules -o -name '*.pem' -o -name '*.key' )
BAD=$(find . -mindepth 1 \( "${HIDDEN[@]}" \) -prune -o \( \! -type f -a \! -type d -o -type f -links +1 \) -print -quit)
[[ -z "$BAD" ]] || fail 'output contains a symbolic link or another unsupported file'
if [[ "$FRAMEWORK" != static && -e server ]]; then
  fail 'output contains a server bundle. Export a static site instead.'
fi

mkdir -p -- "$BASE/releases/$NAME"
STAGING=$(mktemp -d "$BASE/releases/$NAME/.incoming.XXXXXXXX")
find . -mindepth 1 \( "${HIDDEN[@]}" \) -prune -o -print0 |
  tar --create --file=- --no-recursion --null --files-from=- |
  tar --extract --file=- --directory="$STAGING" --no-same-permissions --no-same-owner

if [[ -z "$RUNNER" && "${MINICLOUD_PREBUILT_ONLY:-0}" != 1 ]]; then
  node "$SCRIPTS/optimize-images.cjs" "$STAGING"
fi

SIZE=$(du -sk -- "$STAGING" | cut -f1)
PROJECT_SIZE=$(du -sk -- "$BASE/releases/$NAME" | cut -f1)
AVAILABLE=$(df -Pk "$BASE" | awk 'END {print $4}')
(( SIZE <= 102400 && PROJECT_SIZE <= 524288 && AVAILABLE >= 1048576 )) || fail 'release exceeds the storage quota or free space is low'
[[ -f "$STAGING/index.html" ]] || fail 'staged release is missing index.html'
printf '%s\n' "$SHA" > "$BASE/state/builds/$ID.sha"
mv -T -- "$STAGING" "$DEST"
STAGING=''
printf 'Release %s is ready\n' "$ID"

if [[ "${MINICLOUD_AUTO_ACTIVATE:-1}" == 1 ]]; then
  flock -u 9
  bash "$SCRIPTS/activate.sh" "$NAME" "$ID"
fi
