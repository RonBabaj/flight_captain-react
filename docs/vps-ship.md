# VPS ship (GHCR)

Fly-Fix images (`flyfix-api`, `flyfix-frontend`, `flight-scraper`) are **built
in GitHub Actions** and pushed to GitHub Container Registry. The VPS only
**pulls** those images and recreates the Fly-Fix containers — it does not
compile Go / Expo / Playwright on the shared Docker daemon (also used by
apartment-monitor).

## Services that previously built on the VPS

| Compose service   | Context                      | GHCR image                                              |
|-------------------|------------------------------|---------------------------------------------------------|
| `flight-scraper`  | `services/flight-scraper`    | `ghcr.io/ronbabaj/flight_captain-react-flight-scraper`  |
| `flyfix-api`      | `backend`                    | `ghcr.io/ronbabaj/flight_captain-react-flyfix-api`      |
| `flyfix-frontend` | `frontend`                   | `ghcr.io/ronbabaj/flight_captain-react-flyfix-frontend` |

Each image is tagged `:<commit-sha>` and `:latest` (names lowercased).

## Flow (push to `main` or `workflow_dispatch`)

1. **build** job (matrix) — `docker buildx` with GHA layer cache per service,
   push the three GHCR images. Auth: `GITHUB_TOKEN` with `packages: write`.
2. **ship** job — SSH into the VPS, `git fetch` the commit, then:
   - `docker login ghcr.io` using the workflow token on **stdin**
     (never argv; no long-lived GHCR secret)
   - `scripts/vps/pull-main.sh` with `FORCE_ROLLOUT=1` / `SKIP_GIT_SYNC=1` →
     `compose pull` then `up -d --no-build --force-recreate` for **only**
     `flight-scraper`, `flyfix-api`, `flyfix-frontend`
   - existing heal/setup: Flight Chrome skip-if-up, watchdog install (healthy
     probe every 180s, heal-on-failure, recycle stays 0), scraper CPU-cut env
     (`SCRAPER_WARM_ON_START=0`, `SCRAPER_SKY_HOME_KEEPALIVE_MS=0`,
     `SCRAPER_PX_X11_REPLAY=0`), `flyfix-pull-main.timer` every 12 minutes,
     edge proxy ensure. The already-current pull-main path does not restart
     the X11 Hold watcher.
   - status/log under `/var/lib/flight-scraper/gha-ship.*`
3. **confirm** — public health `gitSha` (and SSH stamp fallback) **plus** SSH
   inspect that `flyfix-api` / `flyfix-frontend` / `flight-scraper` are running
   `ghcr.io/...:<expect-sha>` images. `:latest` is not accepted: a stale local
   `:latest` can leave the frontend on an old UI while `/health` gitSha already
   matches. A matching gitSha alone is not enough (local builds can stamp the
   same SHA without a GHCR pull).

Rollout flock: `/var/lock/flyfix-pull-main.lock` (shared by root timer and the
SSH ship user). Do not use a root-owned lock under `/var/lib/flight-scraper`.
Open an existing lock without `O_CREAT` (`exec 9<`). Ubuntu
`fs.protected_regular=2` rejects bash `>` / `<>` on a `/var/lock` file owned by
the other ship user, even when the mode is `0666`.
State stamps (`git-sha`, `rollout-sha`) are rewritten with shared mode so both
users can update them. Before `compose up`, pull-main waits for other stacks'
compose pull/up (without interrupting them) so Fly-Fix containers are not left
in `Created`.

Secrets unchanged: `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY`.

Apartment-monitor (`/opt/apps/apartment-monitor`), its Chrome watchdog, and CDP
on `:9222` / `:9223` are never stopped, rebuilt, or restarted by this path.
Flight Chrome profile is left alone when CDP is already up.

## Local / emergency build on the VPS

If GHCR is unreachable:

```bash
cd /opt/apps/flight_captain-react
FLYFIX_USE_GHCR=0 FLYFIX_LOCAL_BUILD=1 bash scripts/vps/pull-main.sh
# or:
flock /var/lock/vps-docker-build.lock \
  docker compose -f docker-compose.yml -f docker-compose.build.yml \
  up -d --build --remove-orphans flight-scraper flyfix-api flyfix-frontend
```

That tags `*:local` images and does not require GHCR login. The host lock
queues against apartment-monitor local builds on the same dockerd.

## First production run after merge

- The workflow only runs on `main` (or manual dispatch). Merging this change
  is what triggers the first GHCR build + VPS pull.
- Ensure each new GHCR package is pullable by the workflow token (same-repo
  `GITHUB_TOKEN` is enough for private packages owned by the repo). If a
  package was created under a user/org with restricted visibility, set package
  access so this repository's Actions can read it
  (GitHub → Packages → each `flight_captain-react-*` package → Package
  settings → Manage Actions access).
- **First-run safety:** `pull-main` / ship **pulls all images first**. If any
  pull fails, running containers are left untouched (no recreate, no remove).
  Only after a successful pull does compose recreate Fly-Fix services.
- Do **not** interrupt a detached on-VPS `docker build` or the running Fly-Fix
  containers while waiting for the first Actions ship; after merge, the GHCR
  path replaces on-VPS builds going forward.
- The pull-main timer still syncs git and **pins** `FLYFIX_*_IMAGE` to the
  checked-out git SHA (written into the project `.env`). It must not recreate
  Fly-Fix containers from `:latest`. Without GHCR credentials on the host it
  will **not** tear down containers when the SHA tag cannot be pulled; use the
  emergency local-build commands above, or re-run the Actions ship so SSH
  can `docker login` with a fresh token.
- Ship SSH needs inbound TCP/22 from the GitHub-hosted runner. If every
  `ssh` attempt times out, the VPS keeps the previous on-disk
  `scripts/vps/pull-main.sh` and `flyfix-pull-main.timer` cannot pick up a
  lock-open fix until a later ship (or git sync) lands. Confirm the runner
  IP appears in `journalctl -u ssh` before treating the merge as live.

## Unchanged on the VPS

- `backend/.env` secrets and other keys, volumes (`backend-data`, `/var/lib/flight-scraper`)
- healthchecks, exposed ports, `proxy` network
- Flight Chrome profile / skip-if-up / watchdog daemon (interval 180s)
- edge/nginx proxy ensure
- pull-main writes only the three CPU-cut keys above to `backend/.env` and root `.env`
- apartment-monitor stack and CDP helpers
