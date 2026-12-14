#!/usr/bin/env bash
# Pull origin/main and rebuild when behind. Used by flyfix-pull-main.timer so
# GitHub Actions does not need inbound SSH (GA runners often time out on :22 while
# Cursor/manual SSH and fail2ban/ufw are fine — path drops before sshd).
set -euo pipefail

APP_ROOT="${FLIGHT_APP_ROOT:-/opt/apps/flight_captain-react}"
STATE_DIR="${FLIGHT_SCRAPER_STATE_DIR:-/var/lib/flight-scraper}"
LOCK_FILE="${STATE_DIR}/pull-main.lock"
LOG_TAG="pull-main"

log() { echo "[$LOG_TAG] $*"; }

mkdir -p "$STATE_DIR"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  log "another rollout running — skip"
  exit 0
fi

cd "$APP_ROOT"
# systemd/root can hit "dubious ownership" and exit 128 — keep safe.directory set.
git config --global --get-all safe.directory 2>/dev/null | grep -Fxq "$APP_ROOT" \
  || git config --global --add safe.directory "$APP_ROOT" 2>/dev/null || true
rm -f .git/index.lock
git fetch origin main
LOCAL="$(git rev-parse HEAD)"
REMOTE="$(git rev-parse origin/main)"
if [[ "$LOCAL" == "$REMOTE" ]]; then
  # Keep stamp fresh for health polls even when already current.
  printf '%s\n' "$LOCAL" >"${STATE_DIR}/git-sha"
  # Bounce Hold watch so an older in-memory bash image is not left stale.
  # Release pull-main.lock BEFORE spawn — otherwise the long-lived watch inherits
  # fd 9 and wedges every later pull-main/Ship (Hold watch held the lock for hours).
  flock -u 9 2>/dev/null || true
  if [[ -x scripts/vps/start-px-x11-hold-watch.sh ]]; then
    bash scripts/vps/start-px-x11-hold-watch.sh --restart || true
    log "already current — restarted px-x11-hold-replay-watch via singleton starter"
  elif [[ -x scripts/vps/px-x11-hold-replay-watch.sh ]]; then
    pkill -f 'px-x11-hold-replay-watch.sh' 2>/dev/null || true
    sleep 1
    mkdir -p "${STATE_DIR}/px-hold-captures"
    nohup env DISPLAY="${DISPLAY:-:99}" bash scripts/vps/px-x11-hold-replay-watch.sh --poll 30 \
      8<&- 9<&- 10<&- >>"${STATE_DIR}/px-hold-captures/x11-replay-watch.log" 2>&1 &
    disown || true
    log "already current — restarted px-x11-hold-replay-watch pid=$!"
  fi
  exit 0
fi

log "updating ${LOCAL:0:12} → ${REMOTE:0:12}"
changed="$(git diff --name-only "$LOCAL" "$REMOTE" || true)"
needs_frontend=0
needs_api=0
needs_scraper=0
while IFS= read -r path; do
  case "$path" in
    frontend/*) needs_frontend=1 ;;
    backend/*) needs_api=1 ;;
    services/flight-scraper/*) needs_scraper=1 ;;
  esac
done <<<"$changed"
log "rebuild frontend=$needs_frontend api=$needs_api scraper=$needs_scraper"
git checkout -f main
git reset --hard origin/main

# Stamp immediately after git lands so Ship health/SSH can go green while
# npm ci + docker rebuild still run (otherwise GA waits ~30–45m on a lagging
# stamp and marks a good pull failed). Final stamp after compose remains below.
SHA="$(git rev-parse HEAD)"
printf '%s\n' "$SHA" >"${STATE_DIR}/git-sha"
log "git landed — stamped git-sha=$SHA (build continues)"  # stamp-after-git heal marker

# frontend/node_modules is tracked (~25k files). A full reset already rewrites
# it. npm ci on top of that is only needed when frontend sources changed.
if [[ "$needs_frontend" == "1" ]]; then
  cd frontend
  npm ci || { rm -rf node_modules && npm ci; }
  EXPO_PUBLIC_API_BASE_URL=https://api.fly-fix.com npm run build
  cd ..
else
  log "frontend unchanged — skip npm ci and web build"
fi

if [[ -x scripts/vps/ensure-flight-chrome.sh ]]; then
  if [[ "${FLIGHT_CHROME_SKIP_IF_UP:-1}" == "1" ]] && curl -sf --max-time 2 http://127.0.0.1:9223/json/version >/dev/null; then
    log "flight Chrome CDP already up — keeping signed-in session"
  else
    sudo scripts/vps/ensure-flight-chrome.sh
  fi
fi
if [[ -x scripts/vps/install-flight-chrome-watchdog.sh ]]; then
  sudo scripts/vps/install-flight-chrome-watchdog.sh || true
fi

# backend/Dockerfile does `COPY . .` before `go build`, so any backend edit
# reruns the compile. Skip images whose context did not change. A niced
# `go build` on this box sat at ~5% CPU for 45+ minutes while other Chrome
# processes ran; cap each attempt at 20 minutes and retry once.
build_args=()
[[ "$needs_api" == "1" ]] && build_args+=(flyfix-api)
[[ "$needs_frontend" == "1" ]] && build_args+=(flyfix-frontend)
[[ "$needs_scraper" == "1" ]] && build_args+=(flight-scraper)
if [[ ${#build_args[@]} -eq 0 ]]; then
  log "no image inputs changed — skip docker compose build"
else
  build_ok=0
  for attempt in 1 2; do
    log "docker compose build attempt ${attempt}/2: ${build_args[*]}"
    if timeout --signal=TERM 20m docker compose build "${build_args[@]}"; then
      build_ok=1
      break
    fi
    log "docker compose build attempt ${attempt} failed or exceeded 20m"
    pkill -f 'go build -o flyfix-api' 2>/dev/null || true
  done
  if [[ "$build_ok" != "1" ]]; then
    log "docker compose build failed after 2 attempts"
    exit 1
  fi
fi
docker compose up -d --remove-orphans
sleep 3
if ! docker ps --format '{{.Names}}' | grep -qx flight-scraper \
  || ! docker ps --format '{{.Names}}' | grep -qx flyfix-frontend; then
  docker compose down
  docker compose up -d --force-recreate --remove-orphans
fi

SHA="$(git rev-parse HEAD)"
printf '%s\n' "$SHA" >"${STATE_DIR}/git-sha"
log "shipped $SHA"
docker compose ps -a
if docker ps --format '{{.Names}}' | grep -qx flight-scraper; then
  docker exec flight-scraper node scripts/warm-flight-chrome.js || true
fi
# Long-running Hold watch loads gate logic from the bash process image — restart
# so search_busy/captcha fixes apply without a manual SSH bounce. Singleton only.
# Unlock before spawn so the child cannot inherit pull-main.lock on fd 9.
flock -u 9 2>/dev/null || true
if [[ -x scripts/vps/start-px-x11-hold-watch.sh ]]; then
  bash scripts/vps/start-px-x11-hold-watch.sh --restart || true
  log "restarted px-x11-hold-replay-watch via singleton starter"
elif [[ -x scripts/vps/px-x11-hold-replay-watch.sh ]]; then
  pkill -f 'px-x11-hold-replay-watch.sh' 2>/dev/null || true
  sleep 1
  mkdir -p "${STATE_DIR}/px-hold-captures"
  nohup env DISPLAY="${DISPLAY:-:99}" bash scripts/vps/px-x11-hold-replay-watch.sh --poll 30 \
    8<&- 9<&- 10<&- >>"${STATE_DIR}/px-hold-captures/x11-replay-watch.log" 2>&1 &
  disown || true
  log "restarted px-x11-hold-replay-watch pid=$!"
fi
if [[ -f infra/nginx-proxy-manager/docker-compose.yml ]]; then
  sudo mkdir -p /opt/stacks/nginx-proxy-manager
  sudo cp infra/nginx-proxy-manager/docker-compose.yml /opt/stacks/nginx-proxy-manager/
fi
if [[ -x scripts/vps/ensure-edge-proxy.sh ]]; then
  sudo scripts/vps/ensure-edge-proxy.sh
elif [[ -x /usr/local/bin/ensure-edge-proxy.sh ]]; then
  sudo /usr/local/bin/ensure-edge-proxy.sh
fi
log "OK"
