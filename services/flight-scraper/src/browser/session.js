'use strict';

const { chromium, firefox } = require('playwright');
const { stealthInitScript } = require('./stealth');
const { pageLooksBlocked } = require('./botWall');
const { dismissCookieBanners } = require('../sites/cookies');
const { withCdpLock } = require('./cdpLock');
const { getOpenPageHook } = require('./parallelContext');
const { blockHeavyResources } = require('./fastLoad');
const { requestCdpHeal } = require('./cdpHeal');
const { pxSolveAttempts } = require('./perimeterx');

let browserPromises = {};

/** Close ad/captcha/junk tabs so scrapes don't inherit a poisoned SPA tab. */
const SITE_HOST = {
  skyscanner: /skyscanner\.(fr|net|com|co\.uk|de|es|it|nl|pt)\//i,
  kiwi: /kiwi\.com\//i,
};

// Sticky Flight Chrome (mirrors FB monitor /home/fbmonitor/chrome-profile):
// Default ALWAYS reuses the headed CDP profile/tabs. Cold tabs re-arm captcha-v2.
// Opt-in escape hatch only: SCRAPER_SKY_FRESH_TAB=1 (ops debugging — not for prod).
// Do NOT call requestSkyFreshTab after PX — that was the cold-path that forced VNC.
let forceSkyFreshTabOnce = false;

function requestSkyFreshTab() {
  // Kept for rare manual/ops callers; production PX retries must NOT use this.
  forceSkyFreshTabOnce = true;
}

function skyFreshTab() {
  if (forceSkyFreshTabOnce) {
    forceSkyFreshTabOnce = false;
    return true;
  }
  return process.env.SCRAPER_SKY_FRESH_TAB === '1';
}

function cdpConnectRetries() {
  return Math.min(Math.max(Number(process.env.SCRAPER_CDP_CONNECT_RETRIES || 4) || 4, 1), 8);
}

async function connectOverCdp(cdpUrl) {
  let lastErr;
  const attempts = cdpConnectRetries();
  for (let i = 0; i < attempts; i++) {
    try {
      return await chromium.connectOverCDP(cdpUrl, { timeout: 20_000 });
    } catch (err) {
      lastErr = err;
      // Do not spam heal on every retry — that used to force-kill Chrome mid-search
      // and re-arm PerimeterX for the next site.
      const backoff = Math.min(5000, 1000 * (i + 1));
      await new Promise((r) => setTimeout(r, backoff));
    }
  }
  // One heal request after all retries fail. Watchdog only kills if CDP HTTP is down.
  requestCdpHeal(String(lastErr?.message || lastErr || 'cdp_connect_failed'));
  throw lastErr || new Error(`CDP connect failed: ${cdpUrl}`);
}

function isCaptchaHardUrl(url) {
  return /captcha-v2|px-cloud|sttc\/px/i.test(String(url || ''));
}

/**
 * Sticky Flight Chrome keeps captcha-v2 tabs for human VNC Press&Hold.
 * Closing them forced cold nav that re-armed PerimeterX (live bot-protection path).
 * Fresh-tab debug (SCRAPER_SKY_FRESH_TAB=1) still closes poisoned tabs.
 */
function keepCaptchaTabsForVnc() {
  return !skyFreshTab();
}

/** Close a tab we used when it ended on PerimeterX so the next scrape does not reuse captcha. */
async function closePageIfPoisoned(page) {
  if (!page) return;
  let url = '';
  try {
    url = page.url();
  } catch {
    return;
  }
  if (keepCaptchaTabsForVnc() && isCaptchaHardUrl(url)) {
    try {
      await page.bringToFront();
    } catch {
      /* ignore */
    }
    return;
  }
  if (isCaptchaHardUrl(url) || (await pageLooksBlocked(page))) {
    await page.close().catch(() => {});
  }
}

/** Close captcha / PX tabs so the next navigation does not inherit a poisoned session. */
async function closePoisonedTabs(context, site) {
  if (!context) return;
  const keepCaptcha = keepCaptchaTabsForVnc();
  const pat = site ? SITE_HOST[site] : null;
  for (const p of context.pages()) {
    let url = '';
    try {
      url = p.url();
    } catch {
      continue;
    }
    if (keepCaptcha && isCaptchaHardUrl(url)) {
      continue;
    }
    const poisoned =
      isCaptchaHardUrl(url) || (pat && pat.test(url) && (await pageLooksBlocked(p)));
    if (poisoned) {
      await p.close().catch(() => {});
    }
  }
}

function isHealthySkyResultsUrl(url) {
  const u = String(url || '');
  if (!u || isCaptchaHardUrl(u)) return false;
  if (!SITE_HOST.skyscanner.test(u)) return false;
  return /\/transport\/(vols|flights)\//i.test(u);
}

/** Bare Sky marketing/home URL (not results, not captcha). Deep-linking from here re-arms PX. */
function isSkyBareHomeUrl(url) {
  const u = String(url || '');
  if (!u || /^about:blank$/i.test(u) || isCaptchaHardUrl(u)) return false;
  if (!SITE_HOST.skyscanner.test(u)) return false;
  if (isHealthySkyResultsUrl(u)) return false;
  try {
    const path = new URL(u).pathname || '/';
    return path === '/' || path === '' || /^\/(g\/|news|inspire|direkt)/i.test(path);
  } catch {
    return true;
  }
}

function skyUrlIsColdDeepLinkSource(url) {
  const u = String(url || '');
  return !u || /^about:blank$/i.test(u) || isSkyBareHomeUrl(u);
}

/** Prefer an already-open OTA tab (human-warmed) over a fresh tab that often hits bot walls. */
async function pickReusablePage(context, site, opts = {}) {
  // Booking resolve MUST reuse a warmed Sky tab — SCRAPER_SKY_FRESH_TAB=1 is for
  // scrape PX recovery only. A fresh resolve tab lands on captcha-v2 and returns
  // partners=0 (Continue then falls through to a non-bookable airline form).
  const forceFresh = site === 'skyscanner' && skyFreshTab() && !opts.preferReuse;
  if (forceFresh) {
    return null;
  }
  if (site) {
    await closePoisonedTabs(context, site);
  }
  const pat = SITE_HOST[site];
  if (!pat || !context) return null;

  // 1) Prefer a real dated/listing results tab (warm scrape / resolve).
  // When targetUrl is set (live search), ONLY reuse a listing that matches that
  // dated path. Mismatched stale listings + goto re-armed PX on Ron's
  // sess_dnekmvsiz7op (GF33/Kiwi10/Sky blocked) ~3h after a healthy e2e.
  if (site === 'skyscanner') {
    const { skyTabMatchesSearch } = require('./skyPace');
    const targetUrl = String(opts.targetUrl || '');
    for (const p of context.pages()) {
      let url = '';
      try {
        url = p.url();
      } catch {
        continue;
      }
      if (!isHealthySkyResultsUrl(url)) continue;
      if (targetUrl && !skyTabMatchesSearch(url, targetUrl)) {
        continue;
      }
      if (await pageLooksBlocked(p)) continue;
      return p;
    }
    // 2) Sticky VNC: reuse captcha-v2 for fail-fast — never open a cold tab beside it.
    // Prefer this over bare homepage; homepage + deep-link was the e2e PX re-arm path.
    if (keepCaptchaTabsForVnc() && pxSolveAttempts() === 0) {
      for (const p of context.pages()) {
        let url = '';
        try {
          url = p.url();
        } catch {
          continue;
        }
        if (isCaptchaHardUrl(url)) return p;
      }
    }
  }

  for (const p of context.pages()) {
    let url = '';
    try {
      url = p.url();
    } catch {
      continue;
    }
    if (isCaptchaHardUrl(url)) continue;
    // about:blank is never a reuse target (fresh tab → deep-link re-arms PX).
    if (!url || /^about:blank$/i.test(url)) continue;
    // Bare Sky home is handled below as last resort (better than newPage blank).
    if (site === 'skyscanner' && isSkyBareHomeUrl(url)) continue;
    // CRITICAL: mismatched Sky listings were skipped in step 1, but this generic
    // loop still returned them (sess_dnetv50sr2ly ATH tab → LIS goto → PX).
    // Results tabs are only eligible via step 1 (match) — never here.
    if (site === 'skyscanner' && isHealthySkyResultsUrl(url)) continue;
    // Kiwi: never reuse a /search/results/ tab for a different OD/dates. Stale SPA
    // shells + partial about:blank resets produced kiwi=0 while Sky was correctly quiet.
    if (site === 'kiwi' && /\/search\/results\//i.test(url)) {
      const targetUrl = String(opts.targetUrl || '');
      if (!targetUrl) continue;
      const norm = (u) =>
        String(u || '')
          .split('?')[0]
          .replace(/\/+$/, '')
          .toLowerCase();
      if (norm(url) !== norm(targetUrl)) continue;
    }
    if (!pat.test(url)) continue;
    if (await pageLooksBlocked(p)) continue;
    return p;
  }
  // 3) Sticky Sky: reuse bare homepage in the same profile instead of context.newPage()
  // about:blank. sess_dnegv4obx5q4 deep-linked from a fresh blank tab into PX after we
  // skipped the existing skyscanner.fr/ tab.
  if (site === 'skyscanner') {
    for (const p of context.pages()) {
      let url = '';
      try {
        url = p.url();
      } catch {
        continue;
      }
      if (isSkyBareHomeUrl(url)) return p;
    }
    // 4) Last resort before newPage(about:blank): any healthy mismatched listing.
    // After a successful scrape the home tab often disappears; without this fallback
    // sess_dnfa4frd07rn opened blank → refused deep-link → false "empty or unmatched json".
    // Caller MUST park to home before searching a different dated path.
    for (const p of context.pages()) {
      let url = '';
      try {
        url = p.url();
      } catch {
        continue;
      }
      if (!isHealthySkyResultsUrl(url)) continue;
      if (await pageLooksBlocked(p)) continue;
      return p;
    }
  }
  return null;
}

async function pruneJunkPages(context) {
  if (!context) return;
  const keepCaptcha = keepCaptchaTabsForVnc();
  const pages = context.pages();
  for (const p of pages) {
    let href = '';
    try {
      href = p.url();
    } catch {
      continue;
    }
    // Sticky: never prune captcha-v2 — operators Press&Hold on that tab via VNC.
    if (keepCaptcha && isCaptchaHardUrl(href)) continue;
    if (
      /safeframe|doubleclick|rubicon|onetag|px-cloud|captcha-v2|sttc\/px|googlesyndication|recaptcha|criteo|pubmatic|inmobi/i.test(
        href,
      )
    ) {
      await p.close().catch(() => {});
    }
  }
}

async function getBrowser(engine, headless, config) {
  const key = `${engine}:${headless}`;
  if (!browserPromises[key]) {
    const launchOpts = {
      headless: headless === 'false' ? false : true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
        '--window-size=1400,900',
      ],
    };
    if (config.display) {
      process.env.DISPLAY = config.display;
    }
    if (!headless && config.chromeExecutable) {
      launchOpts.executablePath = config.chromeExecutable;
    }
    if (engine === 'firefox') {
      browserPromises[key] = firefox.launch(launchOpts);
    } else {
      browserPromises[key] = chromium.launch(launchOpts);
    }
  }
  return browserPromises[key];
}

async function withPageViaCdp(cdpUrl, config, fn, _proxyUrl, options = {}) {
  return withCdpLock(async () => {
    // Reuse the default Chrome context — newContext() + service workers crashes Playwright CDP
    // (assert on service_worker target attach). Flight Chrome is started with SW disabled.
    const browser = await connectOverCdp(cdpUrl);
    const contexts = browser.contexts();
    const context = contexts[0] || (await browser.newContext({ viewport: { width: 1400, height: 900 } }));
    let ownedContext = contexts.length === 0;
    try {
      await context.addInitScript(stealthInitScript);
    } catch {
      /* already attached */
    }
    await pruneJunkPages(context);
    const site = String(options.site || '').toLowerCase();
    if (site) {
      await closePoisonedTabs(context, site);
    }
    // Fixed Sky search routine PRE: drop mismatched listings before pick/nav.
    // Leftover dated tabs + home deep-link re-armed PX (post-WebGL proof → 261218).
    if (site === 'skyscanner' && !options.preferReuse) {
      try {
        const {
          skyRoutineStep,
          closeMismatchedSkyListings,
          snapshotSkyTabs,
          getSkySearchTrace,
        } = require('./skySearchRoutine');
        skyRoutineStep('pre_prune', 'ok', { tabs: snapshotSkyTabs(context).length });
        if (getSkySearchTrace()) {
          getSkySearchTrace().tabSnapshotStart = snapshotSkyTabs(context);
        }
        await closeMismatchedSkyListings(context, options.targetUrl);
      } catch (err) {
        console.log(
          `[flight-scraper] sky routine pre_close failed: ${String(err.message || err).slice(0, 100)}`,
        );
      }
    }
    let page = site
      ? await pickReusablePage(context, site, {
          preferReuse: !!options.preferReuse,
          targetUrl: options.targetUrl,
        })
      : null;
    const reuse = !!page;
    if (!page) {
      page = await context.newPage();
      await blockHeavyResources(page);
    }
    if (site === 'skyscanner' && !options.preferReuse) {
      try {
        const { skyRoutineStep } = require('./skySearchRoutine');
        let pickUrl = '';
        try {
          pickUrl = page.url();
        } catch {
          pickUrl = '';
        }
        skyRoutineStep('pre_pick_tab', reuse ? 'ok' : 'deviate', {
          reuse: reuse ? 1 : 0,
          url: String(pickUrl).slice(0, 140),
          note: reuse ? 'picked_existing' : 'opened_blank_unexpected',
        });
      } catch {
        /* ignore */
      }
    }
    try {
      const out = await fn(page, {
        dismissCookieBanners,
        pageLooksBlocked,
        engine: 'chrome-cdp',
        cdpUrl,
        reusedTab: reuse,
      });
      return out;
    } finally {
      await closePageIfPoisoned(page);
      let pageUrl = '';
      try {
        pageUrl = page.url();
      } catch {
        pageUrl = '';
      }
      // Live search POST: restore clean home (close listings). Booking resolve keeps
      // the matching listing via preferReuse so partners can scrape without a new goto.
      const keepSkyListing =
        site === 'skyscanner' && isHealthySkyResultsUrl(pageUrl) && !!options.preferReuse;
      // Sticky: also keep captcha-v2 — withPageViaCdp is the single-site path that was
      // still page.close()-ing the VNC Press&Hold surface after #280/#281.
      const keepCaptcha = keepCaptchaTabsForVnc() && isCaptchaHardUrl(pageUrl);
      if (!reuse && !keepSkyListing && !keepCaptcha && !options.keepOpen) {
        try {
          await page.close();
        } catch {
          /* ignore */
        }
      } else if (
        site === 'skyscanner' &&
        !options.preferReuse &&
        isHealthySkyResultsUrl(pageUrl) &&
        !keepCaptcha
      ) {
        // Search turned home→listing on a reused tab — close it; home ensure follows.
        try {
          await page.close();
        } catch {
          /* ignore */
        }
      }
      if (site === 'skyscanner') {
        try {
          const { restoreSkySearchPostconditions, snapshotSkyTabs, getSkySearchTrace } = require(
            './skySearchRoutine',
          );
          await restoreSkySearchPostconditions(context, {
            preferReuse: !!options.preferReuse,
          });
          const tr = getSkySearchTrace();
          if (tr) tr.tabSnapshotEnd = snapshotSkyTabs(context);
        } catch {
          /* best-effort — fall back to home-only ensure */
          try {
            const { ensureSkyHomeAfterScrape } = require('./skyHomeKeepalive');
            await ensureSkyHomeAfterScrape(context);
          } catch {
            /* ignore */
          }
        }
      }
      if (site) {
        await closePoisonedTabs(context, site);
      }
      await pruneJunkPages(context);
      if (ownedContext) {
        try {
          await context.close();
        } catch {
          /* ignore */
        }
      }
      // Disconnect CDP client only — does not kill host Chrome.
      try {
        await browser.close();
      } catch {
        /* ignore */
      }
    }
  });
}

/**
 * Hold one CDP connection and run `fn({ openPage })` so multiple sites can
 * scrape in parallel tabs without racing connectOverCDP clients.
 */
async function withCdpBrowser(config, fn) {
  const cdpUrls =
    config.cdpUrls?.length > 0 ? config.cdpUrls : config.cdpUrl ? [config.cdpUrl] : [];
  if (!cdpUrls.length) {
    throw new Error('withCdpBrowser requires SCRAPER_CDP_URLS');
  }
  const cdpUrl = cdpUrls[0];
  return withCdpLock(async () => {
    const browser = await connectOverCdp(cdpUrl);
    const contexts = browser.contexts();
    const context = contexts[0] || (await browser.newContext({ viewport: { width: 1400, height: 900 } }));
    const ownedContext = contexts.length === 0;
    try {
      await context.addInitScript(stealthInitScript);
    } catch {
      /* already attached */
    }
    await pruneJunkPages(context);

    const openPage = async (pageFn, opts = {}) => {
      await pruneJunkPages(context);
      const site = String(opts.site || '').toLowerCase();
      if (site) {
        await closePoisonedTabs(context, site);
      }
      if (site === 'skyscanner' && !opts.preferReuse) {
        try {
          const {
            skyRoutineStep,
            closeMismatchedSkyListings,
            snapshotSkyTabs,
            getSkySearchTrace,
          } = require('./skySearchRoutine');
          skyRoutineStep('pre_prune', 'ok', { tabs: snapshotSkyTabs(context).length });
          if (getSkySearchTrace()) {
            getSkySearchTrace().tabSnapshotStart = snapshotSkyTabs(context);
          }
          await closeMismatchedSkyListings(context, opts.targetUrl);
        } catch (err) {
          console.log(
            `[flight-scraper] sky routine pre_close failed: ${String(err.message || err).slice(0, 100)}`,
          );
        }
      }
      let page = site
        ? await pickReusablePage(context, site, {
            preferReuse: !!opts.preferReuse,
            targetUrl: opts.targetUrl,
          })
        : null;
      let reuse = !!page;
      if (!page) {
        page = await context.newPage();
        await blockHeavyResources(page);
      }
      if (site === 'skyscanner' && !opts.preferReuse) {
        try {
          const { skyRoutineStep } = require('./skySearchRoutine');
          let pickUrl = '';
          try {
            pickUrl = page.url();
          } catch {
            pickUrl = '';
          }
          skyRoutineStep('pre_pick_tab', reuse ? 'ok' : 'deviate', {
            reuse: reuse ? 1 : 0,
            url: String(pickUrl).slice(0, 140),
            note: reuse ? 'picked_existing' : 'opened_blank_unexpected',
          });
        } catch {
          /* ignore */
        }
      }
      try {
        return await pageFn(page, {
          dismissCookieBanners,
          pageLooksBlocked,
          engine: 'chrome-cdp',
          cdpUrl,
          reusedTab: reuse,
        });
      } finally {
        await closePageIfPoisoned(page);
        let pageUrl = '';
        try {
          pageUrl = page.url();
        } catch {
          pageUrl = '';
        }
        const keepSkyListing =
          site === 'skyscanner' && isHealthySkyResultsUrl(pageUrl) && !!opts.preferReuse;
        const keepCaptcha = keepCaptchaTabsForVnc() && isCaptchaHardUrl(pageUrl);
        if (!reuse && !keepSkyListing && !keepCaptcha && !opts.keepOpen) {
          await page.close().catch(() => {});
        } else if (
          site === 'skyscanner' &&
          !opts.preferReuse &&
          isHealthySkyResultsUrl(pageUrl) &&
          !keepCaptcha
        ) {
          await page.close().catch(() => {});
        }
        if (site === 'skyscanner') {
          try {
            const { restoreSkySearchPostconditions, snapshotSkyTabs, getSkySearchTrace } = require(
              './skySearchRoutine',
            );
            await restoreSkySearchPostconditions(context, {
              preferReuse: !!opts.preferReuse,
            });
            const tr = getSkySearchTrace();
            if (tr) tr.tabSnapshotEnd = snapshotSkyTabs(context);
          } catch {
            try {
              const { ensureSkyHomeAfterScrape } = require('./skyHomeKeepalive');
              await ensureSkyHomeAfterScrape(context);
            } catch {
              /* ignore */
            }
          }
        }
        if (site) {
          await closePoisonedTabs(context, site);
        }
        await pruneJunkPages(context);
      }
    };

    try {
      return await fn({ openPage, browser, context, cdpUrl });
    } finally {
      if (ownedContext) {
        await context.close().catch(() => {});
      }
      await browser.close().catch(() => {});
    }
  });
}

async function withPage(config, fn, options = {}) {
  // Parallel multi-site scrape: reuse the shared CDP page factory (no nested lock).
  const hook = getOpenPageHook();
  if (typeof hook === 'function') {
    return hook(fn, options);
  }

  const proxyUrl = options.proxyUrl || config.proxyUrl;
  const cdpUrls =
    config.cdpUrls?.length > 0 ? config.cdpUrls : config.cdpUrl ? [config.cdpUrl] : [];

  if (cdpUrls.length > 0) {
    if (proxyUrl && !withPage._cdpProxyWarned) {
      withPage._cdpProxyWarned = true;
      console.warn(
        '[flight-scraper] SCRAPER_PROXY_URL does not apply to CDP tabs — set proxy on flight Chrome (scripts/vps/ensure-flight-chrome.sh + SCRAPER_PROXY_URL in backend/.env)',
      );
    }
    let lastErr;
    for (const cdpUrl of cdpUrls) {
      try {
        const out = await withPageViaCdp(cdpUrl, config, fn, proxyUrl, options);
        const empty = Array.isArray(out) ? out.length === 0 : !out;
        if (!empty) {
          return out;
        }
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) throw lastErr;
    return [];
  }

  const engines = options.engines || [config.browserEngine || 'chromium'];
  let lastErr;

  for (const engine of engines) {
    const browser = await getBrowser(engine, config.headless ? 'true' : 'false', config);
    const ctxOpts = {
      userAgent:
        engine === 'firefox'
          ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:131.0) Gecko/20100101 Firefox/131.0'
          : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      locale: 'en-US',
      timezoneId: 'America/New_York',
      viewport: { width: 1400, height: 900 },
      deviceScaleFactor: 1,
      hasTouch: false,
      isMobile: false,
      extraHTTPHeaders: {
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
      },
    };
    if (proxyUrl) ctxOpts.proxy = { server: proxyUrl };
    const context = await browser.newContext(ctxOpts);
    await context.addInitScript(stealthInitScript);
    const page = await context.newPage();
    await blockHeavyResources(page);
    try {
      const out = await fn(page, { dismissCookieBanners, pageLooksBlocked, engine });
      const empty = Array.isArray(out) ? out.length === 0 : !out;
      if (!empty || engines.length === 1) {
        return out;
      }
    } catch (err) {
      lastErr = err;
    } finally {
      await context.close();
    }
  }
  if (lastErr) throw lastErr;
  return [];
}

function isTransientScrapeError(msg) {
  return /Target page|has been closed|Timeout|net::|ECONNREFUSED|ECONNRESET|socket hang up|cdp|browser has been|Execution context was destroyed|most likely because of a navigation/i.test(
    String(msg || ''),
  );
}

function isRetriablePxError(msg) {
  // Hard PX often clears on a fresh tab + second hold (prod: sky-only 14 offers after
  // kiwi+sky burned on captcha-v2). Retry once instead of returning blocked immediately.
  return /perimeterx|captcha|bot (check|protection)|access banned/i.test(String(msg || ''));
}

async function runWithRetries(config, label, runner) {
  const attempts = Math.max(1, config.sessionRetries || 1);
  let lastError = `${label}: no offers`;
  for (let i = 0; i < attempts; i++) {
    try {
      const result = await runner(i);
      // Search scrapes return `offers`; booking resolve returns `partners`.
      // Preserve whichever the runner succeeded with — dropping partners left
      // Sky Book with cheapestOta=null and only a broken airline prefill.
      if (result?.partners?.length) {
        return { partners: result.partners, offers: result.offers || [], error: undefined };
      }
      if (result?.offers?.length) {
        return { offers: result.offers, partners: result.partners || [], error: undefined };
      }
      if (result?.error) lastError = result.error;
      // When auto-hold is off (sticky VNC path), fail fast — a second scrape just
      // burns the recover budget while captcha sits waiting for a human.
      const pxRetry =
        result?.error &&
        isRetriablePxError(result.error) &&
        i < attempts - 1 &&
        /skyscanner/i.test(label) &&
        pxSolveAttempts() > 0;
      if (pxRetry) {
        // Sticky-session retry on the same Chrome profile/tabs (FB-monitor style).
        // Never requestSkyFreshTab() here — a cold tab re-arms PerimeterX and burns the warm cookies.
        console.log(
          `[flight-scraper] ${label} PX blocked — sticky-session retry ${i + 2}/${attempts} (no fresh tab)`,
        );
        await new Promise((r) => setTimeout(r, 1200 + i * 400));
        continue;
      }
      // Empty result with a stable business error (wrong URL / calendar) — don't burn another scrape.
      if (result?.error && !isTransientScrapeError(result.error)) {
        break;
      }
    } catch (err) {
      lastError = `${label}: ${err.message || err}`;
      if (!isTransientScrapeError(lastError) || i === attempts - 1) {
        break;
      }
    }
  }
  return { offers: [], partners: [], error: lastError };
}

async function warmHomepage(page, url, config) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: config.navigationTimeoutMs });
  await dismissCookieBanners(page);
  await page.waitForTimeout(2000);
  if (await pageLooksBlocked(page)) {
    return false;
  }
  try {
    await page.waitForLoadState('networkidle', { timeout: 10000 });
  } catch {
    /* ok */
  }
  await page.waitForTimeout(1500);
  return !(await pageLooksBlocked(page));
}

module.exports = {
  pickReusablePage,
  closePoisonedTabs,
  closePageIfPoisoned,
  connectOverCdp,
  withPage,
  withCdpBrowser,
  runWithRetries,
  warmHomepage,
  pageLooksBlocked,
  pruneJunkPages,
  requestSkyFreshTab,
  keepCaptchaTabsForVnc,
  isCaptchaHardUrl,
  isHealthySkyResultsUrl,
  isSkyBareHomeUrl,
  skyUrlIsColdDeepLinkSource,
};
