# Fly-Fix architecture map (graphify cross-links)

This document exists so graphify can mint **cross-language `references` edges**
between the frontend, Go backend, Node scraper, VPS scripts, and deploy workflow. <!-- pragma: allowlist secret -->
Cite symbols with `path::Name` so resolution is EXTRACTED, not guessed.

## Search request path (browser → API → providers → scraper)

1. UI results chrome: `frontend/src/features/flight-search/components/FlightResultCard.tsx::FlightResultCard`
2. Session API client: `frontend/src/api/search.ts::createSearchSession` and
   `frontend/src/api/search.ts::getSearchSessionResults` via `frontend/src/api/client.ts`
3. Backend HTTP routes registered in `backend/server.go` —
   `backend/server.go::handleCreateSession`, `backend/server.go::handleGetSession`
   (`/api/search/sessions`)
4. Multi-provider registry: `backend/search/registry.go` coordinating
   `backend/search/providers.go::Provider` implementations
5. Multisite OTA scraper provider: `backend/search/ota_scraper_provider.go::OtaScraperProvider`
   posts to flight-scraper `/v1/search` (`backend/search/ota_scraper_provider.go::Search`)
6. Scraper HTTP entry: `services/flight-scraper/src/server.js` →
   `services/flight-scraper/src/scrape.js`
7. Site scrapers: `services/flight-scraper/src/sites/kiwi.js::scrapeKiwi`,
   `services/flight-scraper/src/sites/skyscanner.js`

## Skyscanner governor + route cache + siteStats

- Governor: `services/flight-scraper/src/browser/skyGovernor.js::runGovernedSkyScrape`,
  `services/flight-scraper/src/browser/skyGovernor.js::skyRouteKey`,
  `services/flight-scraper/src/browser/skyGovernor.js::getCacheEntry`
- Pace / quiet: `services/flight-scraper/src/browser/skyPace.js`
- Backend publishes per-site outcomes as `siteStats`:
  `backend/search/ota_scraper_provider.go::siteStatsFromScrapeResults`,
  `backend/search/ota_scraper_provider.go::LastSiteStats`,
  `backend/search/providers.go::ProviderSiteStat`
- UI banner: `frontend/src/components/search/SearchSourcesBanner.tsx`
- Tests: `backend/search/sky_governor_stats_test.go`

## GF2 provider + SerpAPI fallback

- Provider: `backend/search/googleflights2_provider.go::GoogleFlights2Provider`,
  `backend/search/googleflights2_provider.go::Search`
- SerpAPI fallback: `backend/search/gf2_serpapi_fallback.go::gf2SerpAPIFallbackEnabled`
- Market / deals helpers: `backend/search/gf2_market.go`, `backend/gf2_deals.go`

## Kiwi provider (scraper + normalize)

- Scrape: `services/flight-scraper/src/sites/kiwi.js::scrapeKiwi`
- Places / parse: `services/flight-scraper/src/sites/kiwiPlaces.js`,
  `services/flight-scraper/src/sites/kiwiParse.js`
- Backend normalize: `backend/search/kiwi_normalize.go`

## Chrome keepalive (Sky home + warm loop) + watchdogs

"Keepalive" means keeping Flight Chrome / Skyscanner home warm (not HTTP Keep-Alive):

- Sky home keepalive: `services/flight-scraper/src/browser/skyHomeKeepalive.js::startSkyHomeKeepaliveLoop`,
  `services/flight-scraper/src/browser/skyHomeKeepalive.js::runSkyHomeKeepaliveOnce`,
  `services/flight-scraper/src/browser/skyHomeKeepalive.js::keepaliveIntervalMs`,
  soak script `services/flight-scraper/scripts/sky-home-keepalive-soak.js`
- Warm loop: `services/flight-scraper/src/warm.js::startWarmLoop`,
  `services/flight-scraper/src/warm.js::warmAll`,
  `services/flight-scraper/src/warmPolicy.js`
- One-shot warm script: `services/flight-scraper/scripts/warm-flight-chrome.js`
- Watchdog: `scripts/vps/flight-chrome-watchdog.sh`,
  `scripts/vps/install-flight-chrome-watchdog.sh`,
  `scripts/vps/ensure-flight-chrome.sh`

## X11 Hold replay (PerimeterX captcha-v2)

- Replay: `scripts/vps/px-x11-hold-replay.py::run_once`,
  `scripts/vps/px-x11-hold-replay.py::hold_pause_preflight`
- Watcher: `scripts/vps/px-x11-hold-replay-watch.sh`
- Tests: `scripts/vps/tests/test_px_x11_hold_replay.py`
- Sticky chrome notes: `scripts/vps/STICKY_FLIGHT_CHROME.md`

## i18n / RTL

- Locale + `t()`: `frontend/src/context/LocaleContext.tsx::LocaleProvider`,
  `frontend/src/context/LocaleContext.tsx::useLocale`
- Strings: `frontend/src/data/translations.ts`
- Bidi helpers: `frontend/src/utils/bidi.ts::isolateLTR`
- App RTL wrapper: `frontend/App.tsx::RTLWrapper`
- Skill: `.cursor/skills/flyfix-rtl-bidi/SKILL.md`

## Theme / results chrome

- Tokens: `frontend/src/theme/tokens.ts`, `frontend/src/theme/ThemeContext.tsx::useTheme`
- Results screen: `frontend/src/features/flight-search/screens/ResultsScreen.tsx::ResultsScreen`
- Design skill: `.cursor/skills/flyfix-ui-ux/SKILL.md`

## Deploy / docker / nginx <!-- pragma: allowlist secret -->

- Workflow: `.github/workflows/deploy.yml` <!-- pragma: allowlist secret -->
- CI: `.github/workflows/ci.yml`
- Compose: `docker-compose.yml` (wires `FLIGHT_SCRAPER_URL`, CDP, PX X11 env)
- Dockerfiles (extensionless originals + indexed markdown mirrors):
  `docs/infra/backend-dockerfile.md` → `backend/Dockerfile`,
  `docs/infra/frontend-dockerfile.md` → `frontend/Dockerfile`,
  `docs/infra/flight-scraper-dockerfile.md` → `services/flight-scraper/Dockerfile`
- Frontend nginx (config files + mirrors):
  `docs/infra/frontend-nginx.md` → `frontend/nginx.conf`,
  `docs/infra/hostinger-nginx-spa.md` → `frontend/hostinger-nginx-spa.conf`
- Edge proxy: `infra/nginx-proxy-manager/docker-compose.yml`,
  `infra/nginx-proxy-manager/README.md`
- VPS stack helpers: `scripts/vps/ensure-flight-stack.sh`,
  `scripts/vps/sync-edge-stack.sh`, `scripts/vps/ensure-edge-proxy.sh`

## Cursor rules (agent behavior)

- Sky block ownership: `.cursor/rules/sky-block-own.mdc`
- Merge/deploy verify: `.cursor/rules/merge-deploy-verify.mdc` <!-- pragma: allowlist secret -->
- UI language: `.cursor/rules/flyfix-ui-ux.mdc`
- Graphify usage: `.cursor/rules/graphify.mdc` (install artifact; not ingested into the graph)

## Refresh

After changing application code or this map: run `graphify update .` from the repo root
(AST-only, no API key). Full force rebuild: `graphify update . --force`.
See `docs/GRAPHIFY.md`.
