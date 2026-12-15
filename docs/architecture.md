# Fly-Fix architecture (deep dive)

Verified from repo code/config and a **read-only** VPS inspection on 2026-12-08 (Asia/Jerusalem). Anything not confirmed is marked **UNVERIFIED**.

**Keep in sync:** when architecture changes, follow [`.cursor/skills/architecture-map/SKILL.md`](../.cursor/skills/architecture-map/SKILL.md). High-level overview also lives in the root [README](../README.md#architecture). Self-contained browseable copy: [architecture.html](./architecture.html).

---

## 1. System overview

Fly-Fix is a flight metasearch: Expo/React Native web UI → Go API → parallel providers (Google Flights2 via RapidAPI with SerpAPI fallback; multisite Playwright scraper for Kiwi + Skyscanner). Production runs on a single Ubuntu VPS behind nginx-proxy-manager.

```text
Browser (fly-fix.com)
    │  HTTPS
    ▼
nginx-proxy-manager (:80/:443) ──► flyfix-frontend (:80)
                 │
                 └──► api.fly-fix.com ──► flyfix-api (:8080)
                                              │
                      ┌───────────────────────┼───────────────────────┐
                      ▼                       ▼                       ▼
               RapidAPI GF2            SerpAPI (fallback /     flight-scraper (:3099)
               google-flights2         booking match)                 │
                                                                      │ CDP :9224 (gateway)
                                                                      ▼
                                                         Flight Chrome on Xvfb :99
                                                         profile /var/lib/flight-scraper-chrome
                                                         (same display as Facebook Chrome)
```

---

## 2. Frontend

| Item | Verified |
|------|----------|
| Stack | Expo ~52, RN 0.76.3, react-native-web, TypeScript, React Navigation native-stack, Zustand |
| Entry | `frontend/App.tsx` — Theme / Locale / RuntimeConfig / Auth + `NavigationContainer` |
| API base | `EXPO_PUBLIC_API_BASE_URL` (prod build sets `https://api.fly-fix.com`) |

### Routes (web deep links)

| Path | Screen |
|------|--------|
| `/` | Landing |
| `/search` | Search form |
| `/search/results` | Results (poll session) |
| `/search/explore` | Explore (Anywhere) |
| `/monthly-deals` (+ `/results`) | Monthly deals |
| `/dynamic-destinations` | Open-jaw / multi-leg → shared Results |
| `/settings`, `/account`, `/login`, `/register`, `/admin…` | Account / admin |
| `/privacy`, `/terms`, `/contact` | Legal |

### Search flow

1. Form → `searchActions.beginSearch` → navigate to Results (session create deferred).
2. Results mounts → `POST /api/search/sessions` (`createSearchSessionWithRetry`, timeout 320s).
3. Poll `GET /api/search/sessions/{id}` until `COMPLETE` / `FAILED` (or ~12 min PENDING budget).
4. Client caches COMPLETE first page in memory + `localStorage` (`flight_captain_results_v2_*`).

### i18n / RTL

- Languages: `en` | `he` | `ru` (`frontend/src/data/translations.ts`).
- `isRTL` when language is Hebrew; root `direction: rtl|ltr` via `RTLWrapper`.
- Bidirectional helpers for Latin flight data inside Hebrew UI (`frontend/src/utils/bidi.ts`).

### Results UI

- Cards: `FlightResultCard.tsx` — times, price, route path, cabin, Details CTA.
- Modal: `FlightDetailsModal.tsx` — legs/segments, booking resolve hops.
- Chrome: `SortBar`, `FiltersPanel`, skeletons, source/status banners, cheaper-cities section.
- Theme tokens: aviation navy + cloud paper; **current** CTAs use `signalViolet` (coral kept as legacy) — `frontend/src/theme/tokens.ts`.

**UNVERIFIED:** whether `@react-navigation/bottom-tabs` is used anywhere (dependency present; RootNavigator is stack-only).

---

## 3. Backend API

Mux registered in `backend/server.go` `main()`:

| Path | Role |
|------|------|
| `POST /api/search/sessions` | Create search → `PENDING`, async finalize |
| `GET /api/search/sessions/{id}` | Poll results / progress |
| `GET /api/deals/month` | Monthly calendar deals |
| `GET /api/explore` | Anywhere destinations (cache + live GF2 + estimates) |
| `GET /api/flights/details` | Deal/search details |
| `GET /api/airports/search` | Autocomplete |
| `GET /api/out/booking`, affiliate/* | Booking redirect / clicks |
| `POST /api/booking/resolve` | Partner checkout resolve |
| `GET/POST /api/auth/*`, `/api/admin/*`, `/api/runtime-config` | Auth / admin / runtime flags |
| `GET /health`, `/api/health` | Readiness + provider flags |

### Session lifecycle

```text
POST create → memory map + SQLite persist
     │
     ▼
PENDING ──(first provider with options)──► PARTIAL
     │
     ├─ SearchAllWithProgress (providers parallel)
     │
     ▼
COMPLETE (normalized FlightOptions)   or   FAILED
```

- Hot cache TTL ~25 min (`SearchSessionTtlMinutes` runtime config).
- Durable store: SQLite `data/sessions.db` (`SESSION_DB_PATH`); retention opt-in via `SESSION_RETENTION_HOURS` (0 = forever).
- Finalize context timeout: **8 minutes**.

Contracts: [`backend/backend_api_contracts.md`](../backend/backend_api_contracts.md).

---

## 4. Caches

| Name | Owner | Key (shape) | TTL | Notes |
|------|-------|-------------|-----|-------|
| **Route cache** (Sky governor) | `skyGovernor.js` | `ORIG\|DEST\|dep\|ret\|pax\|cabin\|bags` | fresh 10m / stale 30m | Disk `/var/lib/flight-scraper/sky-result-cache.json`; never caches empty/PX |
| **OTA bundle / route cache** | `ota_scraper_provider.go` | `ota\|…\|sites\|pax\|…` | ~10m (`KIWI_CACHE_TTL_MIN` / budget) | Skip write if incomplete sites; wipe on `sky-wall-cleared-gen`; cache hit restores siteStats via `markSiteStatsCacheHit` |
| **siteStats** | last scrape snapshot on `OtaScraperProvider` | n/a | none | Per-site status: live/cached/stale/paced/queued/quiet/error/empty |
| **GF2 cache** | `googleflights2_provider.go` | OD/dates/cabin/bags (+ open-jaw fields) | ~10m (budget can raise to 45m) | Skip incomplete classic RT |
| Explore price | `explore_cache.go` | `v2\|origin\|dest\|…` | 24h | Separate from search |
| Month deals | `server.go` | monthDealsCache* | runtime TTL (~90s default) | Short dedupe |
| Booking resolve | `booking_resolve.go` | resolve keys | `BOOKING_RESOLVE_CACHE_TTL_MIN` | Negative TTL separate |

Canonical Sky + cache ownership: [`services/flight-scraper/docs/sky-session-state.md`](../services/flight-scraper/docs/sky-session-state.md).

---

## 5. Providers

`FLIGHT_PROVIDERS` → `search.NewRegistryFromEnv` (`backend/search/registry.go`).

| Provider name | Implementation | Upstream |
|---------------|----------------|----------|
| `googleflights2` | `GoogleFlights2Provider` | RapidAPI `google-flights2`; **SerpAPI** `engine=google_flights` when RapidAPI returns empty usable itineraries (`GF2_SERPAPI_FALLBACK`, needs `SERPAPI_API_KEY`) |
| `multisite` | `OtaScraperProvider` | `POST http://flight-scraper:3099/v1/search` — sites from `FLIGHT_SCRAPER_SITES` (default `kiwi`; World Airfares MCP auto-appended when enabled; Skyscanner CDP opt-in) |

Compose prod default: `FLIGHT_PROVIDERS=multisite,googleflights2`. Providers run in parallel; one failure does not fail the session unless all fail with zero results. Multisite soft timeout default 360s (×2 if serial sites).

---

## 6. Multisite scraper & Flight Chrome

Service: `services/flight-scraper` (Express on **3099**).

| Route | Role |
|-------|------|
| `GET /health` | CDP mode, warm, governor snapshot |
| `GET /v1/sky-governor` | Auth’d governor snapshot |
| `POST /v1/search` | Scrape Kiwi / Skyscanner / Expedia |
| `POST /v1/resolve-partners` | Booking panel → checkout URLs |

- Playwright attaches over CDP to **Flight Chrome** (`SCRAPER_CDP_URLS` → host gateway **:9224**).
- Host Chrome listens **127.0.0.1:9223**; gateway **:9223** is apartment-monitor Facebook — scrapers must not use it.
- Tabs: sticky reuse (`SCRAPER_SKY_FRESH_TAB=0`); Kiwi-before-Sky serial CDP; `cdpLock` serializes connect.
- Keepalive: `skyHomeKeepalive.js` parks bare home after scrapes / idle; during post-restart quarantine it may **soft-touch** an existing home but must **not** CDP-`goto` Sky (`cold_chrome_no_goto`).
- Governor: budget 3 nav / 10m, pace 120s, post-clear quiet 5m, defer without sleeping on CDP; **does not enqueue refresh** on `cold_chrome` / `quiet` defer (avoids burning the first post-quarantine deep-link into PX).
- Heal: files under `/var/lib/flight-scraper` (`cdp-heal-request`, `search-busy`, `chrome-restarted-at`); cold window default 15m.

### Post-restart Sky quarantine & keepalive (#316–#326)

After a Flight Chrome **process** recycle (watchdog/heal), sticky cookies survive but CDP gotos are PX-hot:

| Piece | Behavior |
|-------|----------|
| Stamp | `chrome-restarted-at` only (not `sky-quiet-until`) |
| Quarantine length | cold window (**15m**, `SCRAPER_CHROME_COLD_MS`) + idle-rewarm (**~45m**, `SCRAPER_SKY_IDLE_REWARM_MS`) via `postRestartQuarantineMs` / `chromePostRestartRemainingMs` |
| Nav gate | `canNavigateNow` returns `cold_chrome` with full remaining `waitMs` — UI shows **warming**, not blocked |
| Keepalive in cold | soft-touch home only; never Playwright park/reload/goto (`cold_chrome_no_goto`) |
| Boot | Chrome starts on bare Skyscanner home (native startup URL), not `about:blank`; session-restore junk tabs cleared on start |
| Deep-link rules | dated gotos refused until quarantine ends; same-scrape park-from-blank then deep-link refused (`refused_fresh_park`); post-cold home reload required before first deep-link |
| Block clear | Hold PASS / live offers sync `sky-block-until` to `0` in-memory so Node sees clear without restart |

### Sky session state (summary)

See full model: [`sky-session-state.md`](../services/flight-scraper/docs/sky-session-state.md).

Tab states: `warm_home` → `listing_match` → (PX) `walled`; mismatches/blank park to home. Nav gate reasons: `quiet` | `cold_chrome` | `paced` | `queued`. Reputation block (`sky-block-until`) ≠ quiet.

### PerimeterX

- Prod: `SCRAPER_PX_SOLVE_ATTEMPTS=0` — **no CDP mouse Hold** (burns sticky session).
- Clear path: human VNC or host **X11 Δt replay** (`scripts/vps/px-x11-hold-replay.py` + `px-x11-hold-replay-watch.sh` on `DISPLAY=:99`), never CDP.
- On clear: write `sky-quiet-until` (post-clear) + bump `sky-wall-cleared-gen` so API OTA cache invalidates sticky wall notes.
- Rolling caps: window + ceiling envs `SCRAPER_PX_X11_REPLAY_*` (names only in README/.env.example).

Sticky ops guide: [`scripts/vps/STICKY_FLIGHT_CHROME.md`](../scripts/vps/STICKY_FLIGHT_CHROME.md).

---

## 7. VPS topology (verified 2026-12-08)

| Piece | Observation |
|-------|-------------|
| App root | `/opt/apps/flight_captain-react` |
| Containers | `flyfix-frontend`, `flyfix-api`, `flight-scraper` on external Docker network `proxy`; `nginx-proxy-manager` |
| Domains | `fly-fix.com` / `www` → `flyfix-frontend:80`; `api.fly-fix.com` → `flyfix-api:8080` |
| Display | Xvfb **:99** + x11vnc localhost:5900 |
| Flight Chrome | `fbmonitor`, `--user-data-dir=/var/lib/flight-scraper-chrome`, CDP **9223** → socat/gateway **9224** |
| Facebook Chrome | Separate profile `/home/fbmonitor/chrome-profile`, CDP **9222** → gateway **9223**; **shares :99** with Flight Chrome |
| systemd | `flyfix-flight-stack.service`, `flyfix-flight-chrome-watchdog.service`, `ensure-edge-proxy`, apartment-monitor chrome/cdp-proxy units |
| X11 watcher | `px-x11-hold-replay-watch.sh` process observed running |
| State dir | `/var/lib/flight-scraper/` — quiet-until, nav-log, result-cache, wall-cleared-gen, block-until, etc. |

**UNVERIFIED:** exact live `.env` values (names present; values not recorded). Whether Facebook Chrome process env literally exports `DISPLAY=:99` (process listing shows Flight Chrome with `DISPLAY=:99`; both use same Xvfb; `/proc/.../environ` not readable without elevated access).

---

## 8. CI / CD

| Workflow | Trigger | Role |
|----------|---------|------|
| `.github/workflows/ci.yml` | push/PR to `main` | Go `search` tests; frontend phrase/hooks checks; verify scripts |
| GitHub Actions **Ship to VPS** (YAML under `.github/workflows/`) | push to `main` (+ `workflow_dispatch`) | Build/push `ghcr.io/ronbabaj/flight_captain-react-{flyfix-api,flyfix-frontend,flight-scraper}:<sha>` (and `:latest`) with buildx + GHA cache; SSH: `docker login` via stdin, `compose pull` + `up --no-build` for Fly-Fix only, ensure Flight Chrome/watchdog, warm scrape, ensure edge proxy (see `docs/vps-ship.md`) |

GitHub Actions secrets (names): `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY`. GHCR uses `GITHUB_TOKEN` (`packages: write`); no long-lived GHCR secret.

Concurrency group serializes rollouts (`cancel-in-progress: true`). SSH ship retries with backoff; health `gitSha` wait remains as confirmation.

**Note:** merging to `main` triggers a GHCR build + VPS pull (not an on-VPS `docker build`). Host Flight Chrome is skip-if-up / not wiped by routine rollouts; post-restart Sky quarantine still applies if Chrome does recycle. Host `scripts/vps/pull-main.sh` timer still syncs `main`; emergency local builds use `docker-compose.build.yml` under `/var/lock/vps-docker-build.lock`.

---

## 9. Env vars & secrets (names only)

Primary list: [`backend/.env.example`](../backend/.env.example). Additional compose/scraper names in `docker-compose.yml` and `services/flight-scraper/README.md`.

Notable groups:

- **Providers / budget:** `FLIGHT_PROVIDERS`, `FLIGHT_BUDGET_MODE`, `GOOGLEFLIGHTS2_*`, `GF2_SERPAPI_FALLBACK`, `SERPAPI_API_KEY`
- **Scraper:** `FLIGHT_SCRAPER_URL`, `FLIGHT_SCRAPER_TOKEN`, `FLIGHT_SCRAPER_SITES`, `SCRAPER_CDP_URLS`, `SCRAPER_SKY_*`, `SCRAPER_PX_*`
- **Chrome host:** `FLIGHT_CHROME_PROFILE_DIR`, `FLIGHT_CHROME_SKIP_IF_UP`, heal/busy paths
- **Auth / affiliate:** `ADMIN_*`, `AFFILIATE_ID`, `AFF_ID_*`
- **Sessions:** `SESSION_DB_PATH`, `SESSION_RETENTION_HOURS` (code; not all in `.env.example`)
- **Frontend build:** `EXPO_PUBLIC_API_BASE_URL`
- **GitHub:** `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY`

---

## 10. Failure modes & known risks

| Risk | Mitigation / behavior |
|------|------------------------|
| Skyscanner PerimeterX captcha-v2 | Sticky Chrome + governor pacing + X11/VNC Hold; never cold fresh tabs in prod |
| Burst searches (~8/2min) re-arm PX | Governor budget/quiet; product must not ask users to slow down |
| Cold Chrome after watchdog recycle | 15m cold defer; prefer cache |
| Dual caches (governor vs API OTA) disagree one cycle | Documented in sky-session-state; wall-cleared-gen wipe |
| GF2 RapidAPI empty while inventory exists | SerpAPI google_flights fallback |
| Multisite soft timeout / hung CDP | Soft timeout; serial Kiwi→Sky; search-busy blocks heal mid-scrape |
| roll out mid sticky session | Compose up can restart scraper; Chrome skip-if-up helps; still disruptive to soak tests |
| Host nginx binding 80/443 | Breaks NPM TLS — `ensure-edge-proxy.sh` masks host nginx |
| Residential proxy | Disabled by preference; empty `SCRAPER_PROXY_URL` |
| Shared :99 with Facebook | X11 replay must focus Flight Chrome window, not FB |

---

## 11. Sequence: one search end-to-end

```mermaid
sequenceDiagram
  participant U as Browser
  participant FE as flyfix-frontend
  participant API as flyfix-api
  participant GF2 as RapidAPI/SerpAPI
  participant SCR as flight-scraper
  participant CH as Flight Chrome CDP

  U->>FE: Submit search
  FE->>API: POST /api/search/sessions
  API-->>FE: {id, PENDING}
  FE->>API: GET /api/search/sessions/{id} (poll)
  par Providers
    API->>GF2: Search (cache/rate-limit)
    GF2-->>API: offers or SerpAPI fallback
    API->>SCR: POST /v1/search (Bearer)
    SCR->>CH: CDP Kiwi then Sky (governor)
    alt Sky allowed
      CH-->>SCR: listing JSON/DOM
    else quiet/pace/budget/wall
      SCR-->>API: deferred/cached/sky:0 + siteStats
    end
  end
  API-->>FE: PARTIAL then COMPLETE
  FE-->>U: FlightResultCard list
```

---

## 12. State diagram: Sky session

```mermaid
stateDiagram-v2
  [*] --> warm_home: keepalive / park
  warm_home --> listing_match: governed goto OK
  listing_match --> warm_home: parse + park/keepalive
  listing_match --> walled: PerimeterX
  blank --> warm_home: park (never deep-link)
  listing_mismatch --> warm_home: park
  walled --> quiet_postclear: Hold PASS (X11/VNC)
  walled --> quiet_exhaust: attempts exhausted
  quiet_postclear --> warm_home: quiet elapsed + block cleared
  quiet_exhaust --> walled: block may remain
  [*] --> cold_chrome: Chrome restart stamp (quarantine = cold + rewarm)
  cold_chrome --> warm_home: quarantine elapsed + home touch

  note right of warm_home
    Nav denied while quiet / cold_chrome / paced / budget
    → serve governor cache or sky:0 status (no refresh enqueue on cold/quiet)
  end note
```

---

## 13. Key links

| Doc / path | Why |
|------------|-----|
| [README § Architecture](../README.md#architecture) | High-level diagram + summary |
| [architecture.html](./architecture.html) | Offline HTML with diagrams |
| [architecture-map.md](./architecture-map.md) | Graphify cross-lang path cites |
| [sky-session-state.md](../services/flight-scraper/docs/sky-session-state.md) | Sky tab + governor ownership |
| [STICKY_FLIGHT_CHROME.md](../scripts/vps/STICKY_FLIGHT_CHROME.md) | Flight Chrome vs FB parity |
| [flight-scraper README](../services/flight-scraper/README.md) | Scraper ops |
| [backend_api_contracts.md](../backend/backend_api_contracts.md) | API shapes |
| [backend/.env.example](../backend/.env.example) | Env names |
| [docker-compose.yml](../docker-compose.yml) | Compose services |
| GitHub Actions **Ship to VPS** (`.github/workflows/`) | Production VPS rollout |
| [architecture-map skill](../.cursor/skills/architecture-map/SKILL.md) | How to refresh these docs |
