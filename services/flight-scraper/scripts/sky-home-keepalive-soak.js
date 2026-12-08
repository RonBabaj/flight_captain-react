#!/usr/bin/env node
'use strict';

/**
 * Log / CDP soak for Sky home keepalive.
 *
 * Modes:
 *   --decide     pure tab-set decision (no CDP)
 *   --ensure     connect CDP, ensure home tab exists (uses governor unless --force-bypass)
 *   --idle-sim   stamp sky-last-nav old + ensure home (controlled idle prelude)
 *
 * Exit 0 on pass. Intended for VPS: docker exec flight-scraper node scripts/sky-home-keepalive-soak.js --ensure
 */

const {
  decideHomeKeepalive,
  runSkyHomeKeepaliveOnce,
  ensureSkyHomeTab,
  findSkyHomePage,
  skyHomeUrl,
} = require('../src/browser/skyHomeKeepalive');
const { withCdpLock } = require('../src/browser/cdpLock');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  if (!next || next.startsWith('--')) return true;
  return next;
}

async function main() {
  if (arg('--decide')) {
    const tabs = [
      'https://www.skyscanner.fr/transport/vols/tlv/mad/261226/270102/',
      'about:blank',
    ];
    const d = decideHomeKeepalive(tabs);
    console.log(JSON.stringify({ mode: 'decide', tabs, decision: d }, null, 2));
    if (d.action !== 'park_blank_to_home') {
      process.exitCode = 1;
      return;
    }
    console.log('SOAK_OK decide');
    return;
  }

  const cdpUrl =
    process.env.SCRAPER_CDP_URL ||
    (process.env.SCRAPER_CDP_URLS || '').split(',')[0]?.trim() ||
    'http://127.0.0.1:9223';

  if (arg('--idle-sim')) {
    const fs = require('fs');
    const path =
      process.env.SCRAPER_SKY_LAST_NAV ||
      process.env.FLIGHT_SKY_LAST_NAV ||
      '/var/lib/flight-scraper/sky-last-nav';
    const ageMs = Number(arg('--idle-age-ms', 12 * 3600_000)) || 12 * 3600_000;
    const stamped = Date.now() - ageMs;
    try {
      fs.mkdirSync(require('path').dirname(path), { recursive: true });
      fs.writeFileSync(path, `${stamped}\n`, 'utf8');
      console.log(`idle-sim stamped last-nav ageMs=${ageMs} path=${path}`);
    } catch (err) {
      console.warn(`idle-sim stamp failed: ${err.message || err}`);
    }
  }

  if (arg('--ensure') || arg('--idle-sim')) {
    const result = await runSkyHomeKeepaliveOnce({
      cdpUrl,
      force: true,
    });
    console.log(JSON.stringify({ mode: 'ensure', cdpUrl, result, homeUrl: skyHomeUrl() }, null, 2));

    // Re-check tabs via CDP
    const { chromium } = require('playwright');
    await withCdpLock(async () => {
      const browser = await chromium.connectOverCDP(cdpUrl);
      try {
        const context = browser.contexts()[0];
        const tabs = [];
        for (const p of context.pages()) {
          try {
            tabs.push(p.url());
          } catch {
            tabs.push('');
          }
        }
        const home = findSkyHomePage(context);
        console.log(JSON.stringify({ tabs, hasHome: !!home }, null, 2));
        if (!home) {
          // Last chance: direct ensure with bypass (after scrape style)
          const ensured = await ensureSkyHomeTab(context, {
            allowGoto: true,
            softTouch: true,
            bypassNavGate: !!arg('--force-bypass'),
            label: 'sky-home-soak',
          });
          console.log(JSON.stringify({ ensured }, null, 2));
          if (!ensured.ok) {
            process.exitCode = 1;
            return;
          }
        }
        console.log('SOAK_OK ensure');
      } finally {
        await browser.close().catch(() => {});
      }
    });
    return;
  }

  console.error('Usage: sky-home-keepalive-soak.js --decide | --ensure | --idle-sim [--force-bypass]');
  process.exitCode = 2;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
