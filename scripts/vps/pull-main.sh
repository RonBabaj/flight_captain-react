#!/usr/bin/env bash
# Pull origin/main and roll out Fly-Fix images. Used by flyfix-pull-main.timer
# and by GitHub Actions (after GHCR push + docker login).
#
# Default: pull pre-built images from GHCR and recreate containers (no on-VPS
# docker build). Local emergency build:
#   FLYFIX_USE_GHCR=0 FLYFIX_LOCAL_BUILD=1 bash scripts/vps/pull-main.sh
# or:
#   flock /var/lock/vps-docker-build.lock \
#     docker compose -f docker-compose.yml -f docker-compose.build.yml \
#     up -d --build flight-scraper flyfix-api flyfix-frontend
set -euo pipefail

APP_ROOT="${FLIGHT_APP_ROOT:-/opt/apps/flight_captain-react}"
STATE_DIR="${FLIGHT_SCRAPER_STATE_DIR:-/var/lib/flight-scraper}"
# Shared flock path: timer runs as root, GHA ship as the SSH ship user. A lock
# under STATE_DIR often ends up root-owned 0644 and then that user cannot open
# it (Permission denied). /var/lock is sticky+world-writable; widen mode after
# create so the other user can flock next time.
#
# Ubuntu 24.04 sets fs.protected_regular=2. That rejects O_CREAT opens of an
# existing regular file in a sticky world-writable directory when the opener
# does not own the file and the file owner is not the directory owner. Bash
# `>`, `>>`, and `<>` all pass O_CREAT, so the root timer failed with
# "Permission denied" on a 0666 lock created by the SSH ship user. Open an
# existing lock without O_CREAT (`exec 9<`) so flock still works for both users.
LOCK_FILE="${VPS_PULL_MAIN_LOCK:-/var/lock/flyfix-pull-main.lock}"
ROLLOUT_SHA_FILE="${STATE_DIR}/rollout-sha"
LOG_TAG="pull-main"
BUILD_HOST_LOCK="${VPS_DOCKER_BUILD_LOCK:-/var/lock/vps-docker-build.lock}"

DOCKER_BUILD_TIMEOUT_SEC="${PULL_MAIN_DOCKER_BUILD_TIMEOUT_SEC:-1200}"
DOCKER_PULL_TIMEOUT_SEC="${PULL_MAIN_DOCKER_PULL_TIMEOUT_SEC:-600}"

# GHCR path is the default. Local build only when explicitly requested or when
# FLYFIX_USE_GHCR=0.
FLYFIX_USE_GHCR="${FLYFIX_USE_GHCR:-1}"
FLYFIX_LOCAL_BUILD="${FLYFIX_LOCAL_BUILD:-0}"
FORCE_ROLLOUT="${FORCE_ROLLOUT:-0}"
# When GitHub Actions already fetched+detached to GITHUB_SHA, skip git sync
# (origin may be HTTPS without a token on a private repo).
SKIP_GIT_SYNC="${SKIP_GIT_SYNC:-0}"

REPO_LC_DEFAULT="ronbabaj/flight_captain-react"
GHCR_PREFIX="${GHCR_PREFIX:-ghcr.io/${REPO_LC_DEFAULT}}"

log() { echo "[$LOG_TAG] $*"; }

# STATE_DIR files are often root-owned after the timer runs. The SSH ship user
# must still be able to rewrite git-sha / rollout-sha. Prefer chmod/reclaim over
# failing the whole ship with Permission denied.
write_state_file() {
  local path="$1"
  local value="$2"
  if [[ -e "$path" && ! -w "$path" ]]; then
    if command -v sudo >/dev/null 2>&1; then
      sudo -n chmod a+rw "$path" 2>/dev/null || sudo -n rm -f "$path" 2>/dev/null || true
    fi
  fi
  if ! printf '%s\n' "$value" >"$path" 2>/dev/null; then
    if command -v sudo >/dev/null 2>&1; then
      printf '%s\n' "$value" | sudo -n tee "$path" >/dev/null
    else
      log "error: cannot write $path"
      return 1
    fi
  fi
  chmod a+rw "$path" 2>/dev/null || sudo -n chmod a+rw "$path" 2>/dev/null || true
}

# Do not interrupt other stacks (e.g. apartment-monitor compose pull). Wait until
# dockerd is quiet enough that Fly-Fix compose up can finish Starting containers
# instead of leaving them in Created.
wait_for_quiet_dockerd() {
  local i other
  for i in $(seq 1 120); do
    # Ignore this repo's Fly-Fix compose lines; only wait on other stacks.
    other="$(pgrep -af 'docker-compose|/usr/libexec/docker/cli-plugins/docker-compose' 2>/dev/null \
      | grep -vE "flight_captain-react|pull-main\\.sh|flyfix-api|flyfix-frontend|flight-scraper|$$" \
      | grep -E ' (pull|up) ' || true)"
    if [[ -z "$other" ]]; then
      return 0
    fi
    log "dockerd busy with other compose (not interrupting); wait ${i}/120"
    sleep 15
  done
  log "WARN: other compose still active after wait — proceeding"
  return 0
}

flyfix_containers_running() {
  local c st
  for c in flight-scraper flyfix-api flyfix-frontend; do
    st="$(docker inspect -f '{{.State.Status}}' "$c" 2>/dev/null || echo missing)"
    if [[ "$st" != running ]]; then
      log "container $c status=$st (want running)"
      return 1
    fi
  done
  return 0
}

# Pin Fly-Fix images to a commit SHA. Never default to :latest — a stale local
# :latest (and compose ${VAR:-...:latest}) is what made the 12-minute timer
# recreate flyfix-frontend on an old Account UI while the API stayed on SHA.
image_tag_is_latest() {
  local img="${1:-}"
  [[ "$img" == *:latest ]]
}

sha_image() {
  local service="$1"
  local sha="$2"
  printf '%s-%s:%s\n' "$GHCR_PREFIX" "$service" "$sha"
}

pin_image_var() {
  local var="$1"
  local service="$2"
  local sha="$3"
  # Always rewrite to this commit. A previous SHA pin (or :latest) in the
  # environment / project .env must not survive a new rollout.
  printf -v "$var" '%s' "$(sha_image "$service" "$sha")"
  export "$var"
}

default_images_from_sha() {
  local sha="${1:-}"
  if [[ -z "$sha" || "$sha" == "latest" ]]; then
    log "ERROR: refusing to pin Fly-Fix images to :latest (need a git SHA)"
    return 1
  fi
  pin_image_var FLYFIX_API_IMAGE flyfix-api "$sha"
  pin_image_var FLYFIX_FRONTEND_IMAGE flyfix-frontend "$sha"
  pin_image_var FLYFIX_SCRAPER_IMAGE flight-scraper "$sha"
}

persist_image_pins() {
  local f="$APP_ROOT/.env"
  if [[ ! -f "$f" ]]; then
    # Compose auto-loads project .env. Create an empty file if the host has none.
    if ! (umask 022; : >>"$f") 2>/dev/null; then
      if command -v sudo >/dev/null 2>&1; then
        sudo -n touch "$f" 2>/dev/null || true
      fi
    fi
  fi
  [[ -f "$f" ]] || {
    log "WARN: cannot persist image pins — $f missing"
    return 0
  }
  upsert_env_key "$f" FLYFIX_API_IMAGE "$FLYFIX_API_IMAGE" || true
  upsert_env_key "$f" FLYFIX_FRONTEND_IMAGE "$FLYFIX_FRONTEND_IMAGE" || true
  upsert_env_key "$f" FLYFIX_SCRAPER_IMAGE "$FLYFIX_SCRAPER_IMAGE" || true
  log "pinned compose images to sha tags (not :latest)"
}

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
      docker-compose.yml|docker-compose.yaml|docker-compose.build.yml|scripts/vps/pull-main.sh|scripts/vps/ensure-flight-stack.sh)
        needs_api=1
        needs_scraper=1
        needs_frontend=1
        ;;
      .github/workflows/ci.yml)
        # CI-only changes do not require image recreate on the timer path.
        ;;
      .github/workflows/*)
        # Ship-workflow changes should refresh Fly-Fix images.
        if [[ -f "$path" ]] && grep -q 'Ship to VPS' "$path" 2>/dev/null; then
          needs_api=1
          needs_scraper=1
          needs_frontend=1
        fi
        ;;
    esac
  done <<<"$(git diff --name-only "$from_ref" "$to_ref" || true)"
}

# Last assignment wins, matching px-x11-hold-replay-watch.sh (root .env, then backend/.env).
px_x11_replay_enabled() {
  local flag=0 f line
  for f in "$APP_ROOT/.env" "$APP_ROOT/backend/.env"; do
    [[ -f "$f" ]] || continue
    line="$(grep -E '^SCRAPER_PX_X11_REPLAY=' "$f" 2>/dev/null | tail -n 1 || true)"
    if [[ -n "$line" ]]; then
      flag="${line#SCRAPER_PX_X11_REPLAY=}"
      flag="${flag%$'\r'}"
    fi
  done
  [[ "$flag" == "1" ]]
}

# Rewrite one key in a Fly-Fix env file. Does not print file contents.
upsert_env_key() {
  local file="$1" key="$2" value="$3"
  local tmp
  [[ -f "$file" ]] || return 0
  if grep -qx "${key}=${value}" "$file" 2>/dev/null; then
    return 0
  fi
  tmp="$(mktemp)"
  if grep -q "^${key}=" "$file" 2>/dev/null; then
    awk -v k="$key" -v v="$value" '
      $0 ~ ("^" k "=") { if (!done) { print k "=" v; done=1; next } next }
      { print }
    ' "$file" >"$tmp"
  else
    cat "$file" >"$tmp"
    printf '\n%s=%s\n' "$key" "$value" >>"$tmp"
  fi
  if cat "$tmp" >"$file" 2>/dev/null; then
    rm -f "$tmp"
    return 0
  fi
  if command -v sudo >/dev/null 2>&1 && sudo -n tee "$file" <"$tmp" >/dev/null; then
    rm -f "$tmp"
    return 0
  fi
  rm -f "$tmp"
  log "WARN: could not set ${key} in ${file}"
  return 1
}

# Approved always-on CPU cuts. Compose also pins these on the scraper container.
# Host .env must match so the X11 watcher (reads root/backend .env) stays off.
apply_cpu_cut_env() {
  local f
  for f in "$APP_ROOT/.env" "$APP_ROOT/backend/.env"; do
    upsert_env_key "$f" SCRAPER_PX_X11_REPLAY 0 || true
    upsert_env_key "$f" SCRAPER_SKY_HOME_KEEPALIVE_MS 0 || true
    upsert_env_key "$f" SCRAPER_WARM_ON_START 0 || true
  done
  log "cpu-cut env flags set (X11 replay, Sky home keepalive, warm loop off)"
}

reconcile_pull_main_timer() {
  local unit=/etc/systemd/system/flyfix-pull-main.timer
  if [[ -f "$unit" ]] && grep -q '^OnUnitActiveSec=12min' "$unit" 2>/dev/null; then
    return 0
  fi
  if [[ -x scripts/vps/install-pull-main-timer.sh ]]; then
    sudo env FLYFIX_PULL_MAIN_TIMER_SKIP_START=1 scripts/vps/install-pull-main-timer.sh || true
    log "reconciled flyfix-pull-main.timer to 12min"
  fi
}

reconcile_flight_chrome_watchdog() {
  local unit=/etc/systemd/system/flyfix-flight-chrome-watchdog.service
  if [[ -f "$unit" ]] && grep -q 'FLIGHT_CHROME_WATCHDOG_INTERVAL=180' "$unit" 2>/dev/null \
    && grep -q 'FLIGHT_CHROME_WATCHDOG_RECYCLE_S=0' "$unit" 2>/dev/null; then
    return 0
  fi
  if [[ -x scripts/vps/install-flight-chrome-watchdog.sh ]]; then
    sudo scripts/vps/install-flight-chrome-watchdog.sh || true
    log "reconciled flight Chrome watchdog interval to 180s (recycle stays off)"
  fi
}

stop_hold_watch() {
  if [[ -x scripts/vps/start-px-x11-hold-watch.sh ]]; then
    bash scripts/vps/start-px-x11-hold-watch.sh --stop || true
    log "px-x11-hold-replay-watch left stopped (SCRAPER_PX_X11_REPLAY!=1)"
  else
    pkill -f 'px-x11-hold-replay-watch.sh' 2>/dev/null || true
  fi
}

restart_hold_watch() {
  if ! px_x11_replay_enabled; then
    stop_hold_watch
    return 0
  fi
  # Unlock before spawn so the child cannot inherit the rollout flock on fd 9.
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
  # Recreate frontend when the running container image id != the compose image.
  local want running
  want="$(docker image inspect "${FLYFIX_FRONTEND_IMAGE:-}" --format '{{.Id}}' 2>/dev/null || true)"
  if [[ -z "$want" ]]; then
    # Do not fall back to :local or :latest. Missing SHA image means we cannot
    # safely recreate; leave the running container as-is.
    log "flyfix-frontend wanted image not local (${FLYFIX_FRONTEND_IMAGE:-unset}) — skip recreate"
    return 0
  fi
  running="$(docker inspect flyfix-frontend --format '{{.Image}}' 2>/dev/null || true)"
  if [[ -n "$want" && -n "$running" && "$want" != "$running" ]]; then
    log "flyfix-frontend image drift (running!=wanted) — force recreate"
    docker compose up -d --no-deps --no-build --force-recreate flyfix-frontend
  fi
}

_compose() {
  docker compose "$@"
}

_compose_build() {
  docker compose -f docker-compose.yml -f docker-compose.build.yml "$@"
}

pull_ghcr_images() {
  # Pull first; never recreate until every requested image is local.
  # On failure leave running containers untouched (first-run / auth safety).
  local services=("$@")
  if [[ ${#services[@]} -eq 0 ]]; then
    return 0
  fi
  log "GHCR pull (timeout ${DOCKER_PULL_TIMEOUT_SEC}s): ${services[*]}"
  log "  api=${FLYFIX_API_IMAGE}"
  log "  frontend=${FLYFIX_FRONTEND_IMAGE}"
  log "  scraper=${FLYFIX_SCRAPER_IMAGE}"
  # `timeout` execs an external binary — it cannot invoke a bash function like
  # `_compose`. Call `docker compose` directly so the pull actually runs.
  if ! timeout --signal=TERM "${DOCKER_PULL_TIMEOUT_SEC}s" \
    docker compose pull "${services[@]}"; then
    log "GHCR pull failed — leaving running containers unchanged"
    return 1
  fi
  return 0
}

local_build_images() {
  local services=("$@")
  if [[ ${#services[@]} -eq 0 ]]; then
    return 0
  fi
  # Tag local images and point compose at them for this rollout.
  export FLYFIX_API_IMAGE="${FLYFIX_API_IMAGE:-flyfix-api:local}"
  export FLYFIX_FRONTEND_IMAGE="${FLYFIX_FRONTEND_IMAGE:-flyfix-frontend:local}"
  export FLYFIX_SCRAPER_IMAGE="${FLYFIX_SCRAPER_IMAGE:-flight-scraper:local}"
  # When building only a subset, keep GHCR/local names for the rest unchanged
  # if the caller already exported them; otherwise :local for built services.
  for svc in "${services[@]}"; do
    case "$svc" in
      flyfix-api) FLYFIX_API_IMAGE="flyfix-api:local" ;;
      flyfix-frontend) FLYFIX_FRONTEND_IMAGE="flyfix-frontend:local" ;;
      flight-scraper) FLYFIX_SCRAPER_IMAGE="flight-scraper:local" ;;
    esac
  done
  export FLYFIX_API_IMAGE FLYFIX_FRONTEND_IMAGE FLYFIX_SCRAPER_IMAGE

  mkdir -p "$(dirname "$BUILD_HOST_LOCK")"
  local build_ok=0
  local attempt
  for attempt in 1 2; do
    log "local docker compose build attempt ${attempt}/2 under ${BUILD_HOST_LOCK}: ${services[*]}"
    # Same as GHCR pull: `timeout` cannot exec a bash function.
    if flock "$BUILD_HOST_LOCK" \
      timeout --signal=TERM "${DOCKER_BUILD_TIMEOUT_SEC}s" \
      docker compose -f docker-compose.yml -f docker-compose.build.yml build "${services[@]}"; then
      build_ok=1
      break
    fi
    log "local build attempt ${attempt} failed or exceeded timeout"
    pkill -f 'go build -o flyfix-api' 2>/dev/null || true
  done
  if [[ "$build_ok" != "1" ]]; then
    log "local docker compose build failed after 2 attempts"
    return 1
  fi
  return 0
}

mkdir -p "$STATE_DIR"

# Open the shared rollout lock for flock. Create it world-writable when missing
# (O_CREAT on a new name is allowed). Never reopen an existing lock with O_CREAT.
open_rollout_lock() {
  local path="$1"
  if [[ ! -e "$path" ]]; then
    if ! (umask 000; : >"$path") 2>/dev/null; then
      if command -v sudo >/dev/null 2>&1; then
        sudo -n touch "$path" 2>/dev/null || true
      fi
    fi
  fi
  if [[ -e "$path" ]]; then
    chmod a+rw "$path" 2>/dev/null || sudo -n chmod a+rw "$path" 2>/dev/null || true
  fi
  # Read-only open: bash `exec 9<` does not pass O_CREAT. flock works on this fd.
  exec 9<"$path"
}

if ! open_rollout_lock "$LOCK_FILE"; then
  log "error: cannot open $LOCK_FILE for flock"
  exit 1
fi
chmod a+rw "$LOCK_FILE" 2>/dev/null || sudo -n chmod a+rw "$LOCK_FILE" 2>/dev/null || true
if ! flock -n 9; then
  log "another rollout running — skip"
  exit 0
fi

cd "$APP_ROOT"
apply_cpu_cut_env
# systemd/root can hit "dubious ownership" and exit 128 — keep safe.directory set.
git config --global --get-all safe.directory 2>/dev/null | grep -Fxq "$APP_ROOT" \
  || git config --global --add safe.directory "$APP_ROOT" 2>/dev/null || true
rm -f .git/index.lock

needs_frontend=0
needs_api=0
needs_scraper=0
finish_incomplete=0
PREV_SHA="$(cat "$ROLLOUT_SHA_FILE" 2>/dev/null || true)"

if [[ "$SKIP_GIT_SYNC" == "1" ]]; then
  LOCAL="$(git rev-parse HEAD)"
  REMOTE="$LOCAL"
  log "SKIP_GIT_SYNC=1 — using HEAD ${LOCAL:0:12}"
  needs_frontend=1
  needs_api=1
  needs_scraper=1
else
  git fetch origin main
  LOCAL="$(git rev-parse HEAD)"
  REMOTE="$(git rev-parse origin/main)"

  if [[ "$FORCE_ROLLOUT" == "1" ]]; then
    log "FORCE_ROLLOUT=1 — refreshing api+frontend+scraper"
    needs_frontend=1
    needs_api=1
    needs_scraper=1
    if [[ "$LOCAL" != "$REMOTE" ]]; then
      log "updating ${LOCAL:0:12} → ${REMOTE:0:12}"
      git checkout -f main
      git reset --hard origin/main
    fi
  elif [[ "$LOCAL" == "$REMOTE" ]]; then
    # Keep stamp fresh for health polls even when already current.
    write_state_file "${STATE_DIR}/git-sha" "$LOCAL"
    if [[ -n "$PREV_SHA" && "$PREV_SHA" == "$LOCAL" ]]; then
      default_images_from_sha "$LOCAL"
      persist_image_pins
      reconcile_frontend_container || true
      # Do not restart the X11 Hold watcher on the no-op path. That restart was
      # Sky captcha machinery and ran about once a minute while already current.
      reconcile_pull_main_timer
      reconcile_flight_chrome_watchdog
      log "already current — rollout-sha matches; skip px-x11 hold watch restart"
      exit 0
    fi
    # Git is current but rollout never finished. Finish from last successful
    # rollout, or refresh all Fly-Fix images.
    finish_incomplete=1
    if [[ -n "$PREV_SHA" && "$PREV_SHA" != "$LOCAL" ]] \
      && git cat-file -e "${PREV_SHA}^{commit}" 2>/dev/null; then
      log "incomplete rollout — finishing ${PREV_SHA:0:12} → ${LOCAL:0:12}"
      mark_changed_paths "$PREV_SHA" "$LOCAL"
    else
      log "incomplete rollout — missing/invalid rollout-sha; refreshing api+frontend+scraper"
      needs_frontend=1
      needs_api=1
      needs_scraper=1
    fi
  else
    log "updating ${LOCAL:0:12} → ${REMOTE:0:12}"
    mark_changed_paths "$LOCAL" "$REMOTE"
  fi

  if [[ "$FORCE_ROLLOUT" != "1" && "$finish_incomplete" != "1" && "$LOCAL" != "$REMOTE" ]]; then
    git checkout -f main
    git reset --hard origin/main
  fi
fi
log "refresh frontend=$needs_frontend api=$needs_api scraper=$needs_scraper"

# Stamp immediately after git lands so Ship health/SSH can observe the SHA while
# image pull/recreate continues. rollout-sha is written only after compose succeeds.
SHA="$(git rev-parse HEAD)"
write_state_file "${STATE_DIR}/git-sha" "$SHA"
log "git landed — stamped git-sha=$SHA (image rollout continues)"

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
reconcile_pull_main_timer

refresh_args=()
[[ "$needs_api" == "1" ]] && refresh_args+=(flyfix-api)
[[ "$needs_frontend" == "1" ]] && refresh_args+=(flyfix-frontend)
[[ "$needs_scraper" == "1" ]] && refresh_args+=(flight-scraper)

_use_ghcr="$FLYFIX_USE_GHCR"
if [[ "$FLYFIX_LOCAL_BUILD" == "1" ]]; then
  _use_ghcr=0
fi

# Always pin to this commit before any compose up. GHA may already export SHA
# tags; :latest and older SHA pins are rewritten so the timer cannot drift.
# Persist .env only after recreate succeeds so a failed pull cannot point boot
# compose at images that never landed.
default_images_from_sha "$SHA"

if [[ ${#refresh_args[@]} -eq 0 ]]; then
  log "no image inputs changed — skip image pull/build"
else
  if [[ "$_use_ghcr" == "1" ]]; then
    if ! pull_ghcr_images "${refresh_args[@]}"; then
      # Do not remove or recreate running containers when pull fails.
      log "ERROR: GHCR pull failed; aborting before recreate (containers left running)"
      log "Emergency local build: FLYFIX_LOCAL_BUILD=1 FLYFIX_USE_GHCR=0 $0"
      exit 1
    fi
  else
    log "local build path (FLYFIX_USE_GHCR=0 or FLYFIX_LOCAL_BUILD=1)"
    if ! local_build_images "${refresh_args[@]}"; then
      exit 1
    fi
  fi
fi

# Recreate only Fly-Fix services. Never touch apartment-monitor or other stacks.
wait_for_quiet_dockerd
up_args=(flight-scraper flyfix-api flyfix-frontend)
_compose up -d --remove-orphans --no-deps --no-build "${up_args[@]}"
# Force recreate refreshed services so a previously-stuck container cannot keep
# serving a stale image ID while the wanted tag already moved on.
# Prefer scraper-first when both API and scraper refresh: a mid-search SIGKILL
# of flight-scraper surfaces as Post … EOF on the API.
if [[ ${#refresh_args[@]} -gt 0 ]]; then
  recreate_ordered=()
  for svc in flight-scraper flyfix-api flyfix-frontend; do
    for built in "${refresh_args[@]}"; do
      if [[ "$built" == "$svc" ]]; then
        recreate_ordered+=("$svc")
        break
      fi
    done
  done
  if [[ ${#recreate_ordered[@]} -gt 0 ]]; then
    wait_for_quiet_dockerd
    _compose up -d --no-deps --no-build --force-recreate "${recreate_ordered[@]}"
  fi
fi
sleep 3
if ! flyfix_containers_running; then
  log "Fly-Fix container not running — force recreate trio"
  wait_for_quiet_dockerd
  _compose up -d --no-deps --no-build --force-recreate "${up_args[@]}"
  sleep 3
fi
if ! flyfix_containers_running; then
  log "ERROR: Fly-Fix containers still not running after recreate"
  _compose ps -a || true
  exit 1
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
default_images_from_sha "$SHA"
persist_image_pins
write_state_file "${STATE_DIR}/git-sha" "$SHA"
write_state_file "$ROLLOUT_SHA_FILE" "$SHA"
log "shipped $SHA (rollout-sha stamped)"
_compose ps -a
if docker ps --format '{{.Names}}' | grep -qx flight-scraper; then
  docker exec flight-scraper node scripts/warm-flight-chrome.js || true
fi
if px_x11_replay_enabled; then
  restart_hold_watch
else
  stop_hold_watch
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
