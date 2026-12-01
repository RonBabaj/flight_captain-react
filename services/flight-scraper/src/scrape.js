'use strict';

const { scrapeKiwi } = require('./sites/kiwi');
const { scrapeSkyscanner } = require('./sites/skyscanner');
const { scrapeExpedia } = require('./sites/expedia');
const { isSkyscannerBlocked, clearSkyscannerBlocked } = require('./warm');
const { resetCdpLock } = require('./browser/cdpLock');
const { chromeRecentlyRestarted } = require('./browser/cdpHeal');
const {
  totalScrapeBudgetMs,
  siteTimeBudgetMs,
  siteEnvCapMs,
} = require('./scrapeBudget');
const SITE_FNS = {
  kiwi: scrapeKiwi,
  skyscanner: scrapeSkyscanner,
  expedia: scrapeExpedia,
};

function hasCdp(config) {
  return !!(config.cdpUrls?.length || config.cdpUrl);
}

async function runWithSiteBudget(site, req, config) {
  const started = Date.now();
  const budgetMs = config.siteMaxMs;
  const fn = SITE_FNS[site];
  if (!fn) {
    return { site, offers: [], error: `unknown site ${site}`, durationMs: 0 };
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
      console.log(`[flight-scraper] site=${site} siteMaxMs=${budgetMs} exceeded`);
      resetCdpLock(`${site}_site_budget`);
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
  // Orphaned CDP scrapes often finish with offers shortly after the site budget race
  // (prod: 90s/210s empty → ~223s with offers). Wait a short grace before returning empty.
  if (timedOut && result.error === 'site time budget exceeded') {
    const graceMs = Math.min(
      Math.max(Number(process.env.SCRAPER_SITE_BUDGET_GRACE_MS || 45_000) || 45_000, 0),
      90_000,
    );
    if (graceMs > 0) {
      const late = await Promise.race([
        work,
        new Promise((resolve) => setTimeout(() => resolve(null), graceMs)),
      ]);
      if (late && (late.offers || []).length) {
        console.log(
          `[flight-scraper] site=${site} recovered after budget offers=${late.offers.length} durationMs=${late.durationMs}`,
        );
        if (site === 'skyscanner') clearSkyscannerBlocked();
        return late;
      }
    }
    work.catch(() => {});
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

async function scrapeAll(req, config) {
  const sites = (req.sites && req.sites.length ? req.sites : config.defaultSites).map((s) =>
    String(s).toLowerCase(),
  );
  const unique = [...new Set(sites)];
  const started = Date.now();

  // CDP: Kiwi before Skyscanner. Sky-first burned the budget and crashed Chrome under PX,
  // leaving Kiwi with ECONNRESET and GF2-only results.
  const kiwiBeforeSky = (sites) => {
    const kiwi = sites.filter((s) => s === 'kiwi');
    const sky = sites.filter((s) => s === 'skyscanner');
    const rest = sites.filter((s) => s !== 'kiwi' && s !== 'skyscanner');
    return [...kiwi, ...rest, ...sky];
  };
  let orderedSites =
    hasCdp(config) && (unique.includes('skyscanner') || unique.includes('kiwi'))
      ? kiwiBeforeSky(unique)
      : unique;
  // Cold Chrome after watchdog restart is PX-risky — keep Kiwi first, but do NOT
  // preemptively mark Skyscanner blocked (that skipped/poisoned real scrapes).
  if (hasCdp(config) && chromeRecentlyRestarted() && unique.includes('skyscanner')) {
    orderedSites = kiwiBeforeSky(unique);
    console.log('[flight-scraper] Chrome recently restarted — scrape kiwi before skyscanner');
  }
  const pxCooldown =
    hasCdp(config) && unique.includes('skyscanner') && unique.includes('kiwi') && isSkyscannerBlocked();
  if (pxCooldown) {
    orderedSites = kiwiBeforeSky(unique);
    console.log('[flight-scraper] skyscanner PX cooldown — scrape kiwi before skyscanner');
  }

  let results;
  // Parallel CDP tabs routinely trip Skyscanner PerimeterX on the shared VPS Chrome profile.
  // On CDP, always run Skyscanner first (alone), then other OTAs — even when SCRAPER_SERIAL_SITES=0.
  if (unique.length > 1 && hasCdp(config)) {
    console.log(`[flight-scraper] serial CDP scrape sites=${orderedSites.join(',')}`);
    results = await scrapeSerial(req, config, orderedSites, { skyscannerPxCooldown: pxCooldown });
    // Do not run a second full Skyscanner scrape in the same request — it routinely pushes
    // scrapeAll past the API soft deadline when the first pass already hit PerimeterX.
  } else if (config.serialSites) {
    console.log(`[flight-scraper] serial scrape sites=${orderedSites.join(',')}`);
    results = await scrapeSerial(req, config, orderedSites, { skyscannerPxCooldown: pxCooldown });
  } else {
    results = await Promise.all(unique.map((site) => runWithSiteBudget(site, req, config)));
  }

  console.log(
    `[flight-scraper] scrapeAll done durationMs=${Date.now() - started} sites=${results
      .map((r) => `${r.site}:${r.offers?.length || 0}/${r.durationMs || 0}ms`)
      .join(',')}`,
  );
  return { sites: results };
}

module.exports = { scrapeAll, SITE_FNS };