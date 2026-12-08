'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { decideHomeKeepalive, keepaliveIntervalMs } = require('./skyHomeKeepalive');

test('decideHomeKeepalive: soft-touch when bare home present', () => {
  const d = decideHomeKeepalive([
    'https://www.skyscanner.fr/',
    'https://www.skyscanner.fr/transport/vols/tlv/mad/261219/261226/',
    'about:blank',
  ]);
  assert.equal(d.action, 'soft_touch');
  assert.equal(d.reason, 'home_present');
});

test('decideHomeKeepalive: reload home when idle exceeds threshold', () => {
  const d = decideHomeKeepalive(['https://www.skyscanner.fr/'], {
    idleMs: 12 * 3600_000,
    reloadAfterMs: 2_700_000,
  });
  assert.equal(d.action, 'reload_home');
  assert.equal(d.reason, 'home_present_idle');
});

test('decideHomeKeepalive: park blank when home missing (sess_dnfa4frd07rn shape)', () => {
  const d = decideHomeKeepalive([
    'https://www.skyscanner.fr/transport/vols/tlv/mad/261226/270102/',
    'https://www.skyscanner.fr/transport/vols/tlv/ath/261228/270104/',
    'about:blank',
  ]);
  assert.equal(d.action, 'park_blank_to_home');
  assert.equal(d.reason, 'home_missing_blank');
});

test('decideHomeKeepalive: cold skips CDP park/open; soft-touch only when home present', () => {
  const blank = decideHomeKeepalive(['about:blank'], { cold: true });
  assert.equal(blank.action, 'skip');
  assert.equal(blank.reason, 'cold_chrome_no_goto');
  const home = decideHomeKeepalive(['https://www.skyscanner.fr/'], {
    cold: true,
    idleMs: 12 * 3600_000,
    reloadAfterMs: 2_700_000,
  });
  assert.equal(home.action, 'soft_touch');
  assert.equal(home.reason, 'home_present_cold');
});

test('decideHomeKeepalive: post-restart quarantine soft-touch only (no CDP goto)', () => {
  const home = decideHomeKeepalive(['https://www.skyscanner.fr/'], {
    noGotoPostRestart: true,
    idleMs: 12 * 3600_000,
    reloadAfterMs: 2_700_000,
  });
  assert.equal(home.action, 'soft_touch');
  assert.equal(home.reason, 'home_present_post_restart');
  const blank = decideHomeKeepalive(['about:blank'], { noGotoPostRestart: true });
  assert.equal(blank.action, 'skip');
  assert.equal(blank.reason, 'post_restart_no_goto');
});

test('decideHomeKeepalive: open home when only listings', () => {
  const d = decideHomeKeepalive([
    'https://www.skyscanner.fr/transport/vols/tlv/mad/261219/261226/',
  ]);
  assert.equal(d.action, 'open_home_tab');
  assert.equal(d.reason, 'home_missing_listings_only');
});

test('decideHomeKeepalive: skip on captcha / quiet / busy / block', () => {
  assert.equal(
    decideHomeKeepalive(['https://www.skyscanner.fr/sttc/px/captcha-v2/index.html'], {}).action,
    'skip',
  );
  assert.equal(decideHomeKeepalive(['https://www.skyscanner.fr/'], { quiet: true }).reason, 'quiet');
  assert.equal(decideHomeKeepalive(['https://www.skyscanner.fr/'], { busy: true }).reason, 'search_busy');
  assert.equal(decideHomeKeepalive(['https://www.skyscanner.fr/'], { blocked: true }).reason, 'sky_block');
});

test('keepalive interval defaults on and can disable', () => {
  const prev = process.env.SCRAPER_SKY_HOME_KEEPALIVE_MS;
  try {
    delete process.env.SCRAPER_SKY_HOME_KEEPALIVE_MS;
    assert.equal(keepaliveIntervalMs(), 2_700_000);
    process.env.SCRAPER_SKY_HOME_KEEPALIVE_MS = '0';
    assert.equal(keepaliveIntervalMs(), 0);
  } finally {
    if (prev === undefined) delete process.env.SCRAPER_SKY_HOME_KEEPALIVE_MS;
    else process.env.SCRAPER_SKY_HOME_KEEPALIVE_MS = prev;
  }
});

test('keepalive cold interval is faster than default warm cadence', () => {
  const { keepaliveColdIntervalMs } = require('./skyHomeKeepalive');
  const prev = process.env.SCRAPER_SKY_HOME_KEEPALIVE_COLD_MS;
  try {
    delete process.env.SCRAPER_SKY_HOME_KEEPALIVE_COLD_MS;
    const cold = keepaliveColdIntervalMs();
    assert.ok(cold >= 15_000 && cold <= 600_000);
    assert.ok(cold < keepaliveIntervalMs() || keepaliveIntervalMs() === 0);
    process.env.SCRAPER_SKY_HOME_KEEPALIVE_COLD_MS = '45000';
    assert.equal(keepaliveColdIntervalMs(), 45_000);
  } finally {
    if (prev === undefined) delete process.env.SCRAPER_SKY_HOME_KEEPALIVE_COLD_MS;
    else process.env.SCRAPER_SKY_HOME_KEEPALIVE_COLD_MS = prev;
  }
});
