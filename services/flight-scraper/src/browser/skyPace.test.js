'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  skyMinNavIntervalMs,
  skyNavWaitMs,
  noteSkyNavigation,
  skyTabMatchesSearch,
  skyResultsPathKey,
} = require('./skyPace');

test('skyMinNavIntervalMs defaults to 120s; 0 disables', () => {
  const prev = process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS;
  try {
    delete process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS;
    assert.equal(skyMinNavIntervalMs(), 120_000);
    process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS = '0';
    assert.equal(skyMinNavIntervalMs(), 0);
    process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS = '90000';
    assert.equal(skyMinNavIntervalMs(), 90_000);
  } finally {
    if (prev === undefined) delete process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS;
    else process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS = prev;
  }
});

test('skyNavWaitMs enforces remaining interval after noteSkyNavigation', () => {
  const prevInterval = process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS;
  const prevPath = process.env.SCRAPER_SKY_LAST_NAV;
  const tmp = path.join(os.tmpdir(), `sky-last-nav-${process.pid}.txt`);
  try {
    process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS = '60000';
    process.env.SCRAPER_SKY_LAST_NAV = tmp;
    noteSkyNavigation(1_000_000);
    assert.equal(skyNavWaitMs(1_000_000), 60_000);
    assert.equal(skyNavWaitMs(1_030_000), 30_000);
    assert.equal(skyNavWaitMs(1_060_000), 0);
  } finally {
    if (prevInterval === undefined) delete process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS;
    else process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS = prevInterval;
    if (prevPath === undefined) delete process.env.SCRAPER_SKY_LAST_NAV;
    else process.env.SCRAPER_SKY_LAST_NAV = prevPath;
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
});

test('skyTabMatchesSearch skips goto on same dated path; rejects captcha', () => {
  const listing =
    'https://www.skyscanner.fr/transport/vols/tlv/vie/261218/261225/?adultsv2=1&cabinclass=economy';
  const same =
    'https://www.skyscanner.fr/transport/vols/tlv/vie/261218/261225/?adultsv2=1&rtn=1';
  const other =
    'https://www.skyscanner.fr/transport/vols/tlv/vie/261219/261226/?adultsv2=1';
  const captcha =
    'https://www.skyscanner.fr/sttc/px/captcha-v2/index.html?url=Lw==';
  assert.equal(skyTabMatchesSearch(listing, same), true);
  assert.equal(skyTabMatchesSearch(listing, other), false);
  assert.equal(skyTabMatchesSearch(captcha, listing), false);
  assert.equal(
    skyResultsPathKey(listing),
    'www.skyscanner.fr/transport/vols/tlv/vie/261218/261225',
  );
});
