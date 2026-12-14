'use strict';

/**
 * Keep headed Chrome CDP "warm": cookies dismissed, culture settled, tabs ready.
 * Cold scrapes hit PerimeterX / cookie walls and can take minutes; warming at
 * process start (and periodically) makes the first user search much faster.
 *
 * Warm is best-effort — timeouts/captchas must never crash the scraper process.
 * A partial warm is still useful (CDP reachable, some cookies set).
 *
 * IMPORTANT: Warm must not leave Kiwi SPA search state (origin/destination query)
 * sticky in the shared Chrome context — that redirects later scrapes to the wrong city.
 * Also skip Skyscanner homepage warm after a recent PX block (homepage warm worsens reputation).
 */
const { dismissCookieBanners } = require('./sites/cookies');
const { pageLooksBlocked } = require('./browser/botWall');
const { stealthInitScript } = require('./browser/stealth');
const { withCdpLock, cdpLockBusy } = require('./browser/cdpLock');
const { isSearchBusy } = require('./searchBusy');
const { trySolvePerimeterX } = require('./browser/perimeterx');
const { pickReusablePage, closePoisonedTabs } = require('./browser/session');

const { buildWarmUrlsForPass, isSkyCaptchaHoldUrl, shouldPruneWarmPage } = require('./warmPolicy');

let startupWarmPass = true;

function warmUrlsForPass() {
  const urls = buildWarmUrlsForPass({
    startupWarmPass,
    skyscannerBlockedUntil,
  });
  return urls.filter((url) => shouldWarmUrl(url));
}

// Keep warm navigations short so a hung Kiwi homepage cannot block a real search
// behind the shared CDP lock for nearly a minute.
const GOTO_TIMEOUT_MS = Math.max(
  8_000,
  Number(process.env.SCRAPER_WARM_GOTO_MS || 12_000) || 12_000,
);

/** Skip Skyscanner warm/scrape-assist for this long after a PX block. */
const SKY_BLOCK_COOLDOWN_MS = Math.max(
  60 * 60 * 1000,
  Number(process.env.SCRAPER_SKY_WARM_COOLDOWN_MS || 4 * 60 * 60 * 1000) || 4 * 60 * 60 * 1000,
);

let lastWarm = {
  at: 0,
  ok: false,
  detail: 'not started',
  sites: [],
};

let warmInFlight = null;
let skyscannerBlockedUntil = 0;

function skyBlockPath() {
  return (
    process.env.SCRAPER_SKY_BLOCK_UNTIL ||
    process.env.FLIGHT_SKY_BLOCK_UNTIL ||
    '/var/lib/flight-scraper/sky-block-until'
  );
}

function loadSkyBlockUntil() {
  try {
    const raw = require('fs').readFileSync(skyBlockPath(), 'utf8').trim();
    const ts = Number(raw) || Date.parse(raw) || 0;
    // Adopt the file value even when lowered/zeroed. X11 Hold PASS writes "0";
    // previously we only raised in-memory, so Node kept refusing deep-links as
    // refused_sky_block_until after the wall was cleared on disk.
    if (Number.isFinite(ts)) skyscannerBlockedUntil = Math.max(0, ts);
  } catch {
    // Missing file = cleared (ops delete happens). Leaving stale memory blocked
    // keepalive soft-touch for the whole cold window, then first deep-link PX'd
    // with never-touched home (sess_dnfmpkd869ba after #319).
    skyscannerBlockedUntil = 0;
  }
}

function persistSkyBlockUntil(until) {
  try {
    const fs = require('fs');
    const path = require('path');
    const file = skyBlockPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${until}\n`, 'utf8');
  } catch {
    /* ignore */
  }
}

loadSkyBlockUntil();

function warmStatus() {
  return {
    ...lastWarm,
    inFlight: !!warmInFlight,
    skyscannerWarmBlockedUntil: skyscannerBlockedUntil || undefined,
  };
}

async function pruneExtraPages(context) {
  const pages = context.pages();
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    let href = '';
    try {
      href = p.url();
    } catch {
      continue;
    }
    // Sticky single-window: never close captcha-v2 (VNC Hold). Old /captcha/ match did.
    if (!shouldPruneWarmPage(href, { index: i })) continue;
    await p.close().catch(() => {});
  }
}

/** True when a Sky captcha-v2 tab is open in the shared Flight Chrome window. */
async function contextHasSkyCaptchaHold(context) {
  for (const p of context.pages()) {
    try {
      if (isSkyCaptchaHoldUrl(p.url())) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

const { connectOverCdp } = require('./browser/session');

/**
 * Navigate with progressive wait strategy:
 * 1) commit (network response started) — enough to set cookies
 * 2) best-effort domcontentloaded — don't fail warm if SPA hangs
 */
async function gotoSoft(page, url) {
  try {
    await page.goto(url, { waitUntil: 'commit', timeout: GOTO_TIMEOUT_MS });
  } catch (err) {
    throw err;
  }
  try {
    await page.waitForLoadState('domcontentloaded', { timeout: Math.min(20_000, GOTO_TIMEOUT_MS) });
  } catch {
    /* SPA / bot interstitial may never fire DOMContentLoaded — still useful */
  }
  try {
    await page.waitForLoadState('networkidle', { timeout: 8_000 });
  } catch {
    /* ok */
  }
}

/** Drop sticky Kiwi route SPA keys (preserve Fingerprint / visitor trust). */
async function resetKiwiClientState(page) {
  try {
    await page.evaluate(() => {
      const routeKey = (k) =>
        /origin|destination|search|results|itinerar|route|place|slug|city|airport|booking|selected/i.test(
          String(k || ''),
        );
      const trustKey = (k) =>
        /fp|finger|_fs|botd|visitor|trust|_iidt|auth|session|cookie|consent/i.test(String(k || ''));
      const scrub = (store) => {
        try {
          const keys = [];
          for (let i = 0; i < store.length; i++) keys.push(store.key(i));
          for (const k of keys) {
            if (!k || trustKey(k) || !routeKey(k)) continue;
            try {
              store.removeItem(k);
            } catch {
              /* ignore */
            }
          }
        } catch {
          /* ignore */
        }
      };
      scrub(localStorage);
      scrub(sessionStorage);
    });
  } catch {
    /* ignore */
  }
  try {
    await page.goto('https://www.kiwi.com/en/', { waitUntil: 'commit', timeout: 20_000 });
  } catch {
    /* ignore */
  }
  // Drop query params if Kiwi rewrote to ?origin=...
  try {
    const href = page.url();
    if (/[?&]origin=/i.test(href) || /destination=/i.test(href)) {
      await page.goto('about:blank', { waitUntil: 'commit', timeout: 10_000 }).catch(() => {});
    }
  } catch {
    /* ignore */
  }
}

async function warmOne(cdpUrl, url) {
  return withCdpLock(async () => {
    const browser = await connectOverCdp(cdpUrl);
    try {
      const contexts = browser.contexts();
      // Always reuse the default context — tabs in ONE Flight Chrome window (never a 2nd window).
      const context = contexts[0] || (await browser.newContext({ viewport: { width: 1400, height: 900 } }));
      try {
        await context.addInitScript(stealthInitScript);
      } catch {
        /* already attached */
      }
      // Kiwi warm opens a new tab and steals focus; also used to prune captcha-v2. Skip entirely.
      if (await contextHasSkyCaptchaHold(context)) {
        console.log('[flight-scraper] warm skip — sky captcha-v2 open for VNC (keep frontmost)');
        return { url, skipped: true, reason: 'captcha_hold', reached: false };
      }
      await pruneExtraPages(context);
      const site = /skyscanner/i.test(url) ? 'skyscanner' : '';
      if (site) {
        await closePoisonedTabs(context, site);
      }
      let page = site ? await pickReusablePage(context, site) : null;
      let reuseTab = !!page;
      if (!page) {
        // Tab in the existing window — do not launch another Chrome window.
        page = await context.newPage();
      }
      try {
        await gotoSoft(page, url);
        await dismissCookieBanners(page).catch(() => {});
        await page.waitForTimeout(1500);
        let blocked = await pageLooksBlocked(page).catch(() => false);
        if (blocked && /skyscanner/i.test(url)) {
          const solved = await trySolvePerimeterX(page).catch(() => false);
          if (solved) blocked = false;
        }
        const title = await page.title().catch(() => '');
        const href = page.url();
        if (blocked && /skyscanner/i.test(url)) {
          await page.close().catch(() => {});
          reuseTab = false;
        }
        if (/kiwi\.com/i.test(url)) {
          await resetKiwiClientState(page);
        }
        return { url, blocked, title, href, reached: true, reusedTab: reuseTab };
      } finally {
        if (!reuseTab) {
          await page.close().catch(() => {});
        }
        if (/skyscanner/i.test(url)) {
          await closePoisonedTabs(context, 'skyscanner');
        }
        await pruneExtraPages(context);
      }
    } finally {
      await browser.close().catch(() => {});
    }
  });
}

function shouldWarmUrl(url) {
  if (/skyscanner/i.test(url) && Date.now() < skyscannerBlockedUntil) {
    return false;
  }
  return true;
}

async function warmAll(config) {
  if (warmInFlight) {
    return warmInFlight;
  }
  if (isSearchBusy() || cdpLockBusy()) {
    console.log('[flight-scraper] warm skip — search/CDP busy');
    return lastWarm;
  }
  warmInFlight = (async () => {
    if (isSearchBusy()) {
      lastWarm = { ...lastWarm, detail: 'skipped (search busy)', at: Date.now() };
      return lastWarm;
    }
    const cdpUrls =
      config.cdpUrls?.length > 0 ? config.cdpUrls : config.cdpUrl ? [config.cdpUrl] : [];
    if (!cdpUrls.length) {
      lastWarm = { at: Date.now(), ok: false, detail: 'no CDP endpoints', sites: [] };
      return lastWarm;
    }
    const sites = [];
    let reachedAny = false;
    let blockedAny = false;
    const urlsThisPass = warmUrlsForPass();
    startupWarmPass = false;
    for (const cdpUrl of cdpUrls) {
      for (const url of urlsThisPass) {
        if (isSearchBusy()) {
          console.log('[flight-scraper] warm abort — search started');
          lastWarm = { ...lastWarm, detail: 'aborted (search busy)', at: Date.now(), sites };
          return lastWarm;
        }
        if (!shouldWarmUrl(url)) {
          console.log(
            `[flight-scraper] warm skip ${url} (skyscanner cooldown until ${new Date(skyscannerBlockedUntil).toISOString()})`,
          );
          sites.push({
            cdpUrl,
            url,
            skipped: true,
            reason: 'skyscanner_cooldown',
            reached: false,
          });
          continue;
        }
        try {
          const result = await warmOne(cdpUrl, url);
          sites.push({ cdpUrl, ...result });
          if (result.reached) reachedAny = true;
          if (result.blocked) {
            blockedAny = true;
            if (/skyscanner/i.test(url)) {
              skyscannerBlockedUntil = Date.now() + SKY_BLOCK_COOLDOWN_MS;
            }
            console.log(
              `[flight-scraper] warm BLOCKED ${url} → ${String(result.href || '').slice(0, 80)}`,
            );
          } else {
            console.log(
              `[flight-scraper] warm ok ${url} → ${String(result.href || '').slice(0, 80)}`,
            );
          }
        } catch (err) {
          const msg = String(err.message || err);
          sites.push({ cdpUrl, url, error: msg, reached: false });
          console.warn(`[flight-scraper] warm soft-fail ${url}: ${msg.split('\n')[0]}`);
        }
      }
    }
    // One unblocked site is enough to call warm "ok" — Skyscanner often flashes PX
    // on the homepage while dated search URLs still work later.
    const ok = reachedAny && sites.some((s) => s.reached && !s.blocked && !s.error);
    lastWarm = {
      at: Date.now(),
      ok,
      detail: ok ? (blockedAny ? 'ready (some sites blocked)' : 'ready') : reachedAny ? 'partial' : 'unreachable',
      sites,
    };
    return lastWarm;
  })().finally(() => {
    warmInFlight = null;
  });
  return warmInFlight;
}

/**
 * Fire-and-forget warm after listen; re-warm on an interval so PX cookies stay fresh.
 */
function startWarmLoop(config) {
  const intervalMs = Math.max(
    10 * 60 * 1000,
    Number(process.env.SCRAPER_WARM_INTERVAL_MS || 30 * 60 * 1000) || 30 * 60 * 1000,
  );
  const run = () => {
    warmAll(config).catch((err) => {
      console.warn(`[flight-scraper] warm loop error: ${err.message || err}`);
    });
  };
  // Defer so /health is up and CDP/socat have a moment after compose start.
  setTimeout(run, 5_000);
  setInterval(run, intervalMs);
  console.log(`[flight-scraper] CDP warm loop every ${Math.round(intervalMs / 1000)}s (best-effort)`);
}

/** Call from Skyscanner scrape when PX wins — stops homepage warm from hammering captcha. */
function noteSkyscannerBlocked() {
  skyscannerBlockedUntil = Date.now() + SKY_BLOCK_COOLDOWN_MS;
  persistSkyBlockUntil(skyscannerBlockedUntil);
  try {
    const { notePxFailure } = require('./browser/skyGovernor');
    notePxFailure();
  } catch {
    /* governor optional during early boot */
  }
}

/**
 * Captcha-v2 already open (fail-fast, no new navigation). Hold owns clearing.
 * Do NOT count toward burn / re-stamp a fresh 4h block — searches discovering an
 * existing wall after Chrome boot PX used to burn 2.5h + 4h block without a
 * navigation (uuid 940c2150 / already_captcha ×3).
 * Ensure block stamp exists so deep-links stay refused until Hold PASS.
 */
function noteSkyscannerWallPresent() {
  loadSkyBlockUntil();
  if (!(Date.now() < skyscannerBlockedUntil)) {
    skyscannerBlockedUntil = Date.now() + SKY_BLOCK_COOLDOWN_MS;
    persistSkyBlockUntil(skyscannerBlockedUntil);
  }
  try {
    const { noteWallQuiet } = require('./browser/skyGovernor');
    noteWallQuiet();
  } catch {
    /* governor optional during early boot */
  }
}

function clearSkyscannerBlocked() {
  loadSkyBlockUntil();
  const wasBlocked = Date.now() < skyscannerBlockedUntil;
  skyscannerBlockedUntil = 0;
  persistSkyBlockUntil(0);
  // Only after a real wall clear (Hold / X11 / live offers while blocked) — not every success.
  if (wasBlocked) {
    try {
      const { notePostClearQuiet, notePxCleared } = require('./browser/skyGovernor');
      notePxCleared();
      notePostClearQuiet();
    } catch {
      /* ignore */
    }
  }
}

function isSkyscannerBlocked() {
  loadSkyBlockUntil();
  return Date.now() < skyscannerBlockedUntil;
}

module.exports = {
  warmAll,
  warmStatus,
  startWarmLoop,
  warmUrlsForPass,
  noteSkyscannerBlocked,
  noteSkyscannerWallPresent,
  clearSkyscannerBlocked,
  isSkyscannerBlocked,
};
