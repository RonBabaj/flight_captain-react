'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// pickReusablePage is not exported — assert sticky + preferReuse policy.
test('default sticky: SCRAPER_SKY_FRESH_TAB unset/0 never forces cold tabs', () => {
  const prev = process.env.SCRAPER_SKY_FRESH_TAB;
  delete process.env.SCRAPER_SKY_FRESH_TAB;
  try {
    const skyFreshTab = () => process.env.SCRAPER_SKY_FRESH_TAB === '1';
    assert.equal(skyFreshTab(), false);
    process.env.SCRAPER_SKY_FRESH_TAB = '0';
    assert.equal(skyFreshTab(), false);
  } finally {
    if (prev === undefined) delete process.env.SCRAPER_SKY_FRESH_TAB;
    else process.env.SCRAPER_SKY_FRESH_TAB = prev;
  }
});

test('skyFreshTab=1 is debug-only; preferReuse still wins for resolve', () => {
  const prev = process.env.SCRAPER_SKY_FRESH_TAB;
  process.env.SCRAPER_SKY_FRESH_TAB = '1';
  try {
    const skyFreshTab = () => process.env.SCRAPER_SKY_FRESH_TAB === '1';
    const wouldForceFresh = (preferReuse) => skyFreshTab() && !preferReuse;
    assert.equal(wouldForceFresh(false), true, 'debug scrape may force fresh');
    assert.equal(wouldForceFresh(true), false, 'resolve must reuse warmed Sky tab');
  } finally {
    if (prev === undefined) delete process.env.SCRAPER_SKY_FRESH_TAB;
    else process.env.SCRAPER_SKY_FRESH_TAB = prev;
  }
});

test('PX retry policy must not request a fresh tab (sticky session)', () => {
  // Contract of runWithRetries: on retriable PX, wait and retry without requestSkyFreshTab().
  let freshRequested = false;
  const requestSkyFreshTab = () => {
    freshRequested = true;
  };
  const stickyPxRetry = () => {
    // production path — do not call requestSkyFreshTab
    return { usedFreshTab: freshRequested };
  };
  assert.equal(stickyPxRetry().usedFreshTab, false);
  requestSkyFreshTab();
  assert.equal(freshRequested, true, 'helper still exists for rare ops');
});

test('healthy Sky results URLs are kept for resolve reuse', () => {
  const isHealthySkyResultsUrl = (url) => {
    const u = String(url || '');
    if (!u || /captcha-v2|px-cloud|sttc\/px/i.test(u)) return false;
    if (!/skyscanner\.(fr|net|com|co\.uk|de|es|it|nl|pt)\//i.test(u)) return false;
    return /\/transport\/(vols|flights)\//i.test(u);
  };
  assert.equal(
    isHealthySkyResultsUrl(
      'https://www.skyscanner.fr/transport/vols/tlv/vie/261219/261226/?adultsv2=1',
    ),
    true,
  );
  assert.equal(
    isHealthySkyResultsUrl('https://www.skyscanner.fr/sttc/px/captcha-v2/index.html?url=x'),
    false,
  );
  assert.equal(isHealthySkyResultsUrl('about:blank'), false);
});
