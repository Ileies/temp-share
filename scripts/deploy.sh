#!/usr/bin/env bash
# Deploys the committed app to the home server and restarts its systemd unit.
#
#   bun run deploy              build check, copy files, install deps, restart, health check
#   bun run deploy -- --dry-run build check, then only print what would happen
#
# Overridable through the environment (defaults match the pronix setup):
#   DEPLOY_HOST  ssh host            (home)
#   DEPLOY_DIR   checkout on host    (/var/www/temp-share)
#   DEPLOY_UNIT  systemd unit        (temp-share; set empty to skip restart and health check)
#   DEPLOY_PORT  port for the check  (3020)
set -euo pipefail
cd "$(dirname "$0")/.."

HOST=${DEPLOY_HOST:-home}
DIR=${DEPLOY_DIR:-/var/www/temp-share}
UNIT=${DEPLOY_UNIT-temp-share}
PORT=${DEPLOY_PORT:-3020}
DRY_RUN=0
[[ ${1:-} == --dry-run ]] && DRY_RUN=1

# Ship only what is committed: refuse a dirty tree so unrelated work never goes live.
if [[ -n $(git status --porcelain) ]]; then
  echo "Working tree is not clean, commit or stash first:" >&2
  git status --short >&2
  exit 1
fi

echo "==> Build check"
bun run build >/dev/null

echo "==> Deploying $(git rev-parse --short HEAD) to $HOST:$DIR"
if ((DRY_RUN)); then
  echo "dry run: would copy server.js package.json bun.lock, run 'bun install --production --frozen-lockfile'"
  [[ -n $UNIT ]] && echo "dry run: would restart $UNIT and check http://127.0.0.1:$PORT/login"
  exit 0
fi

# The remote login shell is fish, and ssh drops empty arguments, so remote steps are bash
# scripts fed through stdin with the settings written in as quoted assignments.
printf 'mkdir -p %q\n' "$DIR" | ssh "$HOST" bash -s
scp -q server.js package.json bun.lock "$HOST:$DIR/"

{
  printf 'DIR=%q UNIT=%q PORT=%q\n' "$DIR" "$UNIT" "$PORT"
  cat <<'REMOTE'
set -e
cd "$DIR"
bun install --production --frozen-lockfile
[ -z "$UNIT" ] && exit 0
systemctl restart "$UNIT"
sleep 2
systemctl is-active --quiet "$UNIT" || { echo "$UNIT is not active after restart" >&2; exit 1; }
code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/login")
[ "$code" = 200 ] || { echo "health check failed: /login returned $code" >&2; exit 1; }
echo "$UNIT is active, /login returned $code"
REMOTE
} | ssh "$HOST" bash -s

echo "==> Done"
