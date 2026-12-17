#!/usr/bin/env bash
# Keep flight Chrome answering CDP on 127.0.0.1:9223 (+ gateway :9224 for Docker).
#
# Failure mode we hit in prod: Chrome dies or DevTools wedges → Playwright
# connectOverCDP ECONNRESET → Sky/Kiwi return 0 while GF2 still works.
#
#   flight-chrome-watchdog.sh once     # one-shot heal (rollout / manual)
#   flight-chrome-watchdog.sh daemon   # systemd Type=simple loop
set -euo pipefail

APP_ROOT="${APP_ROOT:-/opt/apps/flight_captain-react}"
ENSURE="${APP_ROOT}/scripts/vps/ensure-flight-chrome.sh"
PORT="${FLIGHT_CHROME_DEBUG_PORT:-9223}"
GATEWAY_PORT="${FLIGHT_CHROME_GATEWAY_PORT:-9224}"
PROFILE="${FLIGHT_CHROME_PROFILE_DIR:-/var/lib/flight-scraper-chrome}"
STATE_DIR="${FLIGHT_SCRAPER_STATE_DIR:-/var/lib/flight-scraper}"
HEAL_REQUEST="${FLIGHT_CDP_HEAL_REQUEST:-${STATE_DIR}/cdp-heal-request}"
HANG_STREAK_FILE="${FLIGHT_CDP_HANG_STREAK:-${STATE_DIR}/cdp-hang-streak}"
BUSY_FLAG="${FLIGHT_SEARCH_BUSY_FLAG:-${STATE_DIR}/search-busy}"
INTERVAL="${FLIGHT_CHROME_WATCHDOG_INTERVAL:-180}"
HEAL_COOLDOWN_S="${FLIGHT_CHROME_WATCHDOG_HEAL_COOLDOWN_S:-120}"
# After N consecutive connect_hang heals while HTTP still answers, force-kill
# Chrome (Playwright hung after WS open — soft gateway heal is not enough).
HANG_STREAK_FORCE="${FLIGHT_CHROME_WATCHDOG_HANG_STREAK:-2}"
# Default 0: never recycle on a schedule. Sticky profile must stay warm; only
# real CDP/WS health failures restart Chrome. Set FLIGHT_CHROME_WATCHDOG_RECYCLE_S>0
# only for explicit ops experiments (forces a cold session + PX risk).
RECYCLE_EVERY_S="${FLIGHT_CHROME_WATCHDOG_RECYCLE_S:-0}"
LOG="${FLIGHT_CHROME_WATCHDOG_LOG:-/var/log/flight-chrome-watchdog.log}"
USER_RUN="${FLIGHT_CHROME_USER:-fbmonitor}"
RESTARTED_AT="${FLIGHT_CHROME_RESTARTED_AT:-${STATE_DIR}/chrome-restarted-at}"

LAST_HEAL_EPOCH=0
LAST_RECYCLE_EPOCH="$(date +%s)"

MODE="${1:-once}"
case "$MODE" in
  once | daemon) ;;
  -h | --help)
    echo "Usage: $0 [once|daemon]" >&2
    exit 0
    ;;
  *)
    echo "unknown mode: $MODE (use once|daemon)" >&2
    exit 2
    ;;
esac

mkdir -p "$STATE_DIR" 2>/dev/null || true
touch "$LOG" 2>/dev/null || LOG="/tmp/flight-chrome-watchdog.log"

log() {
  echo "$(date -Is) flight-chrome-watchdog: $*" | tee -a "$LOG" >/dev/null 2>&1 || \
    echo "$(date -Is) flight-chrome-watchdog: $*" >&2
}

proxy_gateway() {
  docker network inspect proxy --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}' 2>/dev/null || true
}

cdp_http_ok() {
  curl -sf --max-time 3 "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1 \
    && curl -sf --max-time 5 "http://127.0.0.1:${PORT}/json/list" >/dev/null 2>&1
}

gateway_ok() {
  local gw
  gw="$(proxy_gateway)"
  [[ -n "$gw" ]] || return 0
  curl -sf --max-time 3 "http://${gw}:${GATEWAY_PORT}/json/version" >/dev/null 2>&1
}

# Cheap stdlib WS handshake against the browser websocketDebuggerUrl.
cdp_ws_ok() {
  python3 - "$PORT" <<'PY' >/dev/null 2>&1
import json, sys, urllib.request
try:
    import websocket  # optional
except ImportError:
    websocket = None
port = sys.argv[1]
try:
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=4) as r:
        data = json.load(r)
except Exception:
    sys.exit(1)
ws_url = data.get("webSocketDebuggerUrl") or ""
if not ws_url:
    sys.exit(1)
if websocket is None:
    # Fallback: TCP connect to WS port is enough when HTTP already works.
    import socket, urllib.parse
    u = urllib.parse.urlparse(ws_url)
    host = u.hostname or "127.0.0.1"
    p = u.port or 9223
    s = socket.create_connection((host, p), timeout=4)
    s.close()
    sys.exit(0)
try:
    ws = websocket.create_connection(ws_url, timeout=6)
    ws.close()
except Exception:
    sys.exit(1)
sys.exit(0)
PY
}

heal_requested() {
  [[ -f "$HEAL_REQUEST" ]]
}

consume_heal_request() {
  rm -f "$HEAL_REQUEST" 2>/dev/null || true
}

read_hang_streak() {
  local n
  n="$(cat "$HANG_STREAK_FILE" 2>/dev/null || echo 0)"
  [[ "$n" =~ ^[0-9]+$ ]] || n=0
  echo "$n"
}

bump_hang_streak() {
  local n
  n="$(read_hang_streak)"
  n=$((n + 1))
  echo "$n" >"$HANG_STREAK_FILE" 2>/dev/null || true
  echo "$n"
}

clear_hang_streak() {
  rm -f "$HANG_STREAK_FILE" 2>/dev/null || true
}

heal_reason_is_hang() {
  local reason
  reason="$(head -c 240 "$HEAL_REQUEST" 2>/dev/null || true)"
  # hold_focus_cdp_hang: X11 Hold Runtime.evaluate wedged after WS (uuid 6013aaa0);
  # without this match the watchdog soft-ignored the heal and left CDP dead for searches.
  [[ "$reason" =~ connect_hang|hard-timeout|site_budget_hang|probe\ failed|hold_focus_cdp_hang|cdp_hang ]]
}

in_heal_cooldown() {
  local now
  now="$(date +%s)"
  (( now - LAST_HEAL_EPOCH < HEAL_COOLDOWN_S ))
}

search_busy() {
  [[ -f "$BUSY_FLAG" ]] || return 1
  local age
  age=$(( $(date +%s) - $(stat -c %Y "$BUSY_FLAG" 2>/dev/null || echo 0) ))
  # Ignore stale flags (>2h) so a crashed scraper cannot block forever.
  (( age >= 0 && age < 7200 ))
}

recycle_due() {
  local now
  now="$(date +%s)"
  (( RECYCLE_EVERY_S > 0 && now - LAST_RECYCLE_EPOCH >= RECYCLE_EVERY_S ))
}

kill_flight_chrome() {
  # Only the flight Chrome *process* — never touch Facebook Chrome on :9222,
  # and never wipe ${PROFILE} (sticky cookies must survive recycle, like FB chrome-profile).
  pkill -f -- "--user-data-dir=${PROFILE}" 2>/dev/null || true
  pkill -f -- "--remote-debugging-port=${PORT}" 2>/dev/null || true
  sleep 1
}

mark_chrome_restarted() {
  mkdir -p "$(dirname "$RESTARTED_AT")" 2>/dev/null || true
  date -Is >"$RESTARTED_AT" 2>/dev/null || true
  # Stamp chrome-restarted-at only. skyGovernor cold_chrome defers dated deep-links.
  # Do not write sky-quiet-until — quiet skips keepalive soft-touch/park and leaves
  # blank tabs when cold ends (sess_dnfkilbcbszm). Quiet = wall/post-clear/exhaust.
  # Clear sky-last-nav so first post-cold deep-link rewarms (stale <45m idle skipped
  # rewarm and hit PX — sess_dnflx0c5ad78). Clear touched/reloaded so cold soft-touch
  # + post-cold reload_home are required again (sess_dnfmpkd869ba / sess_dnfn7gj2kydh).
  rm -f "$(dirname "$RESTARTED_AT")/sky-last-nav" "$(dirname "$RESTARTED_AT")/sky-home-touched-at" "$(dirname "$RESTARTED_AT")/sky-home-reloaded-at" 2>/dev/null || true
  local cold_ms="${FLIGHT_CHROME_COLD_MS:-900000}"
  log "chrome-restarted-at stamped cold_ms=${cold_ms} (no quiet — keepalive may warm home; cleared sky-last-nav+touched+reloaded)"
}

run_ensure() {
  if ! sudo -n "$ENSURE" 2>&1 | tee -a "$LOG" >/dev/null; then
    if ! "$ENSURE" 2>&1 | tee -a "$LOG" >/dev/null; then
      return 1
    fi
  fi
  return 0
}

# Soft path: Chrome still answering HTTP — only refresh gateway/socat. Never kill.
soft_heal_gateway() {
  log "soft heal (keep Chrome session) — refresh gateway only"
  run_ensure || true
  consume_heal_request
}

restart_chrome() {
  local reason="$1"
  local force="${2:-0}"

  # Never kill a live browser under an in-flight search — that re-triggers PerimeterX
  # and cascades ECONNRESET into the next site (Sky fail → heal → Kiwi reset).
  if search_busy; then
    log "skip restart (search busy) reason=${reason}"
    # Drop stale heal spam so we do not kill the moment search ends.
    if [[ "$reason" == "heal_request" ]]; then
      consume_heal_request
    fi
    return 0
  fi
  if in_heal_cooldown && [[ "$reason" != "down" ]]; then
    log "skip restart (cooldown) reason=${reason}"
    consume_heal_request
    return 0
  fi
  if [[ ! -x "$ENSURE" ]]; then
    log "ERROR: missing ensure script $ENSURE"
    return 1
  fi
  local was_up=0
  cdp_http_ok && was_up=1
  log "restarting flight Chrome reason=${reason} force=${force} was_up=${was_up}"
  if [[ "$force" == "1" ]]; then
    kill_flight_chrome
    was_up=0
  fi
  if ! run_ensure; then
    log "ERROR: ensure-flight-chrome failed"
    return 1
  fi
  LAST_HEAL_EPOCH="$(date +%s)"
  if [[ "$reason" == "recycle" ]]; then
    LAST_RECYCLE_EPOCH="$LAST_HEAL_EPOCH"
  fi
  consume_heal_request
  if cdp_http_ok; then
    # ensure-flight-chrome stamps chrome-restarted-at when it actually starts Chrome.
    # Only double-mark here when we force-killed or CDP was down before ensure — never
    # when ensure only confirmed an already-healthy session (false "down" after settle).
    if [[ "$force" == "1" || "$was_up" == "0" ]]; then
      mark_chrome_restarted
      log "OK: CDP up after ${reason} (session marked cold)"
    else
      log "OK: CDP still healthy after ${reason} — keep warm session (no cold mark)"
    fi
    return 0
  fi
  log "ERROR: CDP still down after ${reason}"
  return 1
}

check_once() {
  local http_ok=0
  local ws_ok=0
  cdp_http_ok && http_ok=1
  if (( http_ok )); then
    cdp_ws_ok && ws_ok=1
  fi

  # Gateway-only: Chrome alive, Docker path broken — never kill profile.
  if (( http_ok )) && ! gateway_ok; then
    soft_heal_gateway
  fi

  # Playwright connectOverCDP can hang after WS open while HTTP/json/version still
  # answers (dual client / wedged browser target / dead socat half-open). Soft-heal
  # gateway first; force-kill only after a hang streak so we do not thrash PX.
  if heal_requested && (( http_ok )); then
    if heal_reason_is_hang; then
      local streak
      soft_heal_gateway
      streak="$(bump_hang_streak)"
      log "connect_hang heal streak=${streak}/${HANG_STREAK_FORCE} (HTTP healthy)"
      if (( streak >= HANG_STREAK_FORCE )); then
        if search_busy; then
          log "connect_hang streak high but search busy — defer force kill"
        else
          clear_hang_streak
          restart_chrome "connect_hang" 1 || true
          return 0
        fi
      fi
      consume_heal_request
    else
      # Transient client disconnect — do not kill a warm signed-in session.
      log "heal request ignored (CDP HTTP healthy) — keep signed-in session"
      consume_heal_request
    fi
  fi

  if ! (( http_ok )); then
    # Rollout / systemd restart of this daemon can race a healthy Chrome for a few
    # seconds. Settle before declaring down — false "down" heals wipe warm Sky tabs.
    # Longer settle (up to ~20s) after rollout/systemd bounces that used to kill Chrome every time.
    local settle=0
    local settle_rounds="${FLIGHT_CHROME_WATCHDOG_SETTLE_ROUNDS:-10}"
    local i
    for ((i = 1; i <= settle_rounds; i++)); do
      sleep 2
      if cdp_http_ok; then
        http_ok=1
        settle=1
        log "CDP settled after brief miss (round=${i}/${settle_rounds}) — keep Chrome session"
        break
      fi
    done
    if ! (( http_ok )); then
      restart_chrome "down" 0 || true
      return 0
    fi
    cdp_ws_ok && ws_ok=1
    if (( settle )) && ! gateway_ok; then
      soft_heal_gateway
    fi
  fi

  if ! (( ws_ok )); then
    if search_busy; then
      log "WS wedge but search busy — defer kill"
    else
      clear_hang_streak
      restart_chrome "ws_wedge" 1 || true
    fi
    return 0
  fi

  # Healthy path — clear hang streak so an old counter cannot force-kill later.
  if (( http_ok )) && (( ws_ok )) && ! heal_requested; then
    clear_hang_streak
  fi

  # Scheduled recycle disabled by default (RECYCLE_EVERY_S=0). Health-only restarts.
  if recycle_due && ! search_busy; then
    log "scheduled recycle due every_s=${RECYCLE_EVERY_S} — restarting (ops override)"
    restart_chrome "recycle" 1 || true
  fi
}

if [[ "$MODE" == "once" ]]; then
  check_once
  exit 0
fi

START_GRACE_S="${FLIGHT_CHROME_WATCHDOG_START_GRACE_S:-20}"
log "daemon start interval=${INTERVAL}s port=${PORT} gateway=${GATEWAY_PORT} start_grace_s=${START_GRACE_S}"
# First check_once right after systemd try-restart often races a healthy CDP and used
# to restart Chrome (wipe warm Sky tabs). Wait before the first probe.
if [[ "$START_GRACE_S" =~ ^[0-9]+$ ]] && (( START_GRACE_S > 0 )); then
  sleep "$START_GRACE_S"
fi
while true; do
  check_once || true
  sleep "$INTERVAL"
done
