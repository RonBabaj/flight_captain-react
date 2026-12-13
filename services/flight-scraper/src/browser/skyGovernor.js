'use strict';

/**
 * Sky search governor — product rules instead of user discipline.
 *
 * PerimeterX re-armed after ~8 UI searches in ~2 min (2026-12-03). skyPace alone
 * sleeps before goto while holding CDP + the backend scrape semaphore, so Kiwi for
 * other users stalls and the UI reads "timed out" / "blocked". This governor:
 *
 *  - budgets Sky navigations (sliding window + min interval) well below re-arm
 *  - never sleeps on the CDP path when a slot is unavailable (defer / cache)
 *  - coalesces identical in-flight scrapes
 *  - serves fresh (and optionally stale) cached offers with explicit markers
 *  - keeps a bounded latest-wins queue for background refresh
 *  - enforces a post-wall / post-replay quiet period
 *
 * Google Flights and Kiwi are unaffected: defer returns immediately so serial
 * CDP scrapes release the lock without a pace sleep.
 */

const fs = require('fs');
const path = require('path');
const {
  skyMinNavIntervalMs,
  skyNavWaitMs,
  noteSkyNavigation,
  loadLastSkyNavAt,
} = require('./skyPace');

function envNum(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) ? raw : fallback;
}

function governorEnabled() {
  const raw = String(process.env.SCRAPER_SKY_GOVERNOR ?? '1').trim().toLowerCase();
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no');
}

/** Max Sky page.goto (and resolve gotos) inside the sliding window. Default 3. */
function navBudget() {
  const n = envNum('SCRAPER_SKY_NAV_BUDGET', 3);
  return Math.max(0, Math.min(20, Math.floor(n)));
}

/** Sliding window for navBudget. Default 10 min. */
function navWindowMs() {
  const n = envNum('SCRAPER_SKY_NAV_WINDOW_MS', 600_000);
  return Math.max(60_000, Math.min(3_600_000, n));
}

/** Fresh cache TTL. Default 10 min. */
function cacheTtlMs() {
  const n = envNum('SCRAPER_SKY_CACHE_TTL_MS', 600_000);
  return Math.max(0, Math.min(3_600_000, n));
}

/** Serve stale cache up to this age when paced. Default 30 min. 0 = never stale. */
function staleMaxMs() {
  const n = envNum('SCRAPER_SKY_STALE_MAX_MS', 1_800_000);
  return Math.max(0, Math.min(6 * 3_600_000, n));
}

/** Bounded background queue (latest wins per key). Default 8. */
function queueMax() {
  const n = envNum('SCRAPER_SKY_QUEUE_MAX', 8);
  return Math.max(0, Math.min(32, Math.floor(n)));
}

/**
 * Optional short wait for a nav slot inside HTTP (default 0 = never sleep).
 * Set >0 only for ops debug; product path must not hold CDP/semaphore on pace.
 */
function maxInlineWaitMs() {
  const n = envNum('SCRAPER_SKY_GOVERNOR_MAX_WAIT_MS', 0);
  return Math.max(0, Math.min(30_000, n));
}

/** Quiet after wall clear / X11 replay / clearSkyscannerBlocked. Default 5 min. */
function postClearQuietMs() {
  const n = envNum('SCRAPER_SKY_POST_CLEAR_QUIET_MS', 300_000);
  return Math.max(0, Math.min(3_600_000, n));
}

/**
 * Multi-hour cool-down after N consecutive PX / Hold failures (burn).
 * Default 2.5h — matches observed recovery after gold Hold stops clearing.
 */
function pxBurnCooldownMs() {
  const n = envNum('SCRAPER_SKY_PX_BURN_COOLDOWN_MS', 9_000_000);
  return Math.max(0, Math.min(4 * 3_600_000, n));
}

/** Consecutive PX failures before burn cool-down. Default 3 (matches Hold wall attempts). */
function pxBurnFailThreshold() {
  return Math.max(1, Math.min(10, Math.floor(envNum('SCRAPER_SKY_PX_BURN_FAIL_N', 3))));
}

function quietUntilPath() {
  return (
    process.env.SCRAPER_SKY_QUIET_UNTIL ||
    process.env.FLIGHT_SKY_QUIET_UNTIL ||
    '/var/lib/flight-scraper/sky-quiet-until'
  );
}

/**
 * Monotonic stamp written only on real wall clear (Hold PASS / clearSkyscannerBlocked
 * while blocked). flyfix-api watches this — NOT sky-quiet-until — so wall-set and
 * exhaust quiet advances do not wipe the OTA route cache / sticky siteStats.
 */
function wallClearedGenPath() {
  return (
    process.env.SCRAPER_SKY_WALL_CLEARED_GEN ||
    process.env.FLIGHT_SKY_WALL_CLEARED_GEN ||
    '/var/lib/flight-scraper/sky-wall-cleared-gen'
  );
}

function navLogPath() {
  return (
    process.env.SCRAPER_SKY_NAV_LOG ||
    process.env.FLIGHT_SKY_NAV_LOG ||
    '/var/lib/flight-scraper/sky-nav-log.json'
  );
}

function cachePath() {
  return (
    process.env.SCRAPER_SKY_CACHE_FILE ||
    process.env.FLIGHT_SKY_CACHE_FILE ||
    '/var/lib/flight-scraper/sky-result-cache.json'
  );
}

let quietUntil = 0;
/** @type {string} wall | post-clear | exhaust | burn | '' */
let quietReason = '';
/** Consecutive PX wall notes since last clear — triggers burn cool-down at threshold. */
let consecutivePxFails = 0;
/** Debounce: multiple noteSkyscannerBlocked/noteWallQuiet in one wall must not multi-count. */
let lastPxFailAt = 0;
/** @type {number[]} */
let navLog = [];
/** @type {Map<string, {offers: any[], fetchedAt: number, error?: string}>} */
const memoryCache = new Map();
/** @type {Map<string, Promise<any>>} */
const inflight = new Map();
/** @type {{ key: string, enqueuedAt: number, req: any, config: any }[]} */
let refreshQueue = [];
let refreshTimer = null;
let refreshRunning = false;
/** Serialize navigate-or-defer decisions vs recordSkyNavigation (HTTP + background). */
let navGate = Promise.resolve();

function withNavGate(fn) {
  const run = navGate.then(fn, fn);
  navGate = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function parseQuietFileRaw(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { until: 0, reason: '' };
  const parts = trimmed.split(/\s+/);
  const ts = Number(parts[0]) || Date.parse(parts[0]) || 0;
  const reason = parts[1] ? String(parts[1]).trim() : '';
  return { until: ts, reason };
}

function loadQuietUntil() {
  try {
    const raw = fs.readFileSync(quietUntilPath(), 'utf8');
    const parsed = parseQuietFileRaw(raw);
    if (parsed.until > quietUntil) {
      quietUntil = parsed.until;
      if (parsed.reason) quietReason = parsed.reason;
    }
  } catch {
    /* missing */
  }
  return quietUntil;
}

function persistQuietUntil(until, reason = '') {
  quietUntil = until;
  if (reason) quietReason = reason;
  try {
    const file = quietUntilPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // "until reason" — first field stays parseable by older readers / X11 max().
    const line = quietReason ? `${until} ${quietReason}\n` : `${until}\n`;
    fs.writeFileSync(file, line, 'utf8');
  } catch {
    /* ignore */
  }
}

/** Stamp a wall-clear generation for flyfix-api sticky-siteStats invalidation. */
function noteWallCleared(at = Date.now()) {
  try {
    const file = wallClearedGenPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${at}\n`, 'utf8');
    console.log(`[flight-scraper] sky wall-cleared-gen=${at}`);
  } catch {
    /* ignore */
  }
}

function loadNavLog() {
  try {
    const raw = fs.readFileSync(navLogPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      navLog = parsed.map(Number).filter((n) => Number.isFinite(n) && n > 0);
    }
  } catch {
    /* missing */
  }
  return navLog;
}

function persistNavLog() {
  try {
    const file = navLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const windowStart = Date.now() - navWindowMs() * 2;
    navLog = navLog.filter((t) => t >= windowStart).slice(-50);
    fs.writeFileSync(file, `${JSON.stringify(navLog)}\n`, 'utf8');
  } catch {
    /* ignore */
  }
}

function loadDiskCache() {
  try {
    const raw = fs.readFileSync(cachePath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return;
    const now = Date.now();
    const maxAge = Math.max(cacheTtlMs(), staleMaxMs());
    for (const [key, entry] of Object.entries(parsed)) {
      if (!entry || !Array.isArray(entry.offers) || !entry.fetchedAt) continue;
      if (now - entry.fetchedAt > maxAge) continue;
      memoryCache.set(key, {
        offers: entry.offers,
        fetchedAt: entry.fetchedAt,
        error: entry.error,
      });
    }
  } catch {
    /* missing */
  }
}

function persistDiskCache() {
  try {
    const file = cachePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const now = Date.now();
    const maxAge = Math.max(cacheTtlMs(), staleMaxMs());
    const out = {};
    for (const [key, entry] of memoryCache.entries()) {
      if (now - entry.fetchedAt > maxAge) {
        memoryCache.delete(key);
        continue;
      }
      out[key] = {
        offers: entry.offers,
        fetchedAt: entry.fetchedAt,
        error: entry.error || undefined,
      };
    }
    fs.writeFileSync(file, `${JSON.stringify(out)}\n`, 'utf8');
  } catch {
    /* ignore */
  }
}

loadQuietUntil();
loadNavLog();
loadDiskCache();

function skyRouteKey(req = {}) {
  const origin = String(req.origin || '').trim().toUpperCase();
  const destination = String(req.destination || '').trim().toUpperCase();
  const departureDate = String(req.departureDate || '').trim();
  const returnDate = String(req.returnDate || '').trim();
  const adults = Number(req.adults || 1) || 1;
  const children = Number(req.children || 0) || 0;
  const infants = Number(req.infants || 0) || 0;
  const cabin = String(req.cabinClass || 'ECONOMY').trim().toUpperCase();
  const bags = req.checkedBags ? '1' : '0';
  return [origin, destination, departureDate, returnDate, adults, children, infants, cabin, bags].join('|');
}

function pruneNavLog(now = Date.now()) {
  const start = now - navWindowMs();
  navLog = navLog.filter((t) => t >= start);
  return navLog;
}

function navigationsInWindow(now = Date.now()) {
  return pruneNavLog(now).length;
}

function quietRemainingMs(now = Date.now()) {
  loadQuietUntil();
  return quietUntil > now ? quietUntil - now : 0;
}

function nextNavAllowedAt(now = Date.now()) {
  loadLastSkyNavAt();
  const minWait = skyNavWaitMs(now);
  const quietWait = quietRemainingMs(now);
  let coldWait = 0;
  try {
    const { chromeColdRemainingMs, chromePostRestartRemainingMs } = require('./cdpHeal');
    coldWait = Math.max(chromeColdRemainingMs(now), chromePostRestartRemainingMs(now));
  } catch {
    /* ignore */
  }
  pruneNavLog(now);
  let budgetWait = 0;
  const budget = navBudget();
  if (budget > 0 && navLog.length >= budget) {
    const oldest = Math.min(...navLog);
    budgetWait = Math.max(0, oldest + navWindowMs() - now);
  }
  return now + Math.max(minWait, quietWait, coldWait, budgetWait);
}

function canNavigateNow(now = Date.now()) {
  if (!governorEnabled()) return { ok: true, reason: 'governor_off' };
  const quietMs = quietRemainingMs(now);
  if (quietMs > 0) {
    return { ok: false, reason: 'quiet', waitMs: quietMs };
  }
  // Cold Chrome / brief post-restart settle: Sky CDP goto re-arms PerimeterX.
  // Defer with cold_chrome status (warming UX + cached offers) — not an error.
  // Recovery is X11 Hold (no CDP goto); chromePostRestartRemainingMs is a short settle.
  try {
    const { chromeColdRemainingMs, chromePostRestartRemainingMs } = require('./cdpHeal');
    const waitMs = Math.max(chromeColdRemainingMs(now), chromePostRestartRemainingMs(now));
    if (waitMs > 0) {
      return { ok: false, reason: 'cold_chrome', waitMs };
    }
  } catch {
    /* cdpHeal optional in unit tests without the module path */
  }
  const minWait = skyNavWaitMs(now);
  if (minWait > 0) {
    return { ok: false, reason: 'pace', waitMs: minWait };
  }
  const budget = navBudget();
  const used = navigationsInWindow(now);
  if (budget > 0 && used >= budget) {
    const oldest = Math.min(...navLog);
    const waitMs = Math.max(0, oldest + navWindowMs() - now);
    return { ok: false, reason: 'budget', waitMs, used, budget };
  }
  return { ok: true, reason: 'ok', used, budget };
}

/**
 * Record a real Sky navigation (goto). Call only after page.goto / failed goto attempt.
 * Updates skyPace timestamp. Budget log only when countBudget (primary scrape/resolve goto);
 * mid-scrape captcha-leave / date-repair gotos must not burn the window budget.
 */
function recordSkyNavigation(at = Date.now(), opts = {}) {
  const countBudget = opts.countBudget !== false;
  noteSkyNavigation(at);
  if (!countBudget) return;
  pruneNavLog(at);
  navLog.push(at);
  persistNavLog();
}

function quietMsForReason(reason) {
  if (reason === 'burn' || reason === 'exhaust') return pxBurnCooldownMs();
  return postClearQuietMs();
}

function extendQuietUntil(at = Date.now(), reason = 'post-clear', durationMs) {
  const quietMs = durationMs != null ? durationMs : quietMsForReason(reason);
  const until = at + quietMs;
  loadQuietUntil();
  if (until > quietUntil) {
    persistQuietUntil(until, reason);
    console.log(
      `[flight-scraper] sky governor ${reason} quiet until=${new Date(until).toISOString()} (${quietMs}ms)`,
    );
  } else if (reason && reason !== quietReason) {
    // Same/earlier until but newer semantic (e.g. wall then post-clear) — retag reason.
    persistQuietUntil(quietUntil, reason);
  }
}

function notePostClearQuiet(at = Date.now()) {
  consecutivePxFails = 0;
  extendQuietUntil(at, 'post-clear');
  noteWallCleared(at);
}

/** Wall detected — refuse new gotos for the quiet window (anti re-arm). */
function noteWallQuiet(at = Date.now()) {
  // Prefer notePxFailure from scrape block paths (counts toward burn).
  // Direct callers still get short quiet without inflating the streak twice.
  extendQuietUntil(at, quietReason === 'burn' ? 'burn' : 'wall');
}

/**
 * Count a PX / Hold failure. After N consecutive failures, apply burn cool-down
 * (SCRAPER_SKY_PX_BURN_COOLDOWN_MS, default 2.5h) so we stop re-arming a dead wall.
 * Debounced to 60s so one wall's multi-site call sites count as a single fail.
 */
function notePxFailure(at = Date.now()) {
  if (at - lastPxFailAt < 60_000) {
    extendQuietUntil(at, quietReason === 'burn' ? 'burn' : 'wall');
    return;
  }
  lastPxFailAt = at;
  consecutivePxFails += 1;
  if (consecutivePxFails >= pxBurnFailThreshold()) {
    extendQuietUntil(at, 'burn', pxBurnCooldownMs());
    console.log(
      `[flight-scraper] sky governor burn cool-down after ${consecutivePxFails} PX fails ` +
        `(threshold=${pxBurnFailThreshold()} cooldownMs=${pxBurnCooldownMs()})`,
    );
    return;
  }
  extendQuietUntil(at, 'wall');
}

/** Hold PASS / live offers — reset consecutive PX fail streak. */
function notePxCleared() {
  consecutivePxFails = 0;
}

/** Explicit exhaust / burn quiet (X11 Hold attempts exhausted). */
function noteExhaustQuiet(at = Date.now()) {
  extendQuietUntil(at, 'exhaust', pxBurnCooldownMs());
}

function getCacheEntry(key, now = Date.now()) {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  const age = now - entry.fetchedAt;
  const fresh = cacheTtlMs() <= 0 ? false : age <= cacheTtlMs();
  const staleOk = staleMaxMs() > 0 && age <= staleMaxMs();
  if (!fresh && !staleOk) {
    memoryCache.delete(key);
    return null;
  }
  return { ...entry, age, fresh, stale: !fresh && staleOk };
}

function putCache(key, offers, error) {
  if (!Array.isArray(offers) || offers.length === 0) {
    // Do not cache empty / PX failures as "fresh quotes".
    return;
  }
  memoryCache.set(key, {
    offers,
    fetchedAt: Date.now(),
    error: error || undefined,
  });
  persistDiskCache();
}

function cacheResultPayload(entry, status) {
  const fetchedAt = entry.fetchedAt;
  return {
    site: 'skyscanner',
    offers: entry.offers || [],
    error: undefined,
    status,
    cacheHit: true,
    fetchedAt,
    lastUpdatedAt: fetchedAt,
    stale: status === 'stale',
    durationMs: 0,
    governor: snapshot(),
  };
}

function deferPayload(decision, entry) {
  const waitMs = decision.waitMs || Math.max(0, nextNavAllowedAt() - Date.now());
  // Keep cold_chrome distinct from quiet — quiet means anti-rearm after wall/clear;
  // cold_chrome means Chrome just restarted. Collapsing them made ops/UI misread restarts.
  const status =
    decision.reason === 'quiet'
      ? 'quiet'
      : decision.reason === 'cold_chrome'
        ? 'cold_chrome'
        : decision.reason === 'budget'
          ? 'queued'
          : 'paced';
  const reasonLabel =
    decision.reason === 'cold_chrome' ? 'cold_chrome (Chrome just restarted)' : status;
  if (entry && (entry.fresh || entry.stale)) {
    const base = cacheResultPayload(entry, entry.fresh ? 'cached' : 'stale');
    return {
      ...base,
      status: entry.fresh ? 'cached' : 'stale',
      waitMs,
      note: `skyscanner ${reasonLabel}; serving ${entry.fresh ? 'cached' : 'stale'} offers`,
      governor: snapshot(),
    };
  }
  return {
    site: 'skyscanner',
    offers: [],
    // Not an error — UI should show updating/queued, not blocked.
    error: undefined,
    status,
    cacheHit: false,
    waitMs,
    lastUpdatedAt: entry?.fetchedAt,
    note: `skyscanner ${reasonLabel}; next navigation in ~${Math.ceil(waitMs / 1000)}s`,
    durationMs: 0,
    governor: snapshot(),
  };
}

function enqueueRefresh(key, req, config) {
  const max = queueMax();
  if (max <= 0) return;
  refreshQueue = refreshQueue.filter((q) => q.key !== key);
  refreshQueue.push({ key, enqueuedAt: Date.now(), req, config });
  // Latest wins globally when over cap: drop oldest.
  while (refreshQueue.length > max) {
    refreshQueue.shift();
  }
  scheduleRefreshWorker();
}

function scheduleRefreshWorker() {
  if (refreshTimer || refreshRunning) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    runRefreshWorker().catch((err) => {
      console.warn(`[flight-scraper] sky governor refresh worker: ${err.message || err}`);
    });
  }, 250);
}

async function runRefreshWorker() {
  if (refreshRunning) return;
  refreshRunning = true;
  try {
    while (refreshQueue.length) {
      const decision = canNavigateNow();
      if (!decision.ok) {
        const wait = Math.min(decision.waitMs || 1000, 30_000);
        await new Promise((r) => setTimeout(r, Math.max(500, wait)));
        // Re-check; if still blocked, stop worker — next enqueue/nav will reschedule.
        if (!canNavigateNow().ok) {
          scheduleRefreshWorkerDelayed(Math.min(decision.waitMs || 5000, 60_000));
          return;
        }
      }
      // Priority: latest user search.
      const job = refreshQueue.pop();
      if (!job) return;
      if (inflight.has(job.key)) continue;
      const cached = getCacheEntry(job.key);
      if (cached?.fresh) continue;
      console.log(`[flight-scraper] sky governor background refresh key=${job.key.slice(0, 80)}`);
      try {
        await executeLive(job.key, job.req, job.config, null);
      } catch (err) {
        console.warn(
          `[flight-scraper] sky governor background refresh failed: ${String(err.message || err).slice(0, 120)}`,
        );
      }
    }
  } finally {
    refreshRunning = false;
  }
}

function scheduleRefreshWorkerDelayed(ms) {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    runRefreshWorker().catch(() => {});
  }, ms);
}

/**
 * Live scrape path used by HTTP and background refresh.
 * scrapeFn is optional — when null, caller must have set SITE_FNS via inject (tests).
 */
let liveScrapeFn = null;

function setLiveScrapeFn(fn) {
  liveScrapeFn = fn;
}

async function executeLive(key, req, config, scrapeFn) {
  const fn = scrapeFn || liveScrapeFn;
  if (typeof fn !== 'function') {
    throw new Error('sky governor: no scrape function');
  }
  const started = Date.now();
  const { offers, error } = await fn(req, config);
  const durationMs = Date.now() - started;
  if ((offers || []).length) {
    putCache(key, offers, error);
  }
  return {
    site: 'skyscanner',
    offers: offers || [],
    error,
    status: (offers || []).length ? 'live' : error ? 'error' : 'empty',
    cacheHit: false,
    fetchedAt: (offers || []).length ? Date.now() : undefined,
    lastUpdatedAt: (offers || []).length ? Date.now() : undefined,
    durationMs,
    governor: snapshot(),
  };
}

/**
 * Gate a Sky scrape. Never sleeps beyond maxInlineWaitMs (default 0).
 * Coalesces identical keys. Serves cache when paced. Enqueues background refresh.
 */
async function runGovernedSkyScrape(req, config, scrapeFn) {
  if (!governorEnabled()) {
    const started = Date.now();
    const { offers, error } = await scrapeFn(req, config);
    return {
      site: 'skyscanner',
      offers: offers || [],
      error,
      status: (offers || []).length ? 'live' : error ? 'error' : 'empty',
      cacheHit: false,
      durationMs: Date.now() - started,
    };
  }

  const key = skyRouteKey(req);
  if (inflight.has(key)) {
    console.log(`[flight-scraper] sky governor coalesce key=${key.slice(0, 80)}`);
    return inflight.get(key);
  }

  const work = (async () => {
    const now = Date.now();
    const cached = getCacheEntry(key, now);
    if (cached?.fresh) {
      console.log(
        `[flight-scraper] sky governor cache hit ageMs=${cached.age} offers=${cached.offers.length}`,
      );
      return cacheResultPayload(cached, 'cached');
    }

    return withNavGate(async () => {
      let decision = canNavigateNow(Date.now());
      if (!decision.ok && maxInlineWaitMs() > 0 && decision.waitMs <= maxInlineWaitMs()) {
        console.log(
          `[flight-scraper] sky governor short-wait ${decision.waitMs}ms reason=${decision.reason}`,
        );
        await new Promise((r) => setTimeout(r, decision.waitMs));
        decision = canNavigateNow();
      }

      if (!decision.ok) {
        console.log(
          `[flight-scraper] sky governor defer reason=${decision.reason} waitMs=${decision.waitMs || 0}` +
            (cached ? ` serve=${cached.fresh ? 'cached' : 'stale'}` : ' serve=none'),
        );
        // Do not enqueue refresh for cold_chrome / quiet — a queued goto the instant
        // quarantine ends burns the first post-restart deep-link into PX (VIE refresh
        // at 22:14:49Z after 60m soft-touch). Pace/budget refreshes are fine.
        if (decision.reason !== 'cold_chrome' && decision.reason !== 'quiet') {
          enqueueRefresh(key, req, config);
        }
        return deferPayload(decision, cached);
      }

      return executeLive(key, req, config, scrapeFn);
    });
  })();

  inflight.set(key, work);
  try {
    return await work;
  } finally {
    inflight.delete(key);
  }
}

/**
 * Acquire a navigation slot for resolve / goto paths.
 * Returns { allowed, waitMs, reason }. When not allowed, caller must not goto.
 * Unlike runGovernedSkyScrape, resolve may optionally wait up to maxInlineWaitMs.
 */
async function acquireSkyNav(label = 'sky') {
  if (!governorEnabled()) {
    const waitMs = skyNavWaitMs();
    if (waitMs > 0) {
      console.log(`[flight-scraper] ${label} nav pace — waiting ${waitMs}ms (governor off)`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
    return { allowed: true, waitMs, reason: 'governor_off' };
  }
  let decision = canNavigateNow();
  if (!decision.ok && maxInlineWaitMs() > 0 && decision.waitMs <= maxInlineWaitMs()) {
    await new Promise((r) => setTimeout(r, decision.waitMs));
    decision = canNavigateNow();
  }
  if (!decision.ok) {
    console.log(
      `[flight-scraper] ${label} governor deny reason=${decision.reason} waitMs=${decision.waitMs || 0}`,
    );
    return { allowed: false, waitMs: decision.waitMs || 0, reason: decision.reason };
  }
  return { allowed: true, waitMs: 0, reason: 'ok' };
}

function snapshot(now = Date.now()) {
  loadQuietUntil();
  pruneNavLog(now);
  const decision = canNavigateNow(now);
  return {
    enabled: governorEnabled(),
    tokensRemaining: Math.max(0, navBudget() - navLog.length),
    navigationsInWindow: navLog.length,
    navBudget: navBudget(),
    navWindowMs: navWindowMs(),
    minIntervalMs: skyMinNavIntervalMs(),
    quietUntil: quietUntil || 0,
    quietReason: quietReason || undefined,
    quietRemainingMs: quietRemainingMs(now),
    nextNavAt: nextNavAllowedAt(now),
    waitMs: decision.ok ? 0 : decision.waitMs || 0,
    reason: decision.reason,
    queueDepth: refreshQueue.length,
    inflight: inflight.size,
    cacheEntries: memoryCache.size,
  };
}

/** Test helper: reset in-memory governor state. */
function _resetForTests() {
  quietUntil = 0;
  quietReason = '';
  consecutivePxFails = 0;
  lastPxFailAt = 0;
  navLog = [];
  memoryCache.clear();
  inflight.clear();
  refreshQueue = [];
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  refreshRunning = false;
}

module.exports = {
  governorEnabled,
  navBudget,
  navWindowMs,
  cacheTtlMs,
  staleMaxMs,
  queueMax,
  postClearQuietMs,
  pxBurnCooldownMs,
  pxBurnFailThreshold,
  skyRouteKey,
  canNavigateNow,
  nextNavAllowedAt,
  recordSkyNavigation,
  notePostClearQuiet,
  noteWallQuiet,
  notePxFailure,
  notePxCleared,
  noteExhaustQuiet,
  noteWallCleared,
  wallClearedGenPath,
  parseQuietFileRaw,
  getCacheEntry,
  putCache,
  runGovernedSkyScrape,
  acquireSkyNav,
  setLiveScrapeFn,
  snapshot,
  enqueueRefresh,
  _resetForTests,
};
