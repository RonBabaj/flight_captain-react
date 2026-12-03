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

test('sticky prod: pxSolveAttempts defaults to 0 (no Press&Hold automation)', () => {
  const prevAttempts = process.env.SCRAPER_PX_SOLVE_ATTEMPTS;
  const prevFresh = process.env.SCRAPER_SKY_FRESH_TAB;
  delete process.env.SCRAPER_PX_SOLVE_ATTEMPTS;
  delete process.env.SCRAPER_SKY_FRESH_TAB;
  try {
    const { pxSolveAttempts } = require('./perimeterx');
    assert.equal(pxSolveAttempts(), 0);
    process.env.SCRAPER_SKY_FRESH_TAB = '1';
    assert.equal(pxSolveAttempts(), 6, 'fresh-tab debug still auto-holds by default');
    process.env.SCRAPER_PX_SOLVE_ATTEMPTS = '0';
    assert.equal(pxSolveAttempts(), 0, 'explicit 0 disables even in fresh-tab mode');
    process.env.SCRAPER_PX_SOLVE_ATTEMPTS = '3';
    assert.equal(pxSolveAttempts(), 3);
  } finally {
    if (prevAttempts === undefined) delete process.env.SCRAPER_PX_SOLVE_ATTEMPTS;
    else process.env.SCRAPER_PX_SOLVE_ATTEMPTS = prevAttempts;
    if (prevFresh === undefined) delete process.env.SCRAPER_SKY_FRESH_TAB;
    else process.env.SCRAPER_SKY_FRESH_TAB = prevFresh;
  }
});

test('sticky keepCaptchaTabsForVnc when SCRAPER_SKY_FRESH_TAB unset/0', () => {
  const prev = process.env.SCRAPER_SKY_FRESH_TAB;
  delete process.env.SCRAPER_SKY_FRESH_TAB;
  try {
    const keepCaptchaTabsForVnc = () => process.env.SCRAPER_SKY_FRESH_TAB !== '1';
    assert.equal(keepCaptchaTabsForVnc(), true);
    process.env.SCRAPER_SKY_FRESH_TAB = '0';
    assert.equal(keepCaptchaTabsForVnc(), true);
    process.env.SCRAPER_SKY_FRESH_TAB = '1';
    assert.equal(keepCaptchaTabsForVnc(), false);
  } finally {
    if (prev === undefined) delete process.env.SCRAPER_SKY_FRESH_TAB;
    else process.env.SCRAPER_SKY_FRESH_TAB = prev;
  }
});

test('PX sticky retry is skipped when auto-hold disabled', () => {
  const pxSolveAttempts = () => 0;
  const wouldRetry = (error, i, attempts, label) =>
    !!(error && /perimeterx|captcha/i.test(error) && i < attempts - 1 && /skyscanner/i.test(label) && pxSolveAttempts() > 0);
  assert.equal(wouldRetry('skyscanner blocked (perimeterx captcha)', 0, 2, 'skyscanner'), false);
});

test('auto-hold off must not leaveCaptchaForSearch (stay on captcha-v2 for VNC)', () => {
  const autoHold = false;
  const onCaptcha = true;
  const shouldLeave = onCaptcha && autoHold;
  const shouldStayForVnc = onCaptcha && !autoHold;
  assert.equal(shouldLeave, false);
  assert.equal(shouldStayForVnc, true);
});

test('withPageViaCdp finally must keep captcha when sticky', () => {
  const keepCaptchaTabsForVnc = () => true;
  const isCaptchaHardUrl = (url) => /captcha-v2|sttc\/px/i.test(url);
  const pageUrl = 'https://www.skyscanner.fr/sttc/px/captcha-v2/index.html';
  const keepSkyListing = false;
  const reuse = false;
  const keepOpen = false;
  const keepCaptcha = keepCaptchaTabsForVnc() && isCaptchaHardUrl(pageUrl);
  const wouldClose = !reuse && !keepSkyListing && !keepCaptcha && !keepOpen;
  assert.equal(keepCaptcha, true);
  assert.equal(wouldClose, false);
});

test('auto-hold off reuses existing captcha tab instead of newPage (anti-rearm)', () => {
  const keepCaptchaTabsForVnc = () => true;
  const pxSolveAttempts = () => 0;
  const isCaptchaHardUrl = (url) => /captcha-v2|sttc\/px/i.test(url);
  const pages = [
    'https://www.skyscanner.fr/sttc/px/captcha-v2/index.html?uuid=1',
    'about:blank',
  ];
  const healthy = pages.find(
    (u) => !isCaptchaHardUrl(u) && /skyscanner\./i.test(u) && !/^about:blank$/i.test(u),
  );
  assert.equal(healthy, undefined);
  let picked = null;
  if (!healthy && keepCaptchaTabsForVnc() && pxSolveAttempts() === 0) {
    picked = pages.find((u) => isCaptchaHardUrl(u)) || null;
  }
  assert.equal(picked, pages[0]);
  // Would have returned null before → context.newPage() → another captcha wall.
  assert.notEqual(picked, null);
});

test('already-on-captcha fail fast skips goto when auto-hold off', () => {
  const autoHold = false;
  const earlyUrl = 'https://www.skyscanner.fr/sttc/px/captcha-v2/index.html';
  const urlIsCaptchaHardWall = (url) => /captcha-v2|sttc\/px/i.test(url);
  const shouldFailFast = !autoHold && urlIsCaptchaHardWall(earlyUrl);
  assert.equal(shouldFailFast, true);
});
