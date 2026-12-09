# Sticky Flight Chrome (Facebook-monitor parity)

Fly-Fix Flight Chrome should feel like the apartment-monitor Facebook Chrome:
operators rarely re-warm a session by hand because the **same user-data-dir** stays alive across process recycles.

| | Facebook monitor | Flight / Skyscanner |
| --- | --- | --- |
| Profile | `/home/fbmonitor/chrome-profile` | `/var/lib/flight-scraper-chrome` |
| CDP | `127.0.0.1:9222` → gateway `:9223` | `127.0.0.1:9223` → gateway `:9224` |
| User | `fbmonitor` | `fbmonitor` |
| Display | `:99` | `:99` (same Xvfb) |
| Watchdog | `apartment-monitor-chrome-watchdog` | `flyfix-flight-chrome-watchdog` |
| On heal/recycle | Kill Chrome **process**, keep profile | Same — **never** `rm -rf` profile |

## Rules (prod)

1. **`SCRAPER_SKY_FRESH_TAB=0`** — scrapes reuse sticky CDP tabs/cookies. `=1` is debug-only (cold tabs re-arm captcha-v2).
2. **No profile wipe** — `FLIGHT_CHROME_WIPE_PROFILE=1` is refused by `ensure-flight-chrome.sh`.
3. **`FLIGHT_CHROME_FORCE=1`** only restarts the Chrome *process* onto the same `--user-data-dir`.
4. **No residential proxy required** — leave `SCRAPER_PROXY_URL=` empty (direct egress).
5. **Do not** call `requestSkyFreshTab()` after PerimeterX — sticky-session retry instead (`session.js`).
6. **`SCRAPER_PX_SOLVE_ATTEMPTS=0`** — no **CDP** Press&Hold automation. Captcha-v2 tabs stay open for human VNC (or opt-in X11 replay); scrapers must not close or prune them.
7. **`SCRAPER_SKY_MIN_NAV_INTERVAL_MS=120000`** (default) — pace Sky `page.goto` like FB-monitor browsing; burst deep-links re-arm PX. Reused tabs already on the target dated path skip goto entirely.
8. **`SCRAPER_SKY_GOVERNOR=1`** (default) — server-side Sky search governor: sliding-window nav budget (`SCRAPER_SKY_NAV_BUDGET=3` / `SCRAPER_SKY_NAV_WINDOW_MS=600000`), coalesce, fresh/stale cache with markers, bounded latest-wins queue, post-clear quiet (`SCRAPER_SKY_POST_CLEAR_QUIET_MS`). Defers without sleeping on CDP so Kiwi/GF stay fast. UI shows queued/cached (“last updated”), not failed. `=0` is debug-only (inline pace waits).
9. When UI shows “Skyscanner: blocked by bot protection”, open Flight Chrome on `:99` and Press&Hold once on the frontmost captcha tab — then re-search (no wipe, no proxy). Do not hammer Sky after Hold — the governor enforces quiet/budget even if someone does.
10. **`SCRAPER_PX_X11_REPLAY=0`** (default) — optional host-side Δt-faithful replay of Ron’s gold X11 stream via `scripts/vps/px-x11-hold-replay.py` + `px-x11-hold-replay-watch.sh` on `DISPLAY=:99`. Still **not** CDP mouse. Enable only after proven replicates; rolling rate limits (default **6 / 30m** + **18 / 24h** ceiling); up to **3 attempts per wall uuid** (1 + 2 retries) while it stays up (stop on clear); **5–10s** jitter between same-wall retries, **180s** before a different wall; **injects while `search-busy` when captcha-v2 is live** (scrape holds busy specifically to wait for Hold — skipping caused a deadlock); otherwise waits for busy clear before inject; on clear writes `sky-quiet-until` for the governor. `SCRAPER_PX_X11_REPLAY_KILL=1` hard-stops.

## Why VNC Hold clears PX and CDP mouse does not

Same sticky Chrome, same captcha-v2 tab — **different input plane**:

| Path | Input | Hold shape |
| --- | --- | --- |
| Human VNC | Ron → x11vnc → **X11** on `:99` → Chrome native pointer | Human approach + mid-hold micro-jitter |
| Program (`perimeterx.js`) | Playwright `page.mouse.*` → CDP **`Input.dispatchMouseEvent`** | Pre-jitter only, then **static** down→sleep→up |

Playwright CDP also enables `Runtime` / utility worlds on connect. Historical auto-Hold (`SCRAPER_PX_SOLVE_ATTEMPTS>0`) never cleared under CDP and burned the sticky session (#280) — that is why prod stays at `0`.

**Soft future experiment only (not prod):** OS-level hold on `:99` via `xdotool` (already on VPS) is closer to VNC than CDP mouse. Do **not** re-enable compose auto-Hold. See `scripts/vps/px-hold-input-planes.md`.

## Marker

`ensure-flight-chrome.sh` writes `${PROFILE}/.flight-sticky-session` on start so ops can confirm the durable dir is in use.
