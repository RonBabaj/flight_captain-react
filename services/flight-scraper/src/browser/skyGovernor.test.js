'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-gov-'));

process.env.SCRAPER_SKY_GOVERNOR = '1';
process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS = '60';
process.env.SCRAPER_SKY_NAV_BUDGET = '3';
process.env.SCRAPER_SKY_NAV_WINDOW_MS = '10000';
process.env.SCRAPER_SKY_CACHE_TTL_MS = '60000';
process.env.SCRAPER_SKY_STALE_MAX_MS = '120000';
process.env.SCRAPER_SKY_QUEUE_MAX = '4';
process.env.SCRAPER_SKY_POST_CLEAR_QUIET_MS = '5000';
process.env.SCRAPER_SKY_GOVERNOR_MAX_WAIT_MS = '0';
process.env.SCRAPER_SKY_LAST_NAV = path.join(tmpRoot, 'sky-last-nav');
process.env.SCRAPER_SKY_QUIET_UNTIL = path.join(tmpRoot, 'sky-quiet-until');
process.env.SCRAPER_SKY_NAV_LOG = path.join(tmpRoot, 'sky-nav-log.json');
process.env.SCRAPER_SKY_CACHE_FILE = path.join(tmpRoot, 'sky-result-cache.json');

// Re-require after env so module reads test paths.
delete require.cache[require.resolve('./skyPace')];
delete require.cache[require.resolve('./skyGovernor')];
const gov = require('./skyGovernor');

function baseReq(overrides = {}) {
  return {
    origin: 'TLV',
    destination: 'VIE',
    departureDate: '2026-12-20',
    returnDate: '2026-12-27',
    adults: 1,
    children: 0,
    infants: 0,
    cabinClass: 'ECONOMY',
    checkedBags: false,
    ...overrides,
  };
}

test('skyRouteKey is stable for same quote semantics', () => {
  gov._resetForTests();
  assert.equal(gov.skyRouteKey(baseReq()), gov.skyRouteKey(baseReq()));
  assert.notEqual(
    gov.skyRouteKey(baseReq()),
    gov.skyRouteKey(baseReq({ departureDate: '2026-12-21' })),
  );
});

test('burst: at most N Sky navigations per window regardless of search rate', async () => {
  gov._resetForTests();
  process.env.SCRAPER_SKY_NAV_BUDGET = '3';
  process.env.SCRAPER_SKY_NAV_WINDOW_MS = '600000';
  process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS = '0';
  process.env.SCRAPER_SKY_QUEUE_MAX = '0'; // isolate sync path from background refresh races
  delete require.cache[require.resolve('./skyPace')];
  delete require.cache[require.resolve('./skyGovernor')];
  const g = require('./skyGovernor');
  g._resetForTests();

  let liveCalls = 0;
  const scrapeFn = async () => {
    liveCalls += 1;
    g.recordSkyNavigation();
    return {
      offers: [{ price: { amount: 100 + liveCalls, currency: 'USD' } }],
      error: undefined,
    };
  };

  const results = [];
  // 12 rapid searches across slightly different dates — only budget allows live gotos.
  for (let i = 0; i < 12; i++) {
    const req = baseReq({ departureDate: `2026-12-${String(15 + (i % 8)).padStart(2, '0')}` });
    // eslint-disable-next-line no-await-in-loop
    results.push(await g.runGovernedSkyScrape(req, {}, scrapeFn));
  }

  assert.equal(liveCalls, 3, `expected 3 live navigations, got ${liveCalls}`);
  const live = results.filter((r) => r.status === 'live');
  const deferred = results.filter((r) =>
    ['paced', 'queued', 'quiet', 'cached', 'stale'].includes(r.status),
  );
  assert.equal(live.length, 3);
  assert.equal(deferred.length, 9);
  assert.ok(results.every((r) => r.site === 'skyscanner'));
  // Deferred must not look like PX blocked.
  assert.ok(deferred.every((r) => !r.error || !/perimeterx|captcha/i.test(r.error)));
});

test('coalesce: identical in-flight scrapes share one live call', async () => {
  gov._resetForTests();
  process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS = '0';
  process.env.SCRAPER_SKY_NAV_BUDGET = '5';
  delete require.cache[require.resolve('./skyPace')];
  delete require.cache[require.resolve('./skyGovernor')];
  const g = require('./skyGovernor');
  g._resetForTests();

  let liveCalls = 0;
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const scrapeFn = async () => {
    liveCalls += 1;
    await gate;
    g.recordSkyNavigation();
    return { offers: [{ id: 'a' }], error: undefined };
  };

  const req = baseReq();
  const p1 = g.runGovernedSkyScrape(req, {}, scrapeFn);
  const p2 = g.runGovernedSkyScrape(req, {}, scrapeFn);
  release();
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(liveCalls, 1);
  assert.equal(a.status, 'live');
  assert.equal(b.status, 'live');
  assert.equal(a.offers.length, 1);
  assert.equal(b.offers.length, 1);
});

test('fresh cache reuse marks cacheHit and does not navigate', async () => {
  gov._resetForTests();
  process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS = '0';
  process.env.SCRAPER_SKY_NAV_BUDGET = '5';
  process.env.SCRAPER_SKY_CACHE_TTL_MS = '600000';
  delete require.cache[require.resolve('./skyPace')];
  delete require.cache[require.resolve('./skyGovernor')];
  const g = require('./skyGovernor');
  g._resetForTests();

  let liveCalls = 0;
  const scrapeFn = async () => {
    liveCalls += 1;
    g.recordSkyNavigation();
    return { offers: [{ id: 'cached-offer' }], error: undefined };
  };
  const req = baseReq({ destination: 'BCN' });
  const first = await g.runGovernedSkyScrape(req, {}, scrapeFn);
  const second = await g.runGovernedSkyScrape(req, {}, scrapeFn);
  assert.equal(first.status, 'live');
  assert.equal(second.status, 'cached');
  assert.equal(second.cacheHit, true);
  assert.equal(second.offers[0].id, 'cached-offer');
  assert.equal(liveCalls, 1);
});

test('post-clear quiet defers navigation', async () => {
  gov._resetForTests();
  process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS = '0';
  process.env.SCRAPER_SKY_NAV_BUDGET = '5';
  process.env.SCRAPER_SKY_POST_CLEAR_QUIET_MS = '60000';
  delete require.cache[require.resolve('./skyPace')];
  delete require.cache[require.resolve('./skyGovernor')];
  const g = require('./skyGovernor');
  g._resetForTests();
  g.notePostClearQuiet();

  let liveCalls = 0;
  const scrapeFn = async () => {
    liveCalls += 1;
    return { offers: [{ id: 'x' }], error: undefined };
  };
  const out = await g.runGovernedSkyScrape(baseReq({ destination: 'MAD' }), {}, scrapeFn);
  assert.equal(liveCalls, 0);
  assert.equal(out.status, 'quiet');
  assert.ok((out.waitMs || 0) > 0);
});

test('acquireSkyNav denies during quiet without long sleep', async () => {
  gov._resetForTests();
  process.env.SCRAPER_SKY_POST_CLEAR_QUIET_MS = '60000';
  process.env.SCRAPER_SKY_GOVERNOR_MAX_WAIT_MS = '0';
  delete require.cache[require.resolve('./skyPace')];
  delete require.cache[require.resolve('./skyGovernor')];
  const g = require('./skyGovernor');
  g._resetForTests();
  g.noteWallQuiet();
  const t0 = Date.now();
  const nav = await g.acquireSkyNav('sky-test');
  const elapsed = Date.now() - t0;
  assert.equal(nav.allowed, false);
  assert.equal(nav.reason, 'quiet');
  assert.ok(elapsed < 2000, `acquire slept too long: ${elapsed}ms`);
});

test('runGovernedSkyScrape defers live nav while Chrome is cold after restart', async () => {
  const restartPath = path.join(tmpRoot, 'chrome-restarted-at');
  fs.writeFileSync(restartPath, new Date().toISOString(), 'utf8');
  fs.writeFileSync(process.env.SCRAPER_SKY_QUIET_UNTIL, '0\n', 'utf8');
  fs.writeFileSync(process.env.SCRAPER_SKY_LAST_NAV, '0\n', 'utf8');
  process.env.SCRAPER_CHROME_RESTARTED_AT = restartPath;
  process.env.SCRAPER_CHROME_COLD_MS = '600000';
  process.env.SCRAPER_SKY_GOVERNOR_MAX_WAIT_MS = '0';
  process.env.SCRAPER_SKY_POST_CLEAR_QUIET_MS = '0';
  process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS = '0';
  delete require.cache[require.resolve('./cdpHeal')];
  delete require.cache[require.resolve('./skyPace')];
  delete require.cache[require.resolve('./skyGovernor')];
  const g = require('./skyGovernor');
  g._resetForTests();

  let liveCalls = 0;
  const scrapeFn = async () => {
    liveCalls += 1;
    return { offers: [{ id: 'cold' }], error: undefined };
  };
  const out = await g.runGovernedSkyScrape(baseReq({ destination: 'ATH' }), {}, scrapeFn);
  assert.equal(liveCalls, 0, 'must not goto Sky on cold Chrome');
  assert.equal(out.status, 'cold_chrome');
  assert.ok((out.note || '').includes('cold_chrome'), `note=${out.note}`);
  assert.ok((out.waitMs || 0) > 0);
});

test('notePostClearQuiet stamps wall-cleared-gen; noteWallQuiet does not', () => {
  const genPath = path.join(tmpRoot, 'sky-wall-cleared-gen');
  process.env.SCRAPER_SKY_WALL_CLEARED_GEN = genPath;
  process.env.SCRAPER_SKY_POST_CLEAR_QUIET_MS = '60000';
  fs.writeFileSync(process.env.SCRAPER_SKY_QUIET_UNTIL, '0\n', 'utf8');
  try {
    fs.unlinkSync(genPath);
  } catch {
    /* missing */
  }
  delete require.cache[require.resolve('./skyPace')];
  delete require.cache[require.resolve('./skyGovernor')];
  const g = require('./skyGovernor');
  g._resetForTests();
  g.noteWallQuiet();
  assert.equal(fs.existsSync(genPath), false, 'wall quiet must not stamp wall-cleared-gen');
  const quietRaw = fs.readFileSync(process.env.SCRAPER_SKY_QUIET_UNTIL, 'utf8').trim();
  assert.ok(quietRaw.includes('wall'), `quiet file should tag wall: ${quietRaw}`);
  g.notePostClearQuiet();
  assert.equal(fs.existsSync(genPath), true, 'post-clear must stamp wall-cleared-gen');
  const gen = Number(fs.readFileSync(genPath, 'utf8').trim());
  assert.ok(gen > 0);
});

test('parseQuietFileRaw keeps first-field compat', () => {
  delete require.cache[require.resolve('./skyGovernor')];
  const g = require('./skyGovernor');
  assert.deepEqual(g.parseQuietFileRaw('1796730629975'), { until: 1796730629975, reason: '' });
  assert.deepEqual(g.parseQuietFileRaw('1796730629975 wall'), {
    until: 1796730629975,
    reason: 'wall',
  });
});

test('notePxFailure applies burn cool-down after N consecutive fails', () => {
  fs.writeFileSync(process.env.SCRAPER_SKY_QUIET_UNTIL, '0\n', 'utf8');
  process.env.SCRAPER_SKY_POST_CLEAR_QUIET_MS = '5000';
  process.env.SCRAPER_SKY_PX_BURN_COOLDOWN_MS = '120000';
  process.env.SCRAPER_SKY_PX_BURN_FAIL_N = '3';
  delete require.cache[require.resolve('./skyPace')];
  delete require.cache[require.resolve('./skyGovernor')];
  const g = require('./skyGovernor');
  g._resetForTests();
  const t0 = 1_700_000_000_000;
  g.notePxFailure(t0);
  let quietRaw = fs.readFileSync(process.env.SCRAPER_SKY_QUIET_UNTIL, 'utf8').trim();
  assert.ok(quietRaw.includes('wall'), `fail#1 should be wall: ${quietRaw}`);
  g.notePxFailure(t0 + 61_000);
  quietRaw = fs.readFileSync(process.env.SCRAPER_SKY_QUIET_UNTIL, 'utf8').trim();
  assert.ok(quietRaw.includes('wall'), `fail#2 should be wall: ${quietRaw}`);
  g.notePxFailure(t0 + 122_000);
  quietRaw = fs.readFileSync(process.env.SCRAPER_SKY_QUIET_UNTIL, 'utf8').trim();
  assert.ok(quietRaw.includes('burn'), `fail#3 should be burn: ${quietRaw}`);
  const until = Number(quietRaw.split(/\s+/)[0]);
  assert.ok(until >= t0 + 122_000 + 120_000 - 1000, `burn until too short: ${until}`);
  g.notePxCleared();
  g.notePostClearQuiet(t0 + 200_000);
  quietRaw = fs.readFileSync(process.env.SCRAPER_SKY_QUIET_UNTIL, 'utf8').trim();
  assert.ok(quietRaw.includes('post-clear'), `clear should retag post-clear: ${quietRaw}`);
});
