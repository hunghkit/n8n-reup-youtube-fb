#!/usr/bin/env bash
# Build selected targets locally and deploy to VPS over SSH (no Docker).
# Targets: admin | vendor | backend | all (default).
# - admin/vendor: sync static assets only
# - backend: sync dist + env + package.json, install prod deps, optional migrations, restart process
#
# Prerequisites:
#   - Node 22+ locally (same major as VPS recommended)
#   - SSH key auth; Node + npm + PM2 on the VPS (`npm i -g pm2`)
#   - One-time VPS: create DEPLOY_REMOTE_PATH, copy env (see deploy/README.md); `pm2 startup` once
#
# Usage (from repository root):
#   cp deploy/env.deploy.example deploy/.env.deploy
#   # edit deploy/.env.deploy
#   chmod +x deploy/deploy-to-vps.sh
#   ./deploy/deploy-to-vps.sh
#   ./deploy/deploy-to-vps.sh admin
#   ./deploy/deploy-to-vps.sh vendor backend
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

if [[ -f "$SCRIPT_DIR/.env.deploy" ]]; then
  # shellcheck source=/dev/null
  set -a && source "$SCRIPT_DIR/.env.deploy" && set +a
fi

: "${DEPLOY_HOST:?Set DEPLOY_HOST (or create deploy/.env.deploy from env.deploy.example)}"
: "${DEPLOY_USER:?Set DEPLOY_USER}"
DEPLOY_REMOTE_PATH="${DEPLOY_REMOTE_PATH:-/opt/indochina-pos}"
REMOTE_APP="${DEPLOY_REMOTE_APP_DIR:-${DEPLOY_REMOTE_PATH}/current}"
SYSTEMD_UNIT="${SYSTEMD_UNIT:-indochina-api}"
PM2_APP_NAME="${PM2_APP_NAME:-indochina-api}"
USE_SYSTEMD="${USE_SYSTEMD:-0}"
SKIP_BUILD="${SKIP_BUILD:-0}"
NEED_RESTART="${NEED_RESTART:-1}"
SSH_TARGET="${DEPLOY_USER}@${DEPLOY_HOST}"
SSH_OPTS=(-o BatchMode=yes -o StrictHostKeyChecking=accept-new)
if [[ -n "${SSH_IDENTITY:-}" ]]; then
  SSH_OPTS+=(-i "$SSH_IDENTITY")
fi
# rsync -e expects one shell command (e.g. `ssh -o BatchMode=yes`)
RSYNC_RSH=$(printf '%q ' ssh "${SSH_OPTS[@]}")
RSYNC_RSH=${RSYNC_RSH% }

TARGETS=("$@")
if [[ ${#TARGETS[@]} -eq 0 ]]; then
  TARGETS=("all")
fi

echo "==> Building selected targets (production)"
if [[ "$SKIP_BUILD" != "1" ]]; then
  npm run build
else
  echo "    SKIP_BUILD=1 — using existing local build artifacts"
fi

if { [[ ! -d "$REPO_ROOT//dist" ]] || [[ ! -f "$REPO_ROOT//dist/main.js" ]]; }; then
  echo "Missing /dist/main.js — run build or unset SKIP_BUILD." >&2
  exit 1
fi

echo "==> Ensuring remote directories: ${SSH_TARGET}:${REMOTE_APP}/"
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "mkdir -p '${REMOTE_APP}'"

echo "==> Rsync backend dist/"
rsync -az -e "$RSYNC_RSH" --delete \
  "$REPO_ROOT/dist/" \
  "$SSH_TARGET:$REMOTE_APP/dist/"

echo "==> Rsync package.json"
rsync -az -e "$RSYNC_RSH" \
  "$REPO_ROOT/package.json" \
  "$SSH_TARGET:$REMOTE_APP/package.json"

echo "==> Rsync backend done"

echo "==> Remote npm install --omit=dev"

if [[ "$NEED_RESTART" == "1" ]]; then
  ssh "${SSH_OPTS[@]}" "$SSH_TARGET" bash -s <<REMOTE
set -euo pipefail
cd '${REMOTE_APP}'
export NODE_ENV=production
npm install --omit=dev --no-audit --no-fund
REMOTE

  if [[ "$USE_SYSTEMD" == "1" ]]; then
    echo "==> Restarting systemd unit ${SYSTEMD_UNIT}"
    ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "sudo systemctl restart '${SYSTEMD_UNIT}' && sudo systemctl --no-pager status '${SYSTEMD_UNIT}' || true"
  else
    echo "==> PM2: restart if '${PM2_APP_NAME}' exists, else start"
    # shellcheck disable=SC2016
    ssh "${SSH_OPTS[@]}" "$SSH_TARGET" bash -s <<REMOTE
set -euo pipefail
cd '${REMOTE_APP}'
export NODE_ENV=production
EXPECTED_EXEC='${REMOTE_APP}/dist/main.js'
if pm2 describe '${PM2_APP_NAME}' >/dev/null 2>&1; then
  echo "PM2 app '${PM2_APP_NAME}' exists; recreating to enforce cwd='${REMOTE_APP}' and exec='\$EXPECTED_EXEC'"
  pm2 delete '${PM2_APP_NAME}' || true
fi
pm2 start "\$EXPECTED_EXEC" --name '${PM2_APP_NAME}' --cwd '${REMOTE_APP}' --update-env
pm2 save
pm2 status '${PM2_APP_NAME}' || true
echo "==> PM2 done"
REMOTE
  fi
fi

echo "    Health: ssh ${SSH_TARGET} 'curl -sSf http://127.0.0.1:${API_PORT:-3000}/api/v1/health'"
if [[ "$USE_SYSTEMD" == "1" ]]; then
  echo "    (Ensure PORT=${API_PORT:-3000} in the systemd unit / .env on the server.)"
else
  echo "    (Ensure PORT=${API_PORT:-3000} in ${REMOTE_APP}/.env; PM2 inherits cwd env.)"
fi

echo "==> Done."
