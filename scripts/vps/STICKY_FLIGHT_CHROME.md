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
6. **`SCRAPER_PX_SOLVE_ATTEMPTS=0`** — no Press&Hold automation. Captcha-v2 tabs stay open for human VNC; scrapers must not close or prune them.
7. **`SCRAPER_SKY_MIN_NAV_INTERVAL_MS=120000`** (default) — pace Sky `page.goto` like FB-monitor browsing; burst deep-links re-arm PX. Reused tabs already on the target dated path skip goto entirely.
8. When UI shows “Skyscanner: blocked by bot protection”, open Flight Chrome on `:99` and Press&Hold once on the frontmost captcha tab — then re-search (no wipe, no proxy). Do not hammer Sky after Hold.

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
