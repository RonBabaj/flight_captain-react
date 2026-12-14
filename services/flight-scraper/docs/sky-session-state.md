# Sky session state model

Single coherent picture of Skyscanner browser + governor + API caches after #297–#313.
Owners below are the **only** writers for that concern; other modules may read.

## Browser / tab shape — owner: `session.js` + `skyHomeKeepalive.js`

| State | Meaning | Enter | Exit |
|-------|---------|-------|------|
| **warm_home** | Bare Skyscanner homepage tab | keepalive / park blank or mismatched | deep-link to listing |
| **listing_match** | Dated results tab matching the search | successful scrape / reuse | park, close, wall |
| **listing_mismatch** | Dated results for another route | prior search left tab open | park → home (#309) |
| **blank** | `about:blank` | newPage / Chrome wipe | park → home (never deep-link) |
| **walled** | captcha-v2 / PX hard wall | PX after goto | Hold PASS (X11) |

Tab pick policy lives in `pickReusablePage` (`session.js`). Scrape parks via `ensureSkyHomeTab` / `parkToHome`. Keepalive restores home after scrape and on idle.

## Navigation permission — owner: `skyGovernor.canNavigateNow`

Sole gate for Sky `page.goto`. Reasons (mutually checked, first match wins in practice via `canNavigateNow`):

| Reason / status | Artifact | Default | User-facing |
|-----------------|----------|---------|-------------|
| **quiet** | `sky-quiet-until` (`until [reason]`) | 5m (`SCRAPER_SKY_POST_CLEAR_QUIET_MS`) | queued |
| **cold_chrome** | `chrome-restarted-at` | 15m cold window | warming up (not quiet) |
| **paced** | `sky-last-nav` | 120s min interval | queued |
| **queued** | `sky-nav-log.json` | 3 nav / 10m | queued |

Quiet **reasons** written beside the timestamp: `wall` | `post-clear` | `exhaust` | `burn`. Same deferral UX; different writers.

**Burn cool-down** (`SCRAPER_SKY_PX_BURN_COOLDOWN_MS`, default 2.5h): after `SCRAPER_SKY_PX_BURN_FAIL_N` (default 3) consecutive PX failures, or after X11 Hold wall attempts are exhausted, quiet + `sky-block-until` extend for the burn window so scrapes stop re-arming a dead wall.

## Reputation block — owner: `warm.js` / `sky-block-until`

| Flag | Default | Clear |
|------|---------|-------|
| **blocked_until** | 4h after PX (`SCRAPER_SKY_WARM_COOLDOWN_MS`) | file `0` + in-memory sync on Hold PASS / live offers |

Quiet ≠ block. While blocked, deep-links are refused (`refused_sky_block_until`) even if quiet expired. `loadSkyBlockUntil` **adopts** the file value (including zero) so X11 clear is visible to Node without restart.

## Offer caches

| Cache | Owner | Key | TTL | Invalidation |
|-------|-------|-----|-----|--------------|
| Governor Sky offers | `skyGovernor` disk/memory | route pax/cabin | fresh 10m / stale 30m | age only; never caches empty/PX |
| API OTA route | `ota_scraper_provider` | origin/dest/dates/sites/pax | ~10m | TTL; incomplete delete; **wall-cleared-gen** wipe |
| GF2 | `googleflights2_provider` | GF2 key | ~10m | TTL only |

Incomplete Sky (quiet/paced/queued/cold_chrome/PX/empty) → API skips cache write and deletes that route key.

## Sticky siteStats / wall-clear invalidate — owner: `sky-wall-cleared-gen`

Written **only** on real clear:

- `notePostClearQuiet` / `clearSkyscannerBlocked` (when was blocked)
- X11 `write_sky_quiet("post-clear")`

`flyfix-api` watches this stamp (not quiet-until). Wall-set / exhaust quiet must not wipe good MAD cache entries.

On API cache hit, siteStats are restored from the entry (`markSiteStatsCacheHit`); Err strings are cleared so a later BCN PX cannot poison a MAD cacheHit note.

## Allowed transitions (happy path)

```
warm_home --(governed goto)--> listing_match --(parse offers)--> warm_home (keepalive)
listing_match --(PX)--> walled --(Hold PASS)--> quiet(post-clear) + block cleared
walled --(exhaust / N PX fails)--> quiet(exhaust|burn 2.5h) + block stamped
any --(Chrome restart)--> cold_chrome window
quiet|paced|queued|cold_chrome --(defer)--> serve governor cache if fresh/stale, else sky:0 status
```

Chrome restart stamps **`chrome-restarted-at` only** (not `sky-quiet-until`). Chrome boots on **`about:blank`** (override with `FLIGHT_CHROME_BOOT_URL`). Native boot to Skyscanner home re-armed PerimeterX on every hang restart (uuid timestamp ≈ chrome-restarted-at). During cold, keepalive may soft-touch an existing home but **never** CDP-goto Sky (`cold_chrome_no_goto`). Dated deep-links stay refused until cold ends. Same-scrape park-from-blank then deep-link is refused (`refused_fresh_park`).

## What still breaks after long idle (honest)

- Home tab consumed into listings over hours if keepalive fails / is disabled.
- First deep-link after stamped idle can still PX even with soft-touch (#311 reload helps when nav budget allows).
- Dual caches (API vs governor) can disagree for one search cycle.
- Stale governor offers (≤30m) may show while Sky is quiet after a wall.
