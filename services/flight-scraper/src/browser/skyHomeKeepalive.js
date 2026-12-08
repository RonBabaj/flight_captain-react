'use strict';

/**
 * Keep one bare Skyscanner home tab alive in Flight Chrome.
 *
 * Root cause of #305/#307/#308/#309 idle failures: scrapes reuse the home tab and
 * page.goto the dated search URL on it, so home becomes a results listing. After
 * hours of idle there is no home left — only stale listings + about:blank — and the
 * next search either blank-refuses or parks/deep-links into PX.
 *
 * Facebook-monitor parity: slow cadence soft-touch on an always-open surface, never
 * burst deep-links. All gotos go through acquireSkyNav.
 */

const { withCdpLock, cdpLockBusy } = require('./cdpLock');
const { isSearchBusy } = require('../searchBusy');

function envNum(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) ? raw : fallback;
}

function sessionHelpers() {
  return require('./session');
}

function isSkyscannerBlockedSafe() {
  try {
    return require('../warm').isSkyscannerBlocked();
  } catch {
    return false;
  }
}

/** Lightweight URL predicates — keep decideHomeKeepalive free of Playwright. */
function urlIsCaptcha(url) {
  return /captcha-v2|sttc\/px/i.test(String(url || ''));
}

function urlIsSkyResults(url) {
  const u = String(url || '');
  return /skyscanner\./i.test(u) && /\/transport\/(vols|flights)\//i.test(u) && !urlIsCaptcha(u);
}

function urlIsSkyHome(url) {
  const u = String(url || '');
  if (!u || /^about:blank$/i.test(u) || urlIsCaptcha(u) || urlIsSkyResults(u)) return false;
  if (!/skyscanner\./i.test(u)) return false;
  try {
    const path = new URL(u).pathname || '/';
    return path === '/' || path === '' || /^\/(g\/|news|inspire|direkt)/i.test(path);
  } catch {
    return true;
  }
}

/** 0 disables. Default 45m — slower than Kiwi warm (30m), FB-like. */
function keepaliveIntervalMs() {
  if (process.env.SCRAPER_SKY_HOME_KEEPALIVE_MS === '0') return 0;
  const n = envNum('SCRAPER_SKY_HOME_KEEPALIVE_MS', 2_700_000);
  return Math.max(0, Math.min(3 * 3_600_000, n));
}

/**
 * During cold Chrome the default 45m cadence never fires before cold ends (15m).
 * Tick faster so blank→home park + soft-touch can warm before deep-links resume.
 */
function keepaliveColdIntervalMs() {
  const n = envNum('SCRAPER_SKY_HOME_KEEPALIVE_COLD_MS', 90_000);
  return Math.max(15_000, Math.min(600_000, n));
}

function chromeColdRemainingMsSafe() {
  try {
    return require('./cdpHeal').chromeColdRemainingMs();
  } catch {
    return 0;
  }
}

function skyHomeUrl() {
  const host = String(process.env.SCRAPER_SKYSCANNER_HOST || 'www.skyscanner.fr').trim();
  return `https://${host.replace(/\/+$/, '')}/`;
}

function findSkyHomePage(context) {
  if (!context) return null;
  const { isSkyBareHomeUrl } = sessionHelpers();
  for (const p of context.pages()) {
    let url = '';
    try {
      url = p.url();
    } catch {
      continue;
    }
    if (isSkyBareHomeUrl(url)) return p;
  }
  return null;
}

function findBlankPage(context) {
  if (!context) return null;
  for (const p of context.pages()) {
    let url = '';
    try {
      url = p.url();
    } catch {
      continue;
    }
    if (!url || /^about:blank$/i.test(url)) return p;
  }
  return null;
}

function contextHasSkyCaptcha(context) {
  if (!context) return false;
  for (const p of context.pages()) {
    try {
      if (urlIsCaptcha(p.url())) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

function skyHomeReloadedPath() {
  return (
    process.env.SCRAPER_SKY_HOME_RELOADED_AT ||
    process.env.FLIGHT_SKY_HOME_RELOADED_AT ||
    '/var/lib/flight-scraper/sky-home-reloaded-at'
  );
}

function noteSkyHomeReloaded(at = Date.now()) {
  try {
    const fs = require('fs');
    const path = require('path');
    const file = skyHomeReloadedPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${at}\n`, 'utf8');
  } catch {
    /* ignore */
  }
}

function loadSkyHomeReloadedAt() {
  try {
    const raw = require('fs').readFileSync(skyHomeReloadedPath(), 'utf8').trim();
    const ts = Number(raw) || Date.parse(raw) || 0;
    return Number.isFinite(ts) && ts > 0 ? ts : 0;
  } catch {
    return 0;
  }
}

/** True when keepalive reload_home ran after the latest chrome-restarted-at stamp. */
function homeReloadedSinceChromeRestart() {
  try {
    const { chromeRestartedAtMs } = require('./cdpHeal');
    const restarted = chromeRestartedAtMs();
    if (!restarted) return true;
    const reloaded = loadSkyHomeReloadedAt();
    return reloaded >= restarted;
  } catch {
    return true;
  }
}

/** Soft-touch alone after cold is not enough — first deep-link still PX'd
 * (sess_dnfn7gj2kydh) when keepalive jumped to 45m cadence and never reload_home'd. */
function postRestartWarmWindowMs() {
  try {
    const { coldChromeWindowMs } = require('./cdpHeal');
    const rewarm = Math.min(
      Math.max(Number(process.env.SCRAPER_SKY_IDLE_REWARM_MS || 2_700_000) || 2_700_000, 600_000),
      6 * 3600_000,
    );
    return coldChromeWindowMs() + rewarm;
  } catch {
    return 15 * 60_000 + 2_700_000;
  }
}

function inPostRestartWarmWindow() {
  try {
    const { chromeRestartedAtMs } = require('./cdpHeal');
    const restarted = chromeRestartedAtMs();
    if (!restarted) return false;
    return Date.now() - restarted < postRestartWarmWindowMs();
  } catch {
    return false;
  }
}

/** Pure decision helper for soak/unit tests. */
function decideHomeKeepalive(
  tabs,
  {
    blocked = false,
    quiet = false,
    busy = false,
    cold = false,
    idleMs = 0,
    reloadAfterMs = 2_700_000,
    needsPostColdReload = false,
  } = {},
) {
  const list = (tabs || []).map((u) => String(u || ''));
  if (busy) return { action: 'skip', reason: 'search_busy' };
  if (quiet) return { action: 'skip', reason: 'quiet' };
  if (blocked) return { action: 'skip', reason: 'sky_block' };
  if (list.some((u) => urlIsCaptcha(u))) return { action: 'skip', reason: 'captcha' };
  if (list.some((u) => urlIsSkyHome(u))) {
    // During cold Chrome: soft-touch only — never reload (CDP goto re-arms PX).
    if (cold) {
      return { action: 'soft_touch', reason: 'home_present_cold' };
    }
    // Right after cold ends: one governor-gated bare-home reload before deep-links
    // (soft-touch-only through cold left sess_dnfn7gj2kydh PX on first goto).
    if (needsPostColdReload) {
      return { action: 'reload_home', reason: 'home_present_post_cold' };
    }
    // After long idle, scroll soft-touch is not enough — reload bare home (governor-gated)
    // to refresh cookies/session before the next user deep-link.
    if (idleMs >= reloadAfterMs) {
      return { action: 'reload_home', reason: 'home_present_idle' };
    }
    return { action: 'soft_touch', reason: 'home_present' };
  }
  // Cold window: never CDP-goto Sky (park/open). Chrome should boot on home natively;
  // Playwright goto(home) right after restart hit captcha-v2 (~100s, post-#316).
  if (cold) {
    return { action: 'skip', reason: 'cold_chrome_no_goto' };
  }
  if (list.some((u) => !u || /^about:blank$/i.test(u))) {
    return { action: 'park_blank_to_home', reason: 'home_missing_blank' };
  }
  if (list.some((u) => urlIsSkyResults(u))) {
    return { action: 'open_home_tab', reason: 'home_missing_listings_only' };
  }
  return { action: 'open_home_tab', reason: 'home_missing' };
}

function skyHomeTouchedPath() {
  return (
    process.env.SCRAPER_SKY_HOME_TOUCHED_AT ||
    process.env.FLIGHT_SKY_HOME_TOUCHED_AT ||
    '/var/lib/flight-scraper/sky-home-touched-at'
  );
}

function noteSkyHomeTouched(at = Date.now()) {
  try {
    const fs = require('fs');
    const path = require('path');
    const file = skyHomeTouchedPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${at}\n`, 'utf8');
  } catch {
    /* ignore */
  }
}

function loadSkyHomeTouchedAt() {
  try {
    const raw = require('fs').readFileSync(skyHomeTouchedPath(), 'utf8').trim();
    const ts = Number(raw) || Date.parse(raw) || 0;
    return Number.isFinite(ts) && ts > 0 ? ts : 0;
  } catch {
    return 0;
  }
}

/** True when keepalive/soft-touch ran after the latest chrome-restarted-at stamp. */
function homeTouchedSinceChromeRestart() {
  try {
    const { chromeRestartedAtMs } = require('./cdpHeal');
    const restarted = chromeRestartedAtMs();
    if (!restarted) return true;
    const touched = loadSkyHomeTouchedAt();
    return touched >= restarted;
  } catch {
    return true;
  }
}

async function softTouchHome(page) {
  if (!page) return;
  try {
    await page.bringToFront().catch(() => {});
    await page.mouse.move(380 + Math.random() * 220, 240 + Math.random() * 160);
    await page.evaluate(() => window.scrollBy(0, 120 + Math.floor(Math.random() * 180)));
    await new Promise((r) => setTimeout(r, 400 + Math.floor(Math.random() * 600)));
    noteSkyHomeTouched();
  } catch {
    /* ignore */
  }
}

/**
 * Ensure a bare Sky home tab exists in the shared CDP context.
 * Caller must already hold the CDP lock when calling from scrape finally.
 */
async function ensureSkyHomeTab(context, opts = {}) {
  const allowGoto = opts.allowGoto !== false;
  const soft = opts.softTouch !== false;
  const label = opts.label || 'sky-home-ensure';

  const existing = findSkyHomePage(context);
  if (existing) {
    if (soft) await softTouchHome(existing);
    return { ok: true, created: false, reason: 'home_present', page: existing };
  }

  if (contextHasSkyCaptcha(context)) {
    return { ok: false, created: false, reason: 'captcha', page: null };
  }

  if (!allowGoto) {
    return { ok: false, created: false, reason: 'no_home_deferred', page: null };
  }

  let acquireSkyNav;
  let recordSkyNavigation;
  try {
    ({ acquireSkyNav, recordSkyNavigation } = require('./skyGovernor'));
  } catch {
    return { ok: false, created: false, reason: 'governor_unavailable', page: null };
  }

  if (isSkyscannerBlockedSafe()) {
    return { ok: false, created: false, reason: 'sky_block', page: null };
  }

  // After-scrape restore may bypass the gate: search already paid a nav token and
  // we only park blank→home (never a dated deep-link). Periodic keepalive never
  // bypasses quiet/pace/budget/cold — CDP goto during cold re-armed PX.
  const bypassNavGate = !!opts.bypassNavGate;
  if (!bypassNavGate) {
    const nav = await acquireSkyNav(label);
    if (!nav.allowed) {
      return { ok: false, created: false, reason: `gated_${nav.reason || 'deny'}`, page: null };
    }
  }

  const home = skyHomeUrl();
  let page = findBlankPage(context);
  let opened = false;
  if (!page) {
    try {
      page = await context.newPage();
      opened = true;
    } catch (err) {
      return { ok: false, created: false, reason: `newpage_${String(err.message || err).slice(0, 60)}`, page: null };
    }
  }

  try {
    await page.goto(home, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    recordSkyNavigation();
  } catch (err) {
    try {
      recordSkyNavigation();
    } catch {
      /* ignore */
    }
    let url = '';
    try {
      url = page.url();
    } catch {
      url = '';
    }
    const { isCaptchaHardUrl, isSkyBareHomeUrl } = sessionHelpers();
    if (isCaptchaHardUrl(url)) {
      return { ok: false, created: opened, reason: 'park_home_hit_captcha', page };
    }
    if (!isSkyBareHomeUrl(url)) {
      if (opened) await page.close().catch(() => {});
      return { ok: false, created: false, reason: `goto_failed_${String(err.message || err).slice(0, 40)}`, page: null };
    }
  }

  let url = '';
  try {
    url = page.url();
  } catch {
    url = '';
  }
  {
    const { isCaptchaHardUrl, isSkyBareHomeUrl } = sessionHelpers();
    if (isCaptchaHardUrl(url)) {
      return { ok: false, created: true, reason: 'park_home_hit_captcha', page };
    }
    if (!isSkyBareHomeUrl(url)) {
      return { ok: false, created: true, reason: `not_home_after_goto:${String(url).slice(0, 60)}`, page };
    }
  }
  if (soft) await softTouchHome(page);
  console.log(`[flight-scraper] sky home ensure ok created=1 url=${String(url).slice(0, 80)}`);
  return { ok: true, created: true, reason: 'created', page };
}

/**
 * Best-effort after a Sky scrape finally — restore home without throwing.
 * Already inside CDP lock.
 */
async function ensureSkyHomeAfterScrape(context) {
  if (!context) return;
  try {
    // Search busy flag may still be set in finally — allow ensure anyway so the
    // home tab is restored before the next idle stretch.
    const result = await ensureSkyHomeTab(context, {
      allowGoto: true,
      softTouch: false,
      bypassNavGate: true,
      label: 'sky-home-after-scrape',
    });
    if (!result.ok) {
      console.log(
        `[flight-scraper] sky home ensure after scrape deferred reason=${result.reason}`,
      );
    } else if (!result.created) {
      console.log('[flight-scraper] sky home ensure after scrape already present');
    }
  } catch (err) {
    console.log(
      `[flight-scraper] sky home ensure after scrape error=${String(err.message || err).slice(0, 100)}`,
    );
  }
}

async function connectContext(cdpUrl) {
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(cdpUrl);
  const contexts = browser.contexts();
  const context = contexts[0] || (await browser.newContext({ viewport: { width: 1400, height: 900 } }));
  return { browser, context };
}

async function runSkyHomeKeepaliveOnce(config = {}) {
  if (keepaliveIntervalMs() === 0 && !config.force) {
    return { ok: false, reason: 'disabled' };
  }
  if (isSearchBusy()) return { ok: false, reason: 'search_busy' };
  if (cdpLockBusy()) return { ok: false, reason: 'cdp_busy' };
  if (isSkyscannerBlockedSafe()) return { ok: false, reason: 'sky_block' };

  let decision;
  try {
    const { canNavigateNow } = require('./skyGovernor');
    decision = canNavigateNow();
    // Quiet = anti-rearm after wall/clear — skip entirely.
    if (!decision.ok && decision.reason === 'quiet') {
      return { ok: false, reason: 'quiet' };
    }
  } catch {
    /* governor optional */
  }

  const cdpUrls =
    config.cdpUrls?.length > 0 ? config.cdpUrls : config.cdpUrl ? [config.cdpUrl] : [];
  const cdpUrl = cdpUrls[0] || process.env.SCRAPER_CDP_URLS?.split(',')[0]?.trim();
  if (!cdpUrl) return { ok: false, reason: 'no_cdp' };

  return withCdpLock(async () => {
    if (isSearchBusy()) return { ok: false, reason: 'search_busy' };
    let browser;
    try {
      const connected = await connectContext(cdpUrl);
      browser = connected.browser;
      const { context } = connected;
      const tabs = [];
      for (const p of context.pages()) {
        try {
          tabs.push(p.url());
        } catch {
          tabs.push('');
        }
      }
      let idleMs = Number.POSITIVE_INFINITY;
      try {
        const { loadLastSkyNavAt } = require('./skyPace');
        const lastNav = loadLastSkyNavAt();
        idleMs = lastNav ? Date.now() - lastNav : Number.POSITIVE_INFINITY;
      } catch {
        /* optional */
      }
      const reloadAfter = Math.min(
        Math.max(Number(process.env.SCRAPER_SKY_IDLE_REWARM_MS || 2_700_000) || 2_700_000, 600_000),
        6 * 3600_000,
      );
      const coldMs = chromeColdRemainingMsSafe();
      const needsPostColdReload =
        coldMs <= 0 && inPostRestartWarmWindow() && !homeReloadedSinceChromeRestart();
      const plan = decideHomeKeepalive(tabs, {
        blocked: isSkyscannerBlockedSafe(),
        quiet: decision && !decision.ok && decision.reason === 'quiet',
        busy: false,
        cold: coldMs > 0,
        idleMs,
        reloadAfterMs: reloadAfter,
        needsPostColdReload,
      });
      console.log(
        `[flight-scraper] sky home keepalive plan=${plan.action} reason=${plan.reason} tabs=${tabs.length} idleMs=${Math.round(idleMs)} coldMs=${coldMs} needsPostColdReload=${needsPostColdReload ? 1 : 0}`,
      );
      if (plan.action === 'skip') return { ok: false, reason: plan.reason };

      if (plan.action === 'soft_touch') {
        const home = findSkyHomePage(context);
        await softTouchHome(home);
        console.log('[flight-scraper] sky home keepalive soft-touch ok');
        return { ok: true, reason: 'soft_touch' };
      }

      if (plan.action === 'reload_home') {
        const home = findSkyHomePage(context);
        let acquireSkyNav;
        let recordSkyNavigation;
        try {
          ({ acquireSkyNav, recordSkyNavigation } = require('./skyGovernor'));
        } catch {
          return { ok: false, reason: 'governor_unavailable' };
        }
        const nav = await acquireSkyNav('sky-home-reload');
        if (!nav.allowed) {
          // Reload is a real goto — still soft-touch when cold/quiet/paced denies.
          await softTouchHome(home);
          return { ok: false, reason: `gated_reload_${nav.reason || 'deny'}` };
        }
        try {
          await home.goto(skyHomeUrl(), { waitUntil: 'domcontentloaded', timeout: 25_000 });
          recordSkyNavigation();
          let href = '';
          try {
            href = home.url();
          } catch {
            /* ignore */
          }
          if (urlIsCaptcha(href)) {
            console.warn('[flight-scraper] sky home keepalive reload hit captcha — not stamping reloaded');
            return { ok: false, reason: 'reload_captcha' };
          }
          noteSkyHomeReloaded();
        } catch {
          try {
            recordSkyNavigation();
          } catch {
            /* ignore */
          }
          return { ok: false, reason: 'reload_failed' };
        }
        await softTouchHome(home);
        console.log('[flight-scraper] sky home keepalive reload ok');
        return { ok: true, reason: 'reload_home' };
      }

      const ensured = await ensureSkyHomeTab(context, {
        allowGoto: true,
        softTouch: true,
        label: 'sky-home-keepalive',
      });
      console.log(
        `[flight-scraper] sky home keepalive ensure ok=${ensured.ok ? 1 : 0} reason=${ensured.reason} created=${ensured.created ? 1 : 0}`,
      );
      return { ok: ensured.ok, reason: ensured.reason, created: ensured.created };
    } finally {
      if (browser) await browser.close().catch(() => {});
    }
  });
}

let keepaliveTimer = null;
let lastKeepaliveAttemptAt = 0;

function startSkyHomeKeepaliveLoop(config) {
  const interval = keepaliveIntervalMs();
  if (!interval) {
    console.log('[flight-scraper] sky home keepalive disabled (SCRAPER_SKY_HOME_KEEPALIVE_MS=0)');
    return;
  }
  if (keepaliveTimer) return;

  const run = () => {
    lastKeepaliveAttemptAt = Date.now();
    runSkyHomeKeepaliveOnce(config).catch((err) => {
      console.warn(`[flight-scraper] sky home keepalive error: ${err.message || err}`);
    });
  };

  // Poll often; throttle to cold/post-restart cadence while chrome-restarted-at is
  // fresh, else the normal 45m interval. Cold is 15m — jumping to 45m right when
  // cold ends skipped the post-cold reload_home (sess_dnfn7gj2kydh).
  const tickMs = 30_000;
  const tick = () => {
    const coldMs = chromeColdRemainingMsSafe();
    const warmPostRestart =
      coldMs <= 0 && inPostRestartWarmWindow() && !homeReloadedSinceChromeRestart();
    const dueMs = coldMs > 0 || warmPostRestart ? keepaliveColdIntervalMs() : interval;
    if (lastKeepaliveAttemptAt && Date.now() - lastKeepaliveAttemptAt < dueMs) return;
    run();
  };

  // First pass after a short settle — restore home lost by the previous scrape /
  // Chrome restart (about:blank).
  setTimeout(run, 20_000);
  keepaliveTimer = setInterval(tick, tickMs);
  console.log(
    `[flight-scraper] sky home keepalive every ${Math.round(interval / 1000)}s (cold/post-restart every ${Math.round(keepaliveColdIntervalMs() / 1000)}s; soft-touch / reload / ensure home)`,
  );
}

module.exports = {
  keepaliveIntervalMs,
  keepaliveColdIntervalMs,
  skyHomeUrl,
  findSkyHomePage,
  decideHomeKeepalive,
  softTouchHome,
  noteSkyHomeTouched,
  loadSkyHomeTouchedAt,
  homeTouchedSinceChromeRestart,
  noteSkyHomeReloaded,
  loadSkyHomeReloadedAt,
  homeReloadedSinceChromeRestart,
  postRestartWarmWindowMs,
  inPostRestartWarmWindow,
  ensureSkyHomeTab,
  ensureSkyHomeAfterScrape,
  runSkyHomeKeepaliveOnce,
  startSkyHomeKeepaliveLoop,
};
