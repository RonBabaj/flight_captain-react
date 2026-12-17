#!/usr/bin/env bash
# Start exactly one px-x11-hold-replay-watch process.
# Usage:
#   start-px-x11-hold-watch.sh           # no-op if already running
#   start-px-x11-hold-watch.sh --restart # stop existing, then start one
#   start-px-x11-hold-watch.sh --stop    # stop existing, do not start
set -euo pipefail

ROOT="${FLIGHT_APP_ROOT:-/opt/apps/flight_captain-react}"
STATE_DIR="${FLIGHT_SCRAPER_STATE_DIR:-/var/lib/flight-scraper}"
WATCH="${ROOT}/scripts/vps/px-x11-hold-replay-watch.sh"
PID_FILE="${SCRAPER_PX_X11_WATCH_PID:-${STATE_DIR}/px-x11-hold-watch.pid}"
LOCK_FILE="${SCRAPER_PX_X11_WATCH_LOCK:-${STATE_DIR}/px-x11-hold-watch.lock}"
LOG_DIR="${STATE_DIR}/px-hold-captures"
LOG="${SCRAPER_PX_X11_WATCH_LOG:-${LOG_DIR}/x11-replay-watch.log}"
RESTART=0
STOP=0

for arg in "$@"; do
  case "$arg" in
    --restart) RESTART=1 ;;
    --stop) STOP=1 ;;
    -h|--help)
      echo "Usage: $0 [--restart|--stop]" >&2
      exit 0
      ;;
  esac
done

if [[ ! -x "$WATCH" && ! -f "$WATCH" ]]; then
  echo "missing watch script: $WATCH" >&2
  exit 1
fi

mkdir -p "$LOG_DIR" "$STATE_DIR"

watch_alive() {
  local pid
  if [[ -f "$PID_FILE" ]]; then
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
      # Confirm it is actually the watch script (stale pid reuse).
      if tr '\0' ' ' <"/proc/${pid}/cmdline" 2>/dev/null | grep -q 'px-x11-hold-replay-watch'; then
        return 0
      fi
    fi
  fi
  # Fallback: any matching process (legacy no-pidfile launches).
  pgrep -f 'px-x11-hold-replay-watch\.sh' >/dev/null 2>&1
}

stop_all_watches() {
  # Prefer graceful kill of recorded pid, then sweep stragglers.
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ "$pid" =~ ^[0-9]+$ ]]; then
      kill "$pid" 2>/dev/null || true
    fi
  fi
  pkill -f 'px-x11-hold-replay-watch\.sh' 2>/dev/null || true
  # Wait briefly for flock release.
  local i
  for ((i = 0; i < 10; i++)); do
    if ! pgrep -f 'px-x11-hold-replay-watch\.sh' >/dev/null 2>&1; then
      break
    fi
    sleep 0.3
  done
  rm -f "$PID_FILE" 2>/dev/null || true
}

if (( STOP )); then
  stop_all_watches
  echo "stopped px-x11-hold-replay-watch"
  exit 0
fi

if (( RESTART )); then
  stop_all_watches
elif watch_alive; then
  echo "px-x11-hold-replay-watch already running — skip"
  exit 0
fi

# Drop a stale lock file only when no process holds it (flock is advisory via fd).
# Starting a second nohup is safe: the watch script itself flock -n exits 0.
#
# CRITICAL: close inherited fd 9 (and 8/10). pull-main.sh holds the rollout flock on
# fd 9 via flock; a nohup child that keeps that fd blocks every later pull-main /
# Ship wait (Hold watch owned the lock for hours after #348).
nohup env DISPLAY="${DISPLAY:-:99}" bash "$WATCH" --poll "${SCRAPER_PX_X11_WATCH_POLL_S:-30}" \
  8<&- 9<&- 10<&- >>"$LOG" 2>&1 &
disown || true
echo "started px-x11-hold-replay-watch pid=$! lock=$LOCK_FILE"
