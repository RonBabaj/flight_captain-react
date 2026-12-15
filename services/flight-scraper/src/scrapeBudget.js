'use strict';

function totalScrapeBudgetMs() {
  return Math.min(
    Math.max(Number(process.env.SCRAPER_ALL_MAX_MS || 480_000) || 480_000, 120_000),
    720_000,
  );
}

function siteEnvCapMs(site) {
  const envKey =
    site === 'skyscanner'
      ? 'SCRAPER_SKY_MAX_MS'
      : site === 'kiwi'
        ? 'SCRAPER_KIWI_MAX_MS'
        : site === 'expedia'
          ? 'SCRAPER_EXPEDIA_MAX_MS'
          : site === 'worldairfares'
            ? 'SCRAPER_WORLD_AIRFARES_MAX_MS'
            : '';
  // Sky PX hold+hydrate regularly needs ~180–240s even off cooldown (prod: 232s).
  // Kiwi Fingerprint Soft Challenge (_fs-ch) + umbrella often needs 90–180s.
  // World Airfares is HTTP MCP (parallel with CDP); allow headroom for slow init+pages+retry.
  const fallback =
    site === 'skyscanner'
      ? 260_000
      : site === 'kiwi'
        ? 240_000
        : site === 'expedia'
          ? 150_000
          : site === 'worldairfares'
            ? 180_000
            : 180_000;
  if (!envKey) return fallback;
  const raw = process.env[envKey];
  const n = Number(raw || fallback);
  return Math.min(Math.max(Number.isFinite(n) ? n : fallback, 30_000), 300_000);
}

/** Fair split of remaining wall clock across sites still to run. */
function siteTimeBudgetMs(site, remainingMs, sitesLeft, opts = {}) {
  const left = Math.max(1, sitesLeft);
  const share = Math.floor(remainingMs / left);
  let cap = siteEnvCapMs(site);
  if (opts.skyscannerPxCooldown && site === 'skyscanner') {
    // PX-hot path used to SHRINK Sky to 90s — that is the opposite of what we need.
    // Hold + card hydrate regularly needs 150–220s; the 90s race returned
    // "site time budget exceeded" to the UI while the orphaned scrape later found offers.
    // Sky-only tests never set skyscannerPxCooldown (needs kiwi+sky), so they looked fine.
    // Observed orphaned success ~223s after a 90s/210s race — keep headroom under soft timeout.
    const pxBudget = Math.min(
      Math.max(Number(process.env.SCRAPER_SKY_COOLDOWN_MAX_MS || 240_000) || 240_000, 180_000),
      300_000,
    );
    cap = Math.max(cap, pxBudget);
  }
  return Math.max(15_000, Math.min(share, cap));
}

module.exports = {
  totalScrapeBudgetMs,
  siteEnvCapMs,
  siteTimeBudgetMs,
};