#!/usr/bin/env bash
# Lightweight read-only watcher: notice Sky captcha-v2, optionally run one X11 replay.
# Default: observe-only unless SCRAPER_PX_X11_REPLAY=1 (or --trial once).
# Never bursts searches. Never enables CDP Hold.
set -euo pipefail

ROOT="${FLIGHT_APP_ROOT:-/opt/apps/flight_captain-react}"
STATE_DIR="${FLIGHT_SCRAPER_STATE_DIR:-/var/lib/flight-scraper}"
SCRIPT="${PX_X11_REPLAY_SCRIPT:-$ROOT/scripts/vps/px-x11-hold-replay.py}"
CDP="${SCRAPER_PX_X11_CDP:-http://127.0.0.1:9223}"
POLL_S="${SCRAPER_PX_X11_WATCH_POLL_S:-30}"
LOG="${SCRAPER_PX_X11_WATCH_LOG:-${STATE_DIR}/px-hold-captures/x11-replay-watch.log}"
STATE_NOTE="${SCRAPER_PX_X11_WATCH_STATE:-${STATE_DIR}/px-hold-captures/x11-watch-last.json}"
LOCK_FILE="${SCRAPER_PX_X11_WATCH_LOCK:-${STATE_DIR}/px-x11-hold-watch.lock}"
PID_FILE="${SCRAPER_PX_X11_WATCH_PID:-${STATE_DIR}/px-x11-hold-watch.pid}"
MODE="watch" # watch | trial-once
FORCE_TRIAL=0

usage() {
  cat <<EOF
Usage: $0 [--trial-once] [--poll SECONDS]
  Poll Flight Chrome CDP for a single captcha-v2 tab.
  --trial-once  run one Δt replay when a wall appears (even if flag off); then exit
  Default watch: only injects when SCRAPER_PX_X11_REPLAY=1
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --trial-once) MODE="trial-once"; FORCE_TRIAL=1; shift ;;
    --poll) POLL_S="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

mkdir -p "$(dirname "$LOG")" "$(dirname "$STATE_NOTE")" 2>/dev/null || true

# Load host env (flag defaults) without printing secrets.
if [[ -f "$ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source <(grep -E '^(SCRAPER_PX_X11_REPLAY|SCRAPER_PX_X11_REPLAY_KILL|SCRAPER_PX_SOLVE_ATTEMPTS|SCRAPER_PX_X11_)=' "$ROOT/.env" 2>/dev/null || true)
  set +a
fi
if [[ -f "$ROOT/backend/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source <(grep -E '^(SCRAPER_PX_X11_REPLAY|SCRAPER_PX_X11_REPLAY_KILL|SCRAPER_PX_SOLVE_ATTEMPTS|SCRAPER_PX_X11_)=' "$ROOT/backend/.env" 2>/dev/null || true)
  set +a
fi

log() {
  local ts
  ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  echo "[px-x11-watch] $ts $*" | tee -a "$LOG"
}

# Singleton: pull-main used to pkill+nohup race and leave 2–3 watchers polling
# CDP (extra clients on :9223 while scraper uses :9224). Only one watch may run.
mkdir -p "$(dirname "$LOCK_FILE")" 2>/dev/null || true
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[px-x11-watch] another instance holds $LOCK_FILE — exit" | tee -a "$LOG" >/dev/null 2>&1 || true
  exit 0
fi
echo $$ >"$PID_FILE" 2>/dev/null || true

captcha_json() {
  python3 - <<'PY' "$CDP"
import json, sys, urllib.request, re
cdp = sys.argv[1].rstrip("/")
tabs = json.load(urllib.request.urlopen(cdp + "/json/list", timeout=5))
caps = []
for t in tabs:
    if t.get("type") != "page":
        continue
    u = t.get("url") or ""
    if re.search(r"captcha-v2|sttc/px/captcha", u, re.I):
        m = re.search(r"uuid=([0-9a-fA-F-]{36})", u)
        caps.append({"id": t.get("id"), "url": u, "uuid": m.group(1) if m else None})
print(json.dumps({"n": len(caps), "caps": caps}))
PY
}

log "start mode=$MODE poll=${POLL_S}s cdp=$CDP script=$SCRIPT replay_flag=${SCRAPER_PX_X11_REPLAY:-0} kill=${SCRAPER_PX_X11_REPLAY_KILL:-0}"

while true; do
  if ! info=$(captcha_json 2>/dev/null); then
    log "cdp_unreachable"
    sleep "$POLL_S"
    continue
  fi
  n=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["n"])' <<<"$info")
  echo "$info" >"$STATE_NOTE"
  if [[ "$n" -eq 0 ]]; then
    sleep "$POLL_S"
    continue
  fi
  if [[ "$n" -ne 1 ]]; then
    log "skip captcha_tabs=$n (need exactly 1)"
    sleep "$POLL_S"
    continue
  fi

  uuid=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["caps"][0].get("uuid") or "")' <<<"$info")
  url=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["caps"][0]["url"][:160])' <<<"$info")
  log "NATURAL_WALL n=1 uuid=$uuid url=$url"

  enabled="${SCRAPER_PX_X11_REPLAY:-0}"
  if [[ "$FORCE_TRIAL" -ne 1 && "$enabled" != "1" ]]; then
    log "observe_only (SCRAPER_PX_X11_REPLAY=$enabled) — not injecting"
    if [[ "$MODE" == "trial-once" ]]; then
      exit 4
    fi
    sleep "$POLL_S"
    continue
  fi

  # Pre-check state so we do not spam INVOKING every poll after fail/cap.
  STATE_JSON="${SCRAPER_PX_X11_STATE:-/var/lib/flight-scraper/px-hold-captures/x11-replay-state.json}"
  BUSY_FLAG="${SCRAPER_SEARCH_BUSY_FLAG:-/var/lib/flight-scraper/search-busy}"
  # Do NOT skip for search_busy here. NATURAL_WALL means captcha-v2 is up; the
  # scrape holds search-busy while waitForX11HoldClear polls for this Hold.
  # Skipping created a deadlock (proof #01: skip search_busy for ~2.5m, Hold
  # only started after the scrape timed out and dropped the busy flag).
  skip_reason=$(
    STATE_JSON="$STATE_JSON" WALL_UUID="$uuid" BUSY_FLAG="$BUSY_FLAG" SCRIPT="$SCRIPT" python3 - <<'PY'
import importlib.util
import os
from pathlib import Path

script = os.environ.get("SCRIPT") or ""
state_path = os.environ.get("STATE_JSON") or ""
uuid = os.environ.get("WALL_UUID") or ""
try:
    spec = importlib.util.spec_from_file_location("px_x11_hold_replay", script)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    st = mod.load_state(state_path)
    # Self-heal: after exhaust quiet, requeue a failed wall for another Hold round.
    st2, requeued = mod.maybe_requeue_exhausted_wall(st, uuid or None)
    if requeued:
        mod.save_state(state_path, st2)
        st = st2
        print("")
        raise SystemExit(0)
    ok, reason = mod.gate_cooldown_and_caps(st, uuid or None)
except Exception:
    print("")
    raise SystemExit(0)
if ok:
    print("")
    raise SystemExit(0)
if "cleared" in reason and "wall" in reason:
    print("wall_cleared")
elif "attempts exhausted" in reason:
    print(reason.replace(" ", "_"))
elif "same_wall_gap" in reason:
    rem = reason.split("(")[-1].split("s")[0]
    print(f"same_wall_gap_{rem}s")
elif "cooldown after attempt" in reason or "cooldown after fail" in reason:
    rem = reason.split("(")[-1].split("s")[0]
    print(f"cooldown_{rem}s")
elif "window_cap" in reason or "ceiling_cap" in reason:
    print(reason.replace(" ", "_"))
else:
    print(reason.replace(" ", "_"))
PY
  )
  if [[ -n "$skip_reason" ]]; then
    log "skip invoke reason=$skip_reason"
    # Longer backoff when policy already blocked — avoid 30s ABORT spam.
    # Exception: search_busy — scrape is mid-flight; retry on the next poll so Hold
    # starts as soon as the busy flag drops (sess_dnetv50sr2ly lost ~2m to 120s sleep).
    if [[ "$MODE" == "trial-once" ]]; then
      exit 3
    fi
    if [[ "$skip_reason" == "search_busy" ]]; then
      sleep "$POLL_S"
      continue
    fi
    backoff=120
    if [[ "$POLL_S" -gt "$backoff" ]]; then backoff=$POLL_S; fi
    sleep "$backoff"
    continue
  fi

  extra=()
  if [[ "$FORCE_TRIAL" -eq 1 ]]; then
    extra+=(--force-trial)
  fi

  # Never use /tmp for plan-out: fs.protected_regular blocks root writing a
  # leftover sticky-dir file owned by another uid (broke mid-scrape Hold clears).
  PLAN_OUT="${SCRAPER_PX_X11_PLAN_OUT:-/var/lib/flight-scraper/px-hold-captures/xi2-replay-plan-dt.json}"
  rm -f /tmp/xi2-replay-plan-dt.json 2>/dev/null || true
  log "INVOKING replay force_trial=$FORCE_TRIAL plan_out=$PLAN_OUT"
  set +e
  if [[ ${#extra[@]} -gt 0 ]]; then
    python3 "$SCRIPT" --cdp "$CDP" --plan-out "$PLAN_OUT" "${extra[@]}" 2>&1 | tee -a "$LOG"
  else
    python3 "$SCRIPT" --cdp "$CDP" --plan-out "$PLAN_OUT" 2>&1 | tee -a "$LOG"
  fi
  rc=${PIPESTATUS[0]}
  set -e
  log "replay_exit=$rc"
  if [[ "$MODE" == "trial-once" ]]; then
    exit "$rc"
  fi
  # After an attempt (or search_busy abort=4), back off a full poll cycle.
  # Attempts set a short cooldown + burn wall uuid — next loops skip via state pre-check.
  if [[ "$rc" -eq 4 ]]; then
    # search still busy — retry sooner than cooldown, without burning wall uuid
    sleep "$POLL_S"
  else
    backoff=60
    if [[ "$POLL_S" -gt "$backoff" ]]; then backoff=$POLL_S; fi
    sleep "$backoff"
  fi
done
