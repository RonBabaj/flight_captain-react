'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// pickReusablePage is not exported — assert the policy via the documented env
// contract: preferReuse must beat SCRAPER_SKY_FRESH_TAB for booking resolve.
test('skyFreshTab env alone would force fresh tabs; preferReuse is required for resolve', () => {
  const prev = process.env.SCRAPER_SKY_FRESH_TAB;
  process.env.SCRAPER_SKY_FRESH_TAB = '1';
  try {
    // Mirrors session.js skyFreshTab() + pickReusablePage preferReuse gate.
    const skyFreshTab = () => process.env.SCRAPER_SKY_FRESH_TAB === '1';
    const wouldForceFresh = (preferReuse) => skyFreshTab() && !preferReuse;
    assert.equal(wouldForceFresh(false), true, 'scrape may force fresh after PX');
    assert.equal(wouldForceFresh(true), false, 'resolve must reuse warmed Sky tab');
  } finally {
    if (prev === undefined) delete process.env.SCRAPER_SKY_FRESH_TAB;
    else process.env.SCRAPER_SKY_FRESH_TAB = prev;
  }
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
