'use strict';

// Skyscanner CDP scrape is opt-in via FLIGHT_SCRAPER_SITES (PX / cold_chrome cost).
// World Airfares MCP is auto-appended in scrapeAll when WORLD_AIRFARES_USE_MCP !== '0'.
const DEFAULT_SITES = ['kiwi'];

function parseSites(raw) {
  if (!raw || !String(raw).trim()) return [...DEFAULT_SITES];
  return String(raw)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function parseCdpUrls() {
  const raw =
    process.env.SCRAPER_CDP_URLS ||
    process.env.SCRAPER_CDP_URL ||
    'http://host.docker.internal:9224';
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

module.exports = {
  port: Number(process.env.PORT || 3099),
  token: (process.env.FLIGHT_SCRAPER_TOKEN || '').trim(),
  defaultSites: parseSites(process.env.FLIGHT_SCRAPER_SITES),
  parseSites,
  headless: process.env.PLAYWRIGHT_HEADLESS !== '0',
  maxOffersPerSite: Math.min(Number(process.env.SCRAPER_MAX_OFFERS || 60), 120),
  navigationTimeoutMs: Number(process.env.SCRAPER_NAV_TIMEOUT_MS || 45000),
  // Post-nav settle; keep short — JSON capture / selectors abort waits early.
  settleMs: Number(process.env.SCRAPER_SETTLE_MS || 800),
  dryRun: process.env.SCRAPER_DRY_RUN === '1',
  // Default: parallel Kiwi+Skyscanner tabs on one CDP Chrome.
  // Set SCRAPER_SERIAL_SITES=1 only on very low-RAM hosts.
  serialSites: process.env.SCRAPER_SERIAL_SITES === '1',
  proxyUrl: (process.env.SCRAPER_PROXY_URL || '').trim(),
  /** Headed flight Chrome on DISPLAY :99 via CDP (default gateway:9224). Not apartment :9223. */
  cdpUrls: parseCdpUrls(),
  cdpUrl: parseCdpUrls()[0] || '',
  display: (process.env.DISPLAY || '').trim(),
  chromeExecutable: (process.env.CHROME_EXECUTABLE_PATH || '').trim(),
  // Default 2: transient CDP flaps + one fresh-tab retry after Skyscanner PerimeterX.
  sessionRetries: Math.min(Math.max(Number(process.env.SCRAPER_SESSION_RETRIES || 2), 1), 5),
  browserEngine: (process.env.SCRAPER_BROWSER || 'chromium').trim().toLowerCase(),
  storageDir: (process.env.SCRAPER_STORAGE_DIR || '').trim(),
  /** Optional legacy REST path — off by default; Playwright is the primary Kiwi scraper. */
  tequilaKey:
    process.env.KIWI_USE_TEQUILA === '1' ? (process.env.KIWI_TEQUILA_API_KEY || '').trim() : '',
  /**
   * Kiwi public MCP (https://mcp.kiwi.com search-flight). Default ON.
   * Set KIWI_USE_MCP=0 to force the browser scrape path.
   */
  useKiwiMcp: process.env.KIWI_USE_MCP !== '0',
  /** Opt-in CDP browser fallback when MCP returns zero offers (default off — not cheap). */
  kiwiMcpFallbackBrowser: process.env.KIWI_MCP_FALLBACK_BROWSER === '1',
  kiwiMcpUrl: (process.env.KIWI_MCP_URL || 'https://mcp.kiwi.com/').trim(),
  kiwiMcpTimeoutMs: Number(process.env.KIWI_MCP_TIMEOUT_MS || 45_000),
  kiwiMcpMinIntervalMs: Number(process.env.KIWI_MCP_MIN_INTERVAL_MS || 750),
  /**
   * World Airfares public MCP (https://mcp.worldairfares.com search_flights). Default ON.
   * Set WORLD_AIRFARES_USE_MCP=0 to disable. Auto-appended to sites when enabled.
   */
  useWorldAirfaresMcp: process.env.WORLD_AIRFARES_USE_MCP !== '0',
  worldAirfaresMcpUrl: (process.env.WORLD_AIRFARES_MCP_URL || 'https://mcp.worldairfares.com').trim(),
  // VPS Docker→MCP can take 20–40s for search+pages; 45s left no headroom after slow init.
  worldAirfaresMcpTimeoutMs: Number(process.env.WORLD_AIRFARES_MCP_TIMEOUT_MS || 90_000),
  worldAirfaresMcpMinIntervalMs: Number(process.env.WORLD_AIRFARES_MCP_MIN_INTERVAL_MS || 750),
};
