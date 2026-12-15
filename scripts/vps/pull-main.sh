#!/usr/bin/env bash
# Pull origin/main and rebuild when behind. Used by flyfix-pull-main.timer so
# GitHub Actions does not need inbound SSH (GA runners often time out on :22 while
# Cursor/manual SSH and fail2ban/ufw are fine — path drops before sshd).
set -euo pipefail

APP_ROOT="${FLIGHT_APP_ROOT:-/opt/apps/flight_captain-react}"
STATE_DIR="${FLIGHT_SCRAPER_STATE_DIR:-/var/lib/flight-scraper}"
LOCK_FILE="${STATE_DIR}/pull-main.lock"
ROLLOUT_SHA_FILE="${STATE_DIR}/rollout-sha"
LOG_TAG="pull-main"

# Host npm under load: keep sockets low, fail cleanly, never leave a half-wiped tree.
NPM_CI_TIMEOUT_SEC="${PULL_MAIN_NPM_CI_TIMEOUT_SEC:-900}"
NPM_BUILD_TIMEOUT_SEC="${PULL_MAIN_NPM_BUILD_TIMEOUT_SEC:-900}"
DOCKER_BUILD_TIMEOUT_SEC="${PULL_MAIN_DOCKER_BUILD_TIMEOUT_SEC:-1200}"

log() { echo "[$LOG_TAG] $*"; }

mark_changed_paths() {
  local from_ref="$1"
  local to_ref="$2"
  local path
  needs_frontend=0
  needs_api=0
  needs_scraper=0
  while IFS= read -r path; do
    [[ -z "$path" ]] && continue
    case "$path" in
      frontend/*) needs_frontend=1 ;;
      backend/*) needs_api=1 ;;
      services/flight-scraper/*) needs_scraper=1 ;;
      docker-compose.yml|docker-compose.yaml)
        # Compose env/wiring changes should recreate runtime containers.
        needs_api=1
        needs_scraper=1
        needs_frontend=1
        ;;
    esac
  done <<<"$(git diff --name-only "$from_ref" "$to_ref" || true)"
}

frontend_expo_ok() {
  [[ -e "$APP_ROOT/frontend/node_modules/.bin/expo" ]] \
    || [[ -f "$APP_ROOT/frontend/node_modules/expo/package.json" ]]
}

restore_frontend_node_modules() {
  # frontend/node_modules is tracked (~25k files). A failed/hung `npm ci` leaves
  # a wiped tree; restore from git before any install or build.
  log "restoring tracked frontend/node_modules from HEAD"
  git checkout -f HEAD -- frontend/node_modules
}

run_frontend_npm_ci() {
  local attempt
  for attempt in 1 2; do
    log "npm ci attempt ${attempt}/2 (timeout ${NPM_CI_TIMEOUT_SEC}s, maxsockets=5)"
    # Prefer offline after a git restore; never hang forever under Chrome load.
    if timeout --signal=TERM "${NPM_CI_TIMEOUT_SEC}s" \
      env npm_config_fetch_retries=3 \
          npm_config_fetch_retry_mintimeout=20000 \
          npm_config_maxsockets=5 \
          npm_config_fund=false \
          npm_config_audit=false \
          npm ci --no-audit --no-fund --prefer-offline; then
      return 0
    fi
    log "npm ci attempt ${attempt} failed or timed out — restoring node_modules"
    # Kill orphaned npm/node install workers from the timed-out attempt.
    pkill -f 'npm ci' 2>/dev/null || true
    restore_frontend_node_modules || true
  done
  return 1
}

build_frontend_web() {
  # Metro may leave root-owned cache files in /tmp from a prior sudo run.
  rm -f /tmp/metro-file-map-* 2>/dev/null || true
  log "frontend web build (timeout ${NPM_BUILD_TIMEOUT_SEC}s)"
  timeout --signal=TERM "${NPM_BUILD_TIMEOUT_SEC}s" \
    env EXPO_PUBLIC_API_BASE_URL=https://api.fly-fix.com npm run build
}

ensure_frontend_built() {
  cd "$APP_ROOT/frontend"
  if frontend_expo_ok; then
    log "expo present after git tree — skip npm ci"
  else
    log "expo missing — npm ci required"
    restore_frontend_node_modules || true
    if frontend_expo_ok; then
      log "expo restored from git — skip npm ci"
    else
      run_frontend_npm_ci || {
        log "npm ci failed after retries"
        return 1
      }
    fi
  fi
  build_frontend_web
  cd "$APP_ROOT"
}

restart_hold_watch() {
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
}

reconcile_frontend_container() {
  # `docker compose up -d` alone can leave flyfix-frontend on a stale image ID
  # when latest was rebuilt earlier but recreate never ran.
  local latest running
  latest="$(docker image inspect flight_captain-react-flyfix-frontend:latest --format '{{.Id}}' 2>/dev/null || true)"
  running="$(docker inspect flyfix-frontend --format '{{.Image}}' 2>/dev/null || true)"
  if [[ -n "$latest" && -n "$running" && "$latest" != "$running" ]]; then
    log "flyfix-frontend image drift (running!=latest) — force recreate"
    docker compose up -d --no-deps --force-recreate flyfix-frontend
  fi
}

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
PREV_SHA="$(cat "$ROLLOUT_SHA_FILE" 2>/dev/null || true)"

needs_frontend=0
needs_api=0
needs_scraper=0
finish_incomplete=0

if [[ "$LOCAL" == "$REMOTE" ]]; then
  # Keep stamp fresh for health polls even when already current.
  printf '%s\n' "$LOCAL" >"${STATE_DIR}/git-sha"
  if [[ -n "$PREV_SHA" && "$PREV_SHA" == "$LOCAL" ]]; then
    reconcile_frontend_container || true
    restart_hold_watch
    log "already current — rollout-sha matches"
    exit 0
  fi
  # Git is current but rollout never finished (e.g. npm ci hung after git-sha
  # stamp). Finish from last successful rollout, or rebuild all Fly-Fix images.
  finish_incomplete=1
  if [[ -n "$PREV_SHA" && "$PREV_SHA" != "$LOCAL" ]] \
    && git cat-file -e "${PREV_SHA}^{commit}" 2>/dev/null; then
    log "incomplete rollout — finishing ${PREV_SHA:0:12} → ${LOCAL:0:12}"
    mark_changed_paths "$PREV_SHA" "$LOCAL"
  else
    log "incomplete rollout — missing/invalid rollout-sha; rebuilding api+frontend+scraper"
    needs_frontend=1
    needs_api=1
    needs_scraper=1
  fi
else
  log "updating ${LOCAL:0:12} → ${REMOTE:0:12}"
  mark_changed_paths "$LOCAL" "$REMOTE"
fi

log "rebuild frontend=$needs_frontend api=$needs_api scraper=$needs_scraper"
if [[ "$finish_incomplete" != "1" ]]; then
  git checkout -f main
  git reset --hard origin/main
fi

# Stamp immediately after git lands so Ship health/SSH can go green while
# npm + docker rebuild still run (otherwise GA waits ~30–45m on a lagging
# stamp and marks a good pull failed). rollout-sha is written only after
# compose succeeds so a hung npm ci cannot strand the next timer tick.
SHA="$(git rev-parse HEAD)"
printf '%s\n' "$SHA" >"${STATE_DIR}/git-sha"
log "git landed — stamped git-sha=$SHA (build continues)"  # stamp-after-git heal marker

# After reset, tracked node_modules are rewritten. Prefer that tree over npm ci.
if [[ "$needs_frontend" == "1" ]]; then
  restore_frontend_node_modules || true
  ensure_frontend_built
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
# reruns the compile. Skip images whose context did not change. Cap each
# attempt and retry once; kill a wedged go build between attempts.
build_args=()
[[ "$needs_api" == "1" ]] && build_args+=(flyfix-api)
[[ "$needs_frontend" == "1" ]] && build_args+=(flyfix-frontend)
[[ "$needs_scraper" == "1" ]] && build_args+=(flight-scraper)
if [[ ${#build_args[@]} -eq 0 ]]; then
  log "no image inputs changed — skip docker compose build"
else
  build_ok=0
  for attempt in 1 2; do
    log "docker compose build attempt ${attempt}/2 (timeout ${DOCKER_BUILD_TIMEOUT_SEC}s): ${build_args[*]}"
    if timeout --signal=TERM "${DOCKER_BUILD_TIMEOUT_SEC}s" docker compose build "${build_args[@]}"; then
      build_ok=1
      break
    fi
    log "docker compose build attempt ${attempt} failed or exceeded timeout"
    pkill -f 'go build -o flyfix-api' 2>/dev/null || true
  done
  if [[ "$build_ok" != "1" ]]; then
    log "docker compose build failed after 2 attempts"
    exit 1
  fi
fi

# Recreate only the services we rebuilt so apartment-monitor and other stacks
# on this host are untouched. Always bring the Fly-Fix trio up.
up_args=(flight-scraper flyfix-api flyfix-frontend)
docker compose up -d --remove-orphans --no-deps "${up_args[@]}"
# Force recreate rebuilt services so a previously-stuck container cannot keep
# serving a stale image ID while :latest already moved on.
# Prefer scraper-first when both API and scraper rebuild: a mid-search SIGKILL
# of flight-scraper surfaces as Post … EOF on the API (2026-12-15 ship).
if [[ ${#build_args[@]} -gt 0 ]]; then
  recreate_ordered=()
  for svc in flight-scraper flyfix-api flyfix-frontend; do
    for built in "${build_args[@]}"; do
      if [[ "$built" == "$svc" ]]; then
        recreate_ordered+=("$svc")
        break
      fi
    done
  done
  if [[ ${#recreate_ordered[@]} -gt 0 ]]; then
    docker compose up -d --no-deps --force-recreate "${recreate_ordered[@]}"
  fi
fi
sleep 3
if ! docker ps --format '{{.Names}}' | grep -qx flight-scraper \
  || ! docker ps --format '{{.Names}}' | grep -qx flyfix-frontend \
  || ! docker ps --format '{{.Names}}' | grep -qx flyfix-api; then
  log "Fly-Fix container missing — force recreate trio"
  docker compose up -d --no-deps --force-recreate "${up_args[@]}"
fi

# Wait until flight-scraper /health answers before stamping rollout — covers
# crash restart and compose recreate races that otherwise yield EOF chips.
wait_scraper_health() {
  local i
  for i in $(seq 1 30); do
    if docker exec flight-scraper node -e \
      "require('http').get('http://127.0.0.1:3099/health',r=>{let d='';r.on('data',c=>d+=c);r.on('end',()=>process.exit(r.statusCode===200&&d.includes('\"ok\"')?0:1))}).on('error',()=>process.exit(1))" \
      >/dev/null 2>&1; then
      log "flight-scraper healthy after ${i}s"
      return 0
    fi
    sleep 1
  done
  log "WARN: flight-scraper /health not ready after 30s — continuing"
  return 1
}
if docker ps --format '{{.Names}}' | grep -qx flight-scraper; then
  wait_scraper_health || true
fi

SHA="$(git rev-parse HEAD)"
printf '%s\n' "$SHA" >"${STATE_DIR}/git-sha"
printf '%s\n' "$SHA" >"$ROLLOUT_SHA_FILE"
log "shipped $SHA (rollout-sha stamped)"
docker compose ps -a
if docker ps --format '{{.Names}}' | grep -qx flight-scraper; then
  docker exec flight-scraper node scripts/warm-flight-chrome.js || true
fi
restart_hold_watch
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
