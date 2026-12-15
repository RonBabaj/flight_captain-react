#!/usr/bin/env bash
# Runs on the GitHub Actions runner. Syncs the VPS git clone to GITHUB_SHA,
# logs the VPS Docker daemon into GHCR with the short-lived GITHUB_TOKEN via
# stdin, then runs scripts/vps/pull-main.sh (FORCE_ROLLOUT) in the background
# and polls status from short SSH checks.
#
# Does not touch apartment-monitor, its Chrome/CDP helpers, or Flight Chrome
# beyond the existing ensure-if-down path inside pull-main.sh.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

VPS_HOST="${VPS_HOST:?set VPS_HOST to the hostname or IP (not a private key)}"
VPS_USER="${VPS_USER:?set VPS_USER}"
VPS_SSH_KEY="${VPS_SSH_KEY:?set VPS_SSH_KEY to the OpenSSH private key}"
APP_DIR="${APP_DIR:-/opt/apps/flight_captain-react}"
STATE_DIR="${FLIGHT_SCRAPER_STATE_DIR:-/var/lib/flight-scraper}"
GHA_POLL_SEC="${GHA_POLL_SEC:-15}"
# Pull + recreate should finish well under 30 minutes on a healthy VPS.
GHA_TIMEOUT_SEC="${GHA_TIMEOUT_SEC:-1800}"
FLYFIX_USE_GHCR="${FLYFIX_USE_GHCR:-1}"
GHCR_USERNAME="${GHCR_USERNAME:-${GITHUB_ACTOR:-}}"

FLYFIX_API_IMAGE="${FLYFIX_API_IMAGE:-}"
FLYFIX_FRONTEND_IMAGE="${FLYFIX_FRONTEND_IMAGE:-}"
FLYFIX_SCRAPER_IMAGE="${FLYFIX_SCRAPER_IMAGE:-}"

if [[ "$VPS_HOST" == *"BEGIN"* || "$VPS_HOST" == *"PRIVATE KEY"* ]]; then
  echo "error: VPS_HOST looks like a private key. Use the server IP or hostname." >&2
  exit 1
fi
if [[ "$VPS_USER" == *"BEGIN"* || "$VPS_USER" == *"PRIVATE KEY"* ]]; then
  echo "error: VPS_USER looks like a private key. Use the SSH username." >&2
  exit 1
fi

if [[ "$VPS_HOST" == *@* ]]; then
  VPS_USER="${VPS_HOST%%@*}"
  VPS_HOST="${VPS_HOST#*@}"
fi
VPS_HOST="${VPS_HOST#https://}"
VPS_HOST="${VPS_HOST%%/*}"
VPS_HOST="${VPS_HOST%%:*}"

KEYFILE="${RUNNER_TEMP:-/tmp}/gha_vps_ship_key"
python3 - "$KEYFILE" <<'PY'
import os, pathlib, sys

raw = os.environ["VPS_SSH_KEY"].strip().strip('"').strip("'")
if "\\n" in raw and "\n" not in raw:
    raw = raw.replace("\\n", "\n")
raw = raw.replace("\r\n", "\n").replace("\r", "\n").strip() + "\n"
if "BEGIN" not in raw or "PRIVATE KEY" not in raw:
    sys.exit("VPS_SSH_KEY does not look like a PEM/OpenSSH private key")
path = pathlib.Path(sys.argv[1])
path.parent.mkdir(parents=True, exist_ok=True)
path.write_text(raw)
path.chmod(0o600)
PY

SSH_OPTS=(
  -i "$KEYFILE"
  -o IdentitiesOnly=yes
  -o BatchMode=yes
  -o StrictHostKeyChecking=accept-new
  -o ServerAliveInterval=15
  -o ServerAliveCountMax=40
  -o ConnectTimeout=45
)

ssh_cmd() {
  local attempt=1
  local max="${SSH_RETRY_MAX:-5}"
  local delay="${SSH_RETRY_DELAY_SEC:-12}"
  while true; do
    if ssh "${SSH_OPTS[@]}" "${VPS_USER}@${VPS_HOST}" "$@"; then
      return 0
    fi
    local rc=$?
    if (( attempt >= max )); then
      echo "error: ssh to ${VPS_HOST} failed after ${max} attempts (exit ${rc})" >&2
      echo "hint: GitHub-hosted runners use dynamic IPs; VPS must allow SSH from the internet (ufw 22, no stale fail2ban ban)." >&2
      return "$rc"
    fi
    echo "ssh failed (attempt ${attempt}/${max}); retry in ${delay}s..." >&2
    sleep "$delay"
    delay=$((delay * 2))
    attempt=$((attempt + 1))
  done
}

ssh_cmd "mkdir -p '${STATE_DIR}' '${APP_DIR}'"

_run_remote_ship_bg() {
  # Pass image + GHCR auth into the remote shell. Token goes only via env → stdin
  # for docker login (never on argv, never echoed).
  ssh_cmd \
    env \
      APP_DIR="$APP_DIR" \
      STATE_DIR="$STATE_DIR" \
      FLYFIX_API_IMAGE="${FLYFIX_API_IMAGE}" \
      FLYFIX_FRONTEND_IMAGE="${FLYFIX_FRONTEND_IMAGE}" \
      FLYFIX_SCRAPER_IMAGE="${FLYFIX_SCRAPER_IMAGE}" \
      FLYFIX_USE_GHCR="${FLYFIX_USE_GHCR}" \
      GHCR_USERNAME="${GHCR_USERNAME}" \
      GITHUB_TOKEN="${GITHUB_TOKEN:-}" \
    bash -s <<'REMOTE'
set -euo pipefail
cd "$APP_DIR"
mkdir -p "$STATE_DIR"
STATUS="${STATE_DIR}/gha-ship.status"
LOG="${STATE_DIR}/gha-ship.log"
if [[ -f "$STATUS" ]] && grep -qx running "$STATUS" 2>/dev/null; then
  pid_file="${STATE_DIR}/gha-ship.pid"
  live=0
  if [[ -f "$pid_file" ]]; then
    old_pid="$(tr -d '[:space:]' <"$pid_file" 2>/dev/null || true)"
    if [[ -n "$old_pid" ]] && kill -0 "$old_pid" 2>/dev/null; then
      live=1
    fi
  fi
  if (( live )); then
    echo "warn: superseding in-flight Fly-Fix ship pid=${old_pid}" >&2
    kill "$old_pid" 2>/dev/null || true
    sleep 2
    if kill -0 "$old_pid" 2>/dev/null; then
      kill -9 "$old_pid" 2>/dev/null || true
    fi
  else
    echo "warn: clearing stale gha-ship lock (status=running but pid not alive)" >&2
  fi
fi

if [[ "${FLYFIX_USE_GHCR:-1}" == "1" ]]; then
  if [[ -z "${FLYFIX_API_IMAGE:-}" || -z "${FLYFIX_FRONTEND_IMAGE:-}" || -z "${FLYFIX_SCRAPER_IMAGE:-}" ]]; then
    echo "error: FLYFIX_*_IMAGE vars are required for GHCR ship" >&2
    exit 1
  fi
  if [[ -z "${GITHUB_TOKEN:-}" ]]; then
    echo "error: GITHUB_TOKEN is required for docker login to ghcr.io" >&2
    exit 1
  fi
  if [[ -z "${GHCR_USERNAME:-}" ]]; then
    echo "error: GHCR_USERNAME / GITHUB_ACTOR is required for docker login" >&2
    exit 1
  fi
  # Password only on stdin — never argv, never logged.
  printf '%s\n' "$GITHUB_TOKEN" | docker login ghcr.io -u "$GHCR_USERNAME" --password-stdin
  unset GITHUB_TOKEN
fi

echo running >"$STATUS"
# Export images for the background script; do not export the token.
nohup env \
  FLIGHT_APP_ROOT="$APP_DIR" \
  FLIGHT_SCRAPER_STATE_DIR="$STATE_DIR" \
  FLYFIX_API_IMAGE="${FLYFIX_API_IMAGE}" \
  FLYFIX_FRONTEND_IMAGE="${FLYFIX_FRONTEND_IMAGE}" \
  FLYFIX_SCRAPER_IMAGE="${FLYFIX_SCRAPER_IMAGE}" \
  FLYFIX_USE_GHCR="${FLYFIX_USE_GHCR:-1}" \
  FORCE_ROLLOUT=1 \
  SKIP_GIT_SYNC=1 \
  bash -c '
    set -euo pipefail
    STATUS="${FLIGHT_SCRAPER_STATE_DIR}/gha-ship.status"
    trap "echo failed:\$? >\"$STATUS\"" ERR
    bash scripts/vps/pull-main.sh
    docker logout ghcr.io >/dev/null 2>&1 || true
    echo ok >"$STATUS"
  ' >>"$LOG" 2>&1 &
echo $! >"${STATE_DIR}/gha-ship.pid"
echo "background ship pid=$(cat "${STATE_DIR}/gha-ship.pid") api=${FLYFIX_API_IMAGE}"
REMOTE
}

_poll_remote_ship() {
  local deadline=$((SECONDS + GHA_TIMEOUT_SEC))
  while (( SECONDS < deadline )); do
    local status
    status="$(ssh_cmd "cat '${STATE_DIR}/gha-ship.status' 2>/dev/null" || true)"
    case "$status" in
      ok)
        echo "VPS Fly-Fix ship finished successfully"
        return 0
        ;;
      failed:*)
        echo "VPS Fly-Fix ship failed ($status)" >&2
        ssh_cmd "tail -n 80 '${STATE_DIR}/gha-ship.log'" || true
        return 1
        ;;
      running)
        tail_line="$(ssh_cmd "tail -n 3 '${STATE_DIR}/gha-ship.log' 2>/dev/null | sed '/^[[:space:]]*$/d' | tail -n 1" | tr -d '\r' || true)"
        if [[ -n "$tail_line" ]]; then
          if ((${#tail_line} > 160)); then
            tail_line="…${tail_line: -157}"
          fi
          echo "… still shipping ($(date -u +%H:%M:%S) UTC) | ${tail_line}"
        else
          echo "… still shipping ($(date -u +%H:%M:%S) UTC)"
        fi
        ;;
      *)
        echo "… waiting for ship to start (status=${status:-none})"
        ;;
    esac
    sleep "$GHA_POLL_SEC"
  done
  echo "error: ship timed out after ${GHA_TIMEOUT_SEC}s (check ${STATE_DIR}/gha-ship.log on the server)" >&2
  ssh_cmd "tail -n 80 '${STATE_DIR}/gha-ship.log'" || true
  ssh_cmd "cat '${STATE_DIR}/gha-ship.status' 2>/dev/null" || true
  return 1
}

if [[ -z "${GITHUB_TOKEN:-}" || -z "${GITHUB_SHA:-}" ]]; then
  echo "error: GITHUB_TOKEN and GITHUB_SHA are required" >&2
  exit 1
fi

REPO="${GITHUB_REPOSITORY:-RonBabaj/flight_captain-react}"
echo "git fetch ${REPO} ${GITHUB_SHA}"
ssh_cmd \
  env APP_DIR="$APP_DIR" GITHUB_SHA="$GITHUB_SHA" GITHUB_REPOSITORY="$REPO" GITHUB_TOKEN="$GITHUB_TOKEN" \
  bash -s <<'REMOTE'
set -euo pipefail
cd "$APP_DIR"
if [[ ! -d .git ]]; then
  echo "error: $APP_DIR is not a git clone" >&2
  exit 1
fi
git config --global --get-all safe.directory 2>/dev/null | grep -Fxq "$APP_DIR" \
  || git config --global --add safe.directory "$APP_DIR" 2>/dev/null || true
rm -f .git/index.lock
git fetch --force "https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git" "${GITHUB_SHA}"
unset GITHUB_TOKEN
git checkout --detach --force FETCH_HEAD
# Keep origin/main tracking URL without embedding the token.
git remote set-url origin "https://github.com/${GITHUB_REPOSITORY}.git"
# Scripts are often root-owned on the VPS after timer installs; already +x is enough.
chmod +x scripts/vps/pull-main.sh scripts/gha_vps_ship.sh 2>/dev/null || true
REMOTE

_run_remote_ship_bg
_poll_remote_ship

echo "gha ship finished"
