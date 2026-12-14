'use strict';

const { scrapeKiwi } = require('./sites/kiwi');
const { scrapeSkyscanner } = require('./sites/skyscanner');
const { scrapeExpedia } = require('./sites/expedia');
const { scrapeWorldAirfares } = require('./sites/worldAirfares');
const { isSkyscannerBlocked, clearSkyscannerBlocked } = require('./warm');
const { chromeRecentlyRestarted, requestCdpHeal } = require('./browser/cdpHeal');
const { resetCdpLock } = require('./browser/cdpLock');
const {
  totalScrapeBudgetMs,
  siteTimeBudgetMs,
  siteEnvCapMs,
} = require('./scrapeBudget');
const {
  governorEnabled,
  runGovernedSkyScrape,
  setLiveScrapeFn,
} = require('./browser/skyGovernor');

/** HTTP-only MCP sites — run in parallel with CDP serial chain (no Chrome). */
const HTTP_ONLY_SITES = new Set(['worldairfares']);

const SITE_FNS = {
  kiwi: scrapeKiwi,
  skyscanner: scrapeSkyscanner,
  expedia: scrapeExpedia,
  worldairfares: scrapeWorldAirfares,
};

setLiveScrapeFn(scrapeSkyscanner);

function hasCdp(config) {
  return !!(config.cdpUrls?.length || config.cdpUrl);
}

function siteBudgetGraceMs() {
  return Math.min(
    Math.max(Number(process.env.SCRAPER_SITE_BUDGET_GRACE_MS || 90_000) || 90_000, 15_000),
    300_000,
  );
}

/**
 * Await late in-flight work after siteMaxMs, but do not wait forever on a hung
 * connectOverCDP (Promise.race does not cancel Playwright). After grace, reset
 * the CDP lock queue and request a heal so the next search is not starved.
 */
async function awaitLateOrAbandon(site, work, budgetResult) {
  const graceMs = siteBudgetGraceMs();
  let graceTimer;
  const grace = new Promise((resolve) => {
    graceTimer = setTimeout(() => resolve({ __grace: true }), graceMs);
  });
  try {
    const outcome = await Promise.race([
      work.then((v) => ({ __late: v })).catch((e) => ({ __err: e })),
      grace,
    ]);
    if (outcome.__grace) {
      console.warn(
        `[flight-scraper] site=${site} still hung after siteMaxMs+graceMs=${graceMs} — reset CDP lock`,
      );
      resetCdpLock(`site_budget_hang site=${site}`);
      requestCdpHeal(`site_budget_hang site=${site}`);
      return budgetResult;
    }
    if (outcome.__err) {
      return {
        site,
        offers: [],
        error: String(outcome.__err.message || outcome.__err),
        durationMs: budgetResult.durationMs,
        status: 'error',
      };
    }
    return { __late: outcome.__late };
  } finally {
    clearTimeout(graceTimer);
  }
}

async function runWithSiteBudget(site, req, config) {
  const started = Date.now();
  const budgetMs = config.siteMaxMs;
  const fn = SITE_FNS[site];
  if (!fn) {
    return { site, offers: [], error: `unknown site ${site}`, durationMs: 0 };
  }
  // Sky governor: defer/cache without sleeping on CDP so Kiwi (this or other users)
  // is not stalled by SCRAPER_SKY_MIN_NAV_INTERVAL_MS waits.
  if (site === 'skyscanner' && governorEnabled()) {
    const workGov = (async () => {
      try {
        const result = await runGovernedSkyScrape(req, config, fn);
        const durationMs = result.durationMs ?? Date.now() - started;
        console.log(
          `[flight-scraper] site=${site} status=${result.status || 'live'} durationMs=${durationMs} offers=${
            (result.offers || []).length
          }${result.cacheHit ? ' cacheHit=1' : ''}${
            result.error ? ` error=${String(result.error).slice(0, 120)}` : ''
          }${result.note ? ` note=${String(result.note).slice(0, 80)}` : ''}`,
        );
        if ((result.offers || []).length && result.status === 'live') {
          clearSkyscannerBlocked();
        }
        return { ...result, site: 'skyscanner', durationMs };
      } catch (err) {
        const durationMs = Date.now() - started;
        console.log(
          `[flight-scraper] site=${site} durationMs=${durationMs} error=${String(err.message || err).slice(0, 120)}`,
        );
        return { site, offers: [], error: String(err.message || err), durationMs, status: 'error' };
      }
    })();
    // Governor defer/cache is fast — still honor siteMaxMs for live scrapes.
    if (!budgetMs || budgetMs < 1000) {
      return workGov;
    }
    let timer;
    let timedOut = false;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        console.log(
          `[flight-scraper] site=${site} siteMaxMs=${budgetMs} exceeded — waiting for in-flight scrape`,
        );
        resolve({
          site,
          offers: [],
          error: 'site time budget exceeded',
          durationMs: Date.now() - started,
          status: 'error',
        });
      }, budgetMs);
    });
    const result = await Promise.race([workGov, timeout]);
    clearTimeout(timer);
    if (timedOut && result.error === 'site time budget exceeded') {
      const outcome = await awaitLateOrAbandon(site, workGov, result);
      if (outcome.__late) {
        const late = outcome.__late;
        if (late && (late.offers || []).length) {
          console.log(
            `[flight-scraper] site=${site} recovered after budget offers=${late.offers.length} durationMs=${late.durationMs}`,
          );
          if (late.status === 'live') clearSkyscannerBlocked();
          return { ...late, error: undefined };
        }
        if (late) return late;
      }
      return outcome;
    }
    return result;
  }

  const work = (async () => {
    try {
      const { offers, error } = await fn(req, config);
      const durationMs = Date.now() - started;
      console.log(
        `[flight-scraper] site=${site} durationMs=${durationMs} offers=${(offers || []).length}${
          error ? ` error=${String(error).slice(0, 120)}` : ''
        }`,
      );
      if (site === 'skyscanner' && (offers || []).length) {
        clearSkyscannerBlocked();
      }
      return {
        site,
        offers: offers || [],
        error,
        durationMs,
      };
    } catch (err) {
      const durationMs = Date.now() - started;
      console.log(
        `[flight-scraper] site=${site} durationMs=${durationMs} error=${String(err.message || err).slice(0, 120)}`,
      );
      return { site, offers: [], error: String(err.message || err), durationMs };
    }
  })();

  if (!budgetMs || budgetMs < 1000) {
    return work;
  }

  let timer;
  let timedOut = false;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      // Fairness signal only — do not reset CDP lock or discard the in-flight scrape.
      // Prod sess_dn9aqaaou9jx: empty at 150s → 16 Sky offers at 232s after we already returned.
      console.log(
        `[flight-scraper] site=${site} siteMaxMs=${budgetMs} exceeded — waiting for in-flight scrape`,
      );
      resolve({
        site,
        offers: [],
        error: 'site time budget exceeded',
        durationMs: Date.now() - started,
      });
    }, budgetMs);
  });
  const result = await Promise.race([work, timeout]);
  clearTimeout(timer);
  // Await late work so UI searches keep late Sky offers — but abandon hung CDP.
  if (timedOut && result.error === 'site time budget exceeded') {
    const outcome = await awaitLateOrAbandon(site, work, result);
    if (outcome.__late) {
      const late = outcome.__late;
      if (late && (late.offers || []).length) {
        console.log(
          `[flight-scraper] site=${site} recovered after budget offers=${late.offers.length} durationMs=${late.durationMs}`,
        );
        if (site === 'skyscanner') clearSkyscannerBlocked();
        return { ...late, error: undefined };
      }
      if (late) return late;
    }
    return outcome;
  }
  return result;
}

async function scrapeSerial(req, config, orderedSites, opts = {}) {
  const started = Date.now();
  const scrapeBudgetMs = totalScrapeBudgetMs();
  const results = [];
  for (let i = 0; i < orderedSites.length; i++) {
    const site = orderedSites[i];
    const elapsed = Date.now() - started;
    const remaining = scrapeBudgetMs - elapsed;
    if (remaining < 5000) {
      console.log(`[flight-scraper] scrapeAll budget exceeded — skip ${site}`);
      results.push({ site, offers: [], error: 'scrape budget exceeded', durationMs: 0 });
      continue;
    }
    const sitesLeft = orderedSites.length - i;
    const siteMaxMs = siteTimeBudgetMs(site, remaining, sitesLeft, opts);
    console.log(`[flight-scraper] site=${site} budgetMs=${siteMaxMs} remainingMs=${remaining}`);
    const siteConfig = { ...config, siteMaxMs };
    results.push(await runWithSiteBudget(site, req, siteConfig));
  }
  return results;
}

function withWorldAirfaresSite(sites, config) {
  const out = [...sites];
  if (config.useWorldAirfaresMcp !== false && !out.includes('worldairfares')) {
    out.push('worldairfares');
  }
  if (config.useWorldAirfaresMcp === false) {
    return out.filter((s) => s !== 'worldairfares');
  }
  return out;
}

async function scrapeAll(req, config) {
  const sites = withWorldAirfaresSite(
    (req.sites && req.sites.length ? req.sites : config.defaultSites).map((s) =>
      String(s).toLowerCase(),
    ),
    config,
  );
  const unique = [...new Set(sites)];
  const started = Date.now();

  const httpSites = unique.filter((s) => HTTP_ONLY_SITES.has(s));
  const browserSites = unique.filter((s) => !HTTP_ONLY_SITES.has(s));

  // CDP: Kiwi before Skyscanner. Sky-first burned the budget and crashed Chrome under PX,
  // leaving Kiwi with ECONNRESET and GF2-only results.
  const kiwiBeforeSky = (siteList) => {
    const kiwi = siteList.filter((s) => s === 'kiwi');
    const sky = siteList.filter((s) => s === 'skyscanner');
    const rest = siteList.filter((s) => s !== 'kiwi' && s !== 'skyscanner');
    return [...kiwi, ...rest, ...sky];
  };
  let orderedSites =
    hasCdp(config) && (browserSites.includes('skyscanner') || browserSites.includes('kiwi'))
      ? kiwiBeforeSky(browserSites)
      : browserSites;
  // Cold Chrome after watchdog/rollout restart is PX-risky. Keep Kiwi first; Sky live
  // nav is gated by skyGovernor canNavigateNow(cold_chrome) so we do not re-arm PX.
  if (hasCdp(config) && chromeRecentlyRestarted() && browserSites.includes('skyscanner')) {
    orderedSites = kiwiBeforeSky(browserSites);
    console.log(
      '[flight-scraper] Chrome recently restarted — kiwi first; Sky deferred (cold_chrome gate)',
    );
  }
  const pxCooldown =
    hasCdp(config) &&
    browserSites.includes('skyscanner') &&
    browserSites.includes('kiwi') &&
    isSkyscannerBlocked();
  if (pxCooldown) {
    orderedSites = kiwiBeforeSky(browserSites);
    console.log('[flight-scraper] skyscanner PX cooldown — scrape kiwi before skyscanner');
  }

  const runBrowserSites = async () => {
    if (!orderedSites.length) return [];
    // Parallel CDP tabs routinely trip Skyscanner PerimeterX on the shared VPS Chrome profile.
    // On CDP, always run Skyscanner alone in serial with other browser OTAs.
    if (orderedSites.length > 1 && hasCdp(config)) {
      console.log(`[flight-scraper] serial CDP scrape sites=${orderedSites.join(',')}`);
      return scrapeSerial(req, config, orderedSites, { skyscannerPxCooldown: pxCooldown });
    }
    if (config.serialSites) {
      console.log(`[flight-scraper] serial scrape sites=${orderedSites.join(',')}`);
      return scrapeSerial(req, config, orderedSites, { skyscannerPxCooldown: pxCooldown });
    }
    return Promise.all(orderedSites.map((site) => runWithSiteBudget(site, req, config)));
  };

  // HTTP MCP providers (World Airfares) run concurrently with CDP Kiwi/Sky — no Chrome contention.
  let results;
  if (httpSites.length && orderedSites.length) {
    console.log(
      `[flight-scraper] parallel http+cdp http=${httpSites.join(',')} cdp=${orderedSites.join(',')}`,
    );
    const [httpResults, browserResults] = await Promise.all([
      Promise.all(httpSites.map((site) => runWithSiteBudget(site, req, config))),
      runBrowserSites(),
    ]);
    results = [...httpResults, ...browserResults];
  } else if (httpSites.length) {
    results = await Promise.all(httpSites.map((site) => runWithSiteBudget(site, req, config)));
  } else {
    results = await runBrowserSites();
  }

  console.log(
    `[flight-scraper] scrapeAll done durationMs=${Date.now() - started} sites=${results
      .map((r) => `${r.site}:${r.offers?.length || 0}/${r.durationMs || 0}ms`)
      .join(',')}`,
  );
  return { sites: results };
}

module.exports = { scrapeAll, SITE_FNS };