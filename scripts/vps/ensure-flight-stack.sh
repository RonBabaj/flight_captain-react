#!/usr/bin/env bash
# Idempotent Fly-Fix flight-search stack on the VPS: proxy forwarder, headed Chrome CDP,
# optional VNC, and docker compose services. Safe to run after apt upgrade, reboot, or ship.
set -euo pipefail

APP_ROOT="${APP_ROOT:-/opt/apps/flight_captain-react}"
ENV_FILE="${FLIGHT_ENV_FILE:-$APP_ROOT/backend/.env}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG_TAG="ensure-flight-stack"

log() { echo "[$LOG_TAG] $*"; }

if [ ! -d "$APP_ROOT" ]; then
  log "ERROR: APP_ROOT missing: $APP_ROOT"
  exit 1
fi

cd "$APP_ROOT"

load_env() {
  if [ -f "$ENV_FILE" ]; then
    set -a
    # shellcheck disable=SC1090
    source <(
      grep -E '^(SCRAPER_PROXY_URL|FLIGHT_VNC_PASSWORD|FLIGHT_CHROME_PROXY_LOCAL_PORT)=' "$ENV_FILE" | sed 's/\r$//'
    )
    set +a
    export FLIGHT_VNC_PASSWORD
  fi
  # Compose no longer defaults to :latest. Prefer root .env SHA pins from
  # pull-main; otherwise pin to the checked-out git SHA.
  local root_env="$APP_ROOT/.env"
  if [ -f "$root_env" ]; then
    set -a
    # shellcheck disable=SC1090
    source <(
      grep -E '^(FLYFIX_API_IMAGE|FLYFIX_FRONTEND_IMAGE|FLYFIX_SCRAPER_IMAGE)=' "$root_env" | sed 's/\r$//'
    )
    set +a
  fi
  local sha prefix
  prefix="ghcr.io/ronbabaj/flight_captain-react"
  if command -v git >/dev/null 2>&1 && [ -d "$APP_ROOT/.git" ]; then
    sha="$(git -C "$APP_ROOT" rev-parse HEAD 2>/dev/null || true)"
  fi
  if [ -n "${sha:-}" ]; then
    case "${FLYFIX_API_IMAGE:-}" in
      ""|*:latest) export FLYFIX_API_IMAGE="${prefix}-flyfix-api:${sha}" ;;
    esac
    case "${FLYFIX_FRONTEND_IMAGE:-}" in
      ""|*:latest) export FLYFIX_FRONTEND_IMAGE="${prefix}-flyfix-frontend:${sha}" ;;
    esac
    case "${FLYFIX_SCRAPER_IMAGE:-}" in
      ""|*:latest) export FLYFIX_SCRAPER_IMAGE="${prefix}-flight-scraper:${sha}" ;;
    esac
  fi
}

load_env

log "proxy forwarder"
sudo -E "$SCRIPT_DIR/ensure-scraper-proxy-forwarder.sh" || true

log "flight Chrome (CDP :9223 / gateway :9224)"
if [[ "${FLIGHT_CHROME_SKIP_IF_UP:-1}" == "1" ]] && curl -sf --max-time 2 http://127.0.0.1:9223/json/version >/dev/null; then
  log "OK: flight Chrome CDP already up (keeping profile session)"
else
  sudo "$SCRIPT_DIR/ensure-flight-chrome.sh"
fi

if [ "${FLIGHT_VNC_ENABLE:-1}" != "0" ]; then
  log "VNC :5900 on localhost (SSH tunnel)"
  sudo -E "$SCRIPT_DIR/ensure-flight-vnc.sh" || true
fi

# Orphan Playwright drivers (apartment-monitor / old CDP probes) accumulate and
# starve RAM — SSH then authenticates but sessions hang under load ~40+.
# Kill drivers idle >30m; leave recent ones alone.
pw_killed=0
while read -r pid etimes _cmd; do
  [[ "$etimes" =~ ^[0-9]+$ ]] || continue
  if (( etimes > 1800 )); then
    if kill -9 "$pid" 2>/dev/null; then
      pw_killed=$((pw_killed + 1))
    fi
  fi
done < <(ps -eo pid=,etimes=,cmd= | grep -F 'playwright/driver/node' | grep -v grep || true)
if (( pw_killed > 0 )); then
  log "cleaned ${pw_killed} stale Playwright driver(s)"
fi

log "docker compose (api, scraper, frontend) — pull-only images, no build"
docker compose up -d --no-build flyfix-api flight-scraper flyfix-frontend 2>/dev/null \
  || docker compose up -d --no-build

# Best-effort smoke (do not fail the unit if one check flakes)
if [ -n "${SCRAPER_PROXY_URL:-}" ]; then
  if curl -sf --max-time 5 -x "http://127.0.0.1:${FLIGHT_CHROME_PROXY_LOCAL_PORT:-18118}" \
    https://api.ipify.org?format=json >/dev/null 2>&1; then
    log "OK: residential proxy egress"
  else
    log "WARN: proxy loopback check failed (SCRAPER_PROXY_URL / forwarder)"
  fi
else
  if curl -sf --max-time 5 https://api.ipify.org?format=json >/dev/null 2>&1; then
    log "OK: direct egress (SCRAPER_PROXY_URL unset — residential proxy disabled)"
  else
    log "WARN: direct egress check failed"
  fi
fi

PROXY_GW="$(docker network inspect proxy --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}' 2>/dev/null || true)"
CDP_GW="${SCRAPER_CDP_URLS:-http://172.16.2.1:9224}"
CDP_GW="${CDP_GW%% *}"
CDP_GW="${CDP_GW#http://}"
CDP_GW="${CDP_GW#https://}"
CDP_HOST="${CDP_GW%%:*}"
if [ -n "$PROXY_GW" ]; then
  CDP_HOST="${PROXY_GW}"
fi
if curl -sf --max-time 3 "http://${CDP_HOST}:9224/json/version" >/dev/null 2>&1; then
  log "OK: flight CDP gateway"
else
  log "WARN: CDP gateway not reachable at ${CDP_HOST}:9224"
fi

log "done"