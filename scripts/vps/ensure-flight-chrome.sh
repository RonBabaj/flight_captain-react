#!/usr/bin/env bash
# Headed Google Chrome on the VPS X display (:99) for Playwright CDP scraping.
# Shares the same virtual desktop as apartment-monitor (real Chrome, not Playwright bundled).
#
# Port map (important):
#   - Chrome listens on 127.0.0.1:FLIGHT_CHROME_DEBUG_PORT (default 9223)
#   - apartment-monitor-cdp-proxy owns compose-gateway:9223 → Facebook Chrome :9222
#   - This script publishes flight Chrome on compose-gateway:FLIGHT_CHROME_GATEWAY_PORT
#     (default 9224) via socat so Docker scrapers do not hit the Facebook profile.
set -euo pipefail

DISPLAY="${FB_HEADLESS_DISPLAY:-:99}"
export DISPLAY=":${DISPLAY#:}"
PORT="${FLIGHT_CHROME_DEBUG_PORT:-9223}"
GATEWAY_PORT="${FLIGHT_CHROME_GATEWAY_PORT:-9224}"
PROFILE="${FLIGHT_CHROME_PROFILE_DIR:-/var/lib/flight-scraper-chrome}"
USER_RUN="${FLIGHT_CHROME_USER:-fbmonitor}"
LOG_TAG="ensure-flight-chrome"
ENV_FILE="${FLIGHT_ENV_FILE:-/opt/apps/flight_captain-react/backend/.env}"

# Sticky profile parity with Facebook monitor:
#   FB:      /home/fbmonitor/chrome-profile  (CDP :9222)
#   Flight:  /var/lib/flight-scraper-chrome  (CDP :9223 / gateway :9224)
# NEVER rm -rf the profile. Restarts may kill Chrome process but cookies/local storage stay.
# Refuse accidental wipe flags.
if [[ "${FLIGHT_CHROME_WIPE_PROFILE:-0}" == "1" ]]; then
  echo "[$LOG_TAG] ERROR: FLIGHT_CHROME_WIPE_PROFILE=1 is refused — sticky session must survive restarts" >&2
  exit 1
fi

# Always stderr — chrome_proxy_args is captured into Chrome argv via mapfile.
log() { echo "[$LOG_TAG] $*" >&2; }

load_scraper_proxy_env() {
  if [ ! -f "$ENV_FILE" ]; then
    return 0
  fi
  set -a
  # shellcheck disable=SC1090
  source <(grep -E '^(SCRAPER_PROXY_URL|FLIGHT_CHROME_PROXY|FLIGHT_CHROME_PROXY_LOCAL_PORT)=' "$ENV_FILE" | sed 's/\r$//')
  set +a
}

chrome_proxy_args() {
  load_scraper_proxy_env
  local local_port="${FLIGHT_CHROME_PROXY_LOCAL_PORT:-18118}"
  local server="${FLIGHT_CHROME_PROXY:-}"

  if [ -z "$server" ] && [ -n "${SCRAPER_PROXY_URL:-}" ]; then
    if [[ "${SCRAPER_PROXY_URL}" == *"@"* ]]; then
      SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
      if [ -x "${SCRIPT_DIR}/ensure-scraper-proxy-forwarder.sh" ]; then
        # Must not print to stdout — mapfile feeds this function into Chrome argv.
        sudo -E "${SCRIPT_DIR}/ensure-scraper-proxy-forwarder.sh" >/dev/null || true
      fi
      server="http://127.0.0.1:${local_port}"
    else
      server="${SCRAPER_PROXY_URL}"
    fi
  fi

  if [ -z "$server" ]; then
    return 0
  fi
  if [[ "$server" == *"@"* ]]; then
    log "ERROR: use FLIGHT_CHROME_PROXY=http://127.0.0.1:${local_port} + ensure-scraper-proxy-forwarder.sh for authenticated proxies"
    return 1
  fi
  log "Chrome egress proxy: ${server}"
  # Sole stdout line — consumed as Chrome CLI args.
  printf '%s\n' "--proxy-server=${server}"
}

ensure_gateway_proxy() {
  local gw="$1"
  if [ -z "$gw" ]; then
    log "WARN: no proxy network gateway — containers may not reach flight CDP"
    return 0
  fi
  if [ "$GATEWAY_PORT" = "9223" ]; then
    log "ERROR: FLIGHT_CHROME_GATEWAY_PORT=9223 conflicts with apartment-monitor-cdp-proxy"
    return 1
  fi

  # If something already answers on the gateway port, accept it when healthy.
  if curl -sf --max-time 2 "http://${gw}:${GATEWAY_PORT}/json/version" >/dev/null 2>&1; then
    log "OK: gateway CDP proxy already on ${gw}:${GATEWAY_PORT} → 127.0.0.1:${PORT}"
    return 0
  fi

  # Drop stale socat listeners on the flight gateway port only.
  local pids
  pids="$(ss -ltnp 2>/dev/null | awk -v p=":${GATEWAY_PORT}" '$4 ~ p {print}' | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | sort -u)"
  for pid in $pids; do
    if [ -n "$pid" ] && tr '\0' ' ' <"/proc/${pid}/cmdline" 2>/dev/null | grep -q socat; then
      log "replacing stale socat pid=${pid} on ${gw}:${GATEWAY_PORT}"
      sudo kill "$pid" 2>/dev/null || true
    fi
  done
  sleep 0.5

  sudo touch /var/log/flight-chrome-socat.log
  log "Starting socat ${gw}:${GATEWAY_PORT} → 127.0.0.1:${PORT}"
  sudo sh -c "nohup socat TCP-LISTEN:${GATEWAY_PORT},bind=${gw},reuseaddr,fork TCP:127.0.0.1:${PORT} >>/var/log/flight-chrome-socat.log 2>&1 &"
  sleep 1
  # Compose network → host gateway is filtered by UFW (9223 already allowed for apartment).
  if command -v ufw >/dev/null 2>&1; then
    if ! sudo ufw status 2>/dev/null | grep -q "${GATEWAY_PORT}/tcp"; then
      log "allowing ${gw%.*}.0/24 → :${GATEWAY_PORT} in UFW"
      sudo ufw allow from 172.16.2.0/24 to any port "${GATEWAY_PORT}" proto tcp comment "flight-scraper CDP" || true
    fi
  fi
  if curl -sf --max-time 2 "http://${gw}:${GATEWAY_PORT}/json/version" >/dev/null 2>&1; then
    log "OK: containers should use http://${gw}:${GATEWAY_PORT} for flight CDP"
  else
    log "WARN: gateway proxy on ${gw}:${GATEWAY_PORT} not reachable yet"
  fi
}

PROXY_GW="$(docker network inspect proxy --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}' 2>/dev/null || true)"

if [[ "${FLIGHT_CHROME_FORCE:-0}" == "1" ]]; then
  log "FLIGHT_CHROME_FORCE=1 — stopping Chrome process only (keeping sticky profile ${PROFILE})"
  pkill -f -- "--user-data-dir=${PROFILE}" 2>/dev/null || true
  pkill -f -- "--remote-debugging-port=${PORT}" 2>/dev/null || true
  sleep 1
elif curl -sf "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1; then
  log "OK: Chrome CDP already listening on ${PORT} (DISPLAY=${DISPLAY}) sticky profile=${PROFILE}"
  log "NOTE: proxy is set only at Chrome start; empty SCRAPER_PROXY_URL = direct egress"
  ensure_gateway_proxy "$PROXY_GW"
  exit 0
fi

if ! [ -S "/tmp/.X11-unix/X${DISPLAY#:}" ]; then
  log "ERROR: X display ${DISPLAY} not found (/tmp/.X11-unix/X${DISPLAY#:})"
  exit 1
fi

# Create profile dir if missing — never delete existing contents.
sudo mkdir -p "$PROFILE"
sudo chown -R "$USER_RUN:$USER_RUN" "$PROFILE"
# Durable sticky marker (survives Chrome process recycle; mirrors FB always-on profile).
sudo -u "$USER_RUN" bash -c "mkdir -p '${PROFILE}' && date -Is > '${PROFILE}/.flight-sticky-session' && echo 'profile=${PROFILE}' >> '${PROFILE}/.flight-sticky-session'" 2>/dev/null || true
sudo touch /var/log/flight-chrome.log /var/log/flight-chrome-socat.log
sudo chown "$USER_RUN:$USER_RUN" /var/log/flight-chrome.log 2>/dev/null || true

# Chrome CDP binds loopback on modern builds; Docker reachability is via socat on GATEWAY_PORT.
mapfile -t CHROME_PROXY_EXTRA < <(chrome_proxy_args || true)

# Fresh Chrome process starts on about:blank — Sky deep-links from a wiped tab re-arm PX.
# Stamp chrome-restarted-at only. skyGovernor cold_chrome defers dated deep-links.
# Do NOT write sky-quiet-until here: quiet skips keepalive soft-touch/park, so the
# cold window would end with blank tabs and the first search park→deep-link into PX.
# Quiet is reserved for wall / post-clear / exhaust anti-rearm (#313).
mark_flight_chrome_restarted() {
  local state_dir="${FLIGHT_SCRAPER_STATE_DIR:-/var/lib/flight-scraper}"
  local restarted_at="${FLIGHT_CHROME_RESTARTED_AT:-${state_dir}/chrome-restarted-at}"
  local cold_ms="${FLIGHT_CHROME_COLD_MS:-900000}"
  mkdir -p "$state_dir" 2>/dev/null || true
  date -Is >"$restarted_at" 2>/dev/null || true
  # Drop stale sky-last-nav so post-cold deep-link treats session as long-idle and
  # rewarms (pre-restart timestamps under 45m skipped rewarm → PX on first goto).
  # Drop sky-home-touched-at / sky-home-reloaded-at so cold soft-touch + post-cold
  # reload_home must run again before deep-link (sess_dnfn7gj2kydh).
  rm -f "${state_dir}/sky-last-nav" "${state_dir}/sky-home-touched-at" "${state_dir}/sky-home-reloaded-at" 2>/dev/null || true
  log "chrome-restarted-at stamped cold_ms=${cold_ms} (no quiet — keepalive may warm home; cleared sky-last-nav+touched+reloaded)"
}

# Boot on about:blank — NOT Skyscanner home.
# Native startup to https://www.skyscanner.fr/ re-armed PerimeterX on every Chrome
# restart (uuid 940c2150 at 2026-12-14T06:14:11Z, same second as watchdog restart
# after CDP hang). Playwright CDP goto(home) during cold also PX'd (#316/#321);
# native boot to Sky is the same navigation class. Keep cookies via sticky profile;
# keepalive soft-touch / post-cold governed goto warms home after cold ends.
#
# Drop session restore files only (keep Cookies / Login Data). Sticky profile
# otherwise reopens captcha-v2 tabs from the last crash/kill.
if [[ -d "${PROFILE}/Default" ]]; then
  rm -f "${PROFILE}/Default/Current Session" "${PROFILE}/Default/Current Tabs" \
    "${PROFILE}/Default/Last Session" "${PROFILE}/Default/Last Tabs" 2>/dev/null || true
  rm -rf "${PROFILE}/Default/Sessions" 2>/dev/null || true
  log "cleared Chrome session restore tabs (cookies kept)"
fi
SKY_BOOT_URL="${FLIGHT_CHROME_BOOT_URL:-about:blank}"
# PerimeterX captcha-v2 paints its Hold widget with WebGL. On Xvfb :99 the GPU
# blocklist leaves webgl=false and #px-captcha height 0 — Hold then times
# perfectly but never clears. SwiftShader via ANGLE restores a software WebGL.
log "Starting Google Chrome on DISPLAY=${DISPLAY} port=${PORT} profile=${PROFILE} boot=${SKY_BOOT_URL}"
sudo -u "$USER_RUN" env DISPLAY="$DISPLAY" nohup google-chrome-stable \
  --remote-debugging-port="${PORT}" \
  --remote-debugging-address=127.0.0.1 \
  --user-data-dir="${PROFILE}" \
  --no-first-run \
  --no-default-browser-check \
  --disable-dev-shm-usage \
  --disable-extensions \
  --disable-background-networking \
  --disable-features=IsolateOrigins,site-per-process,ServiceWorker,InterestCohortAPI \
  --disable-blink-features=AutomationControlled \
  --ignore-gpu-blocklist \
  --enable-webgl \
  --use-gl=angle \
  --use-angle=swiftshader-webgl \
  --window-size=1400,900 \
  "${CHROME_PROXY_EXTRA[@]}" \
  "${SKY_BOOT_URL}" \
  >>"/var/log/flight-chrome.log" 2>&1 &

for _ in $(seq 1 30); do
  if curl -sf "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1; then
    log "OK: Chrome CDP ready on ${PORT}"
    mark_flight_chrome_restarted
    ensure_gateway_proxy "$PROXY_GW"
    exit 0
  fi
  sleep 1
done

log "ERROR: Chrome did not open CDP on ${PORT} within 30s (see /var/log/flight-chrome.log)"
exit 1
