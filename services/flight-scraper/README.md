# Flight scraper (multisite)

Self-hosted **Playwright** service for **Kiwi**, **Skyscanner**, and **Expedia**. The Go API (`OtaScraperProvider`) calls `POST /v1/search` and merges offers with **Google Flights2 (RapidAPI)** results.

On Book, the API also calls `POST /v1/resolve-partners` so Skyscanner/Kiwi booking panels can hand off real seller checkout URLs (same role as GF2 `getBookingDetails` → `getBookingURL`).

## VPS (recommended): headed Chrome on `:99`

The production VPS already runs **Xvfb `:99`** and **Google Chrome** (apartment monitor). The scraper should attach to that real browser, not a nested xvfb inside Docker.

1. Start dedicated flight Chrome:

   ```bash
   sudo scripts/vps/ensure-flight-chrome.sh
   ```

   Chrome listens on **127.0.0.1:9223**. The script also publishes it on the compose `proxy` gateway as **`:9224`** via socat. Gateway **`:9223`** is apartment-monitor’s Facebook Chrome proxy — scrapers must not use it.

2. `flight-scraper` on the `proxy` network uses `SCRAPER_CDP_URLS=http://<gateway>:9224` (entrypoint rewrites `host.docker.internal` / stale `:9223`).

3. `flyfix-api` calls `http://flight-scraper:3099`.

Playwright opens **new tabs** via CDP on the dedicated flight Chrome profile (`/var/lib/flight-scraper-chrome`). Kiwi and Skyscanner run **in parallel** on one CDP connection (set `SCRAPER_SERIAL_SITES=1` to force serial).

`FLIGHT_SCRAPER_TOKEN` is **required** in production (process exits without it unless `SCRAPER_DRY_RUN=1` or `SCRAPER_ALLOW_INSECURE=1`). Cookie warm is **opt-in**: set `SCRAPER_WARM_ON_START=1` to warm Kiwi + Skyscanner on boot and every ~15 minutes. Create-session returns `PENDING` immediately; GF2 + OTAs finish together and the session flips to `COMPLETE` once.

## Run locally

```bash
cd services/flight-scraper
npm install
npm start
```

Without `SCRAPER_CDP_URL`, Playwright launches its own Chromium (optionally headed with `PLAYWRIGHT_HEADLESS=0` + `DISPLAY`).

Optional:

- `FLIGHT_SCRAPER_TOKEN` — shared Bearer secret (required outside dry-run/insecure)
- `SCRAPER_DRY_RUN=1` — empty offers (smoke test)
- `SCRAPER_ALLOW_INSECURE=1` — local-only: allow empty token
- `SCRAPER_WARM_ON_START=1` — enable cookie warm loop
- `SCRAPER_SESSION_RETRIES=3`
- `SCRAPER_PROXY_URL` — optional residential proxy; **leave empty for direct egress** (default on VPS when ipRoyal/etc. is disabled)
- `SCRAPER_PX_SOLVE_ATTEMPTS` / `SCRAPER_PX_HOLD_MS` — PerimeterX press-and-hold retries (sticky default **0** = VNC only; fresh-tab debug defaults to 6 / 7200ms)
- `SCRAPER_SKY_WARM_COOLDOWN_MS` — pause Skyscanner homepage warm after a block (default 2h)
- `SCRAPER_ALL_MAX_MS` — total wall clock for serial CDP multisite (default 8m, max 12m)
- `SCRAPER_KIWI_MAX_MS` / `SCRAPER_SKY_MAX_MS` — per-site caps within that budget
- `SCRAPER_SKY_COOLDOWN_MAX_MS` — when Sky is in PX cooldown **and** the request includes kiwi+skyscanner, raise Sky’s site budget floor (default 240s; was a harmful 90s shrink)

### When Skyscanner returns 0 offers

Skyscanner often serves **PerimeterX** (`/sttc/px/captcha-v2/`) to datacenter IPs and automated CDP Chrome. The scraper reads **`web-unified-search` JSON** in the browser; if the wall wins, you get **0 offers** (Google Flights still fills the session).

**Improve scrape reliability (highest impact first):**

1. **Sticky headed Chrome (FB-monitor style)** — durable `/var/lib/flight-scraper-chrome` (see `scripts/vps/STICKY_FLIGHT_CHROME.md`). Watchdog may recycle the *process*; cookies stay. Never wipe the profile.
2. **`SCRAPER_SKY_FRESH_TAB=0`** — required in prod. Cold tabs re-arm captcha-v2; PX retries reuse the sticky session (no `requestSkyFreshTab`).
3. **Direct egress by default** — leave `SCRAPER_PROXY_URL` empty (no gost / ipRoyal).
4. **Warm loop** — `SCRAPER_WARM_ON_START=1` (periodic **Kiwi only** by default; `SCRAPER_WARM_LOOP_SKY=1` only if you accept more idle PX).
5. **Serial sites when blocked** — `SCRAPER_SERIAL_SITES=1` reduces parallel tab pressure on PX (slower per search).
6. **Manual VNC when PX blocks** — `SCRAPER_PX_SOLVE_ATTEMPTS=0` leaves captcha-v2 tabs open (not pruned/closed). Operators Press&Hold on Flight Chrome; do not wipe or force fresh tabs afterward.

Scraper errors now distinguish **`skyscanner blocked (perimeterx captcha)`** vs empty JSON/DOM parses — check `flight-scraper` logs and `docker logs flight-scraper`.

### Residential EU proxy (optional)

**Default: disabled.** Leave `SCRAPER_PROXY_URL` empty. `ensure-scraper-proxy-forwarder.sh` then removes any `scraper-proxy-forwarder` container, and `ensure-flight-chrome.sh` launches Chrome **without** `--proxy-server` (direct VPS egress). Sticky session + VNC Press&Hold is the primary Skyscanner path.

Production attaches Playwright to **host Google Chrome** (CDP `:9224`). Container `SCRAPER_PROXY_URL` alone does **not** proxy CDP tabs — only Chrome’s `--proxy-server` (set at Chrome start) does.

To **re-enable** a residential provider:

**1. Choose a provider** (any sticky residential/mobile EU endpoint):

- Examples: Bright Data, Oxylabs, IPRoyal, SOAX, Webshare — pick **residential** or **mobile**, **country FR/DE/NL**, **sticky session** (10–30 min per session id in the username).

You’ll get a URL like:

`http://user-country-fr-session-abc123:password@proxy.vendor.net:12321`

**2. Put it only in secrets** (never commit):

On the VPS, edit `/opt/apps/flight_captain-react/backend/.env`:

```bash
SCRAPER_PROXY_URL=http://USER:PASS@gate.example:PORT
```

Keep `SCRAPER_PROXY_URL` in `backend/.env` so deploy and Chrome scripts can read it; `docker compose` already passes it into `flight-scraper` for logging/warnings.

**3. Start local forwarder + Chrome** (authenticated proxies need a hop; Chrome won’t take `user:pass` in `--proxy-server` reliably):

```bash
cd /opt/apps/flight_captain-react
sudo chmod +x scripts/vps/ensure-scraper-proxy-forwarder.sh
sudo -E scripts/vps/ensure-scraper-proxy-forwarder.sh   # gost on 127.0.0.1:18118
# Restart Chrome so new proxy applies (kill existing flight chrome first if needed)
sudo scripts/vps/ensure-flight-chrome.sh
```

`ensure-flight-chrome.sh` reads `backend/.env`, starts the forwarder when `SCRAPER_PROXY_URL` contains `@`, and launches Chrome with `--proxy-server=http://127.0.0.1:18118`.

**4. Verify egress**

```bash
curl -x http://127.0.0.1:18118 https://api.ipify.org?format=json
```

You should see a **residential/mobile EU** IP, not the VPS host IP.

**5. Re-test Skyscanner**

```bash
docker exec flight-scraper node scripts/debug-skyscanner-live.js
# or TLV-VIE via POST /v1/search (see debug script / API)
```

**Tips**

- **Sticky session**: keep the same `session-…` in the proxy username so Skyscanner sees one “home user” for a while.
- **Match geo**: EU IP + `skyscanner.fr` scraper = consistent.
- **Restart Chrome after changing proxy** (proxy is fixed at Chrome start).
- Optional `SCRAPER_WARM_ON_START=1` after proxy works.

## Docker

Built as `flight-scraper`. On VPS it joins the external `proxy` network and reaches host Chrome through the gateway CDP proxy on **9224**.
