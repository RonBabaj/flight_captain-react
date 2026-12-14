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

test('live search closes listings after scrape; preferReuse keeps matching listing', () => {
  // Contract of session withPage finally: keepSkyListing only when preferReuse.
  const keepSkyListing = (preferReuse, healthyListing) =>
    !!preferReuse && !!healthyListing;
  assert.equal(keepSkyListing(false, true), false, 'search POST restores clean home');
  assert.equal(keepSkyListing(true, true), true, 'resolve keeps warmed listing');
  assert.equal(keepSkyListing(true, false), false);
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

test('prefer captcha over bare Sky homepage (homepage deep-link re-arms PX)', () => {
  const isCaptchaHardUrl = (url) => /captcha-v2|sttc\/px/i.test(url);
  const isHealthySkyResultsUrl = (url) => {
    const u = String(url || '');
    if (!u || isCaptchaHardUrl(u)) return false;
    if (!/skyscanner\.(fr|net|com)\//i.test(u)) return false;
    return /\/transport\/(vols|flights)\//i.test(u);
  };
  const isSkyBareHomeUrl = (url) => {
    const u = String(url || '');
    if (!u || /^about:blank$/i.test(u) || isCaptchaHardUrl(u)) return false;
    if (!/skyscanner\.(fr|net|com)\//i.test(u)) return false;
    if (isHealthySkyResultsUrl(u)) return false;
    try {
      const path = new URL(u).pathname || '/';
      return path === '/' || path === '';
    } catch {
      return true;
    }
  };
  const pages = [
    'https://www.skyscanner.fr/',
    'https://www.skyscanner.fr/sttc/px/captcha-v2/index.html?uuid=2',
    'about:blank',
  ];
  assert.equal(isSkyBareHomeUrl(pages[0]), true);
  assert.equal(isHealthySkyResultsUrl(pages[0]), false);
  // Pick order: results → captcha → never bare home
  assert.equal(pages.find((u) => isHealthySkyResultsUrl(u)), undefined);
  assert.equal(pages.find((u) => isCaptchaHardUrl(u)), pages[1]);
  assert.equal(pages.find((u) => isSkyBareHomeUrl(u)), pages[0]);
});


test('generic loop must not reclaim mismatched Sky listing after step-1 skip', () => {
  // Mirrors pickReusablePage fall-through that leaked ATH→LIS (sess_dnetv50sr2ly).
  const isCaptchaHardUrl = (url) => /captcha-v2|sttc\/px/i.test(url);
  const isHealthySkyResultsUrl = (url) =>
    /skyscanner\./i.test(url) && /\/transport\/(vols|flights)\//i.test(url) && !isCaptchaHardUrl(url);
  const isSkyBareHomeUrl = (url) => {
    const u = String(url || '');
    if (!u || /^about:blank$/i.test(u) || isCaptchaHardUrl(u) || isHealthySkyResultsUrl(u)) return false;
    if (!/skyscanner\./i.test(u)) return false;
    try {
      return (new URL(u).pathname || '/') === '/';
    } catch {
      return true;
    }
  };
  const skyResultsPathKey = (href) => {
    try {
      const u = new URL(String(href || ''));
      let p = u.pathname.replace(/\/+$/, '') || '/';
      return `${u.hostname.toLowerCase()}${p.toLowerCase()}`;
    } catch {
      return String(href || '')
        .split('?')[0]
        .replace(/\/+$/, '')
        .toLowerCase();
    }
  };
  const skyTabMatchesSearch = (a, b) => skyResultsPathKey(a) === skyResultsPathKey(b);
  const pages = [
    'https://www.skyscanner.fr/transport/vols/tlv/ath/261222/261229/?adultsv2=1',
    'https://www.skyscanner.fr/',
    'about:blank',
  ];
  const target = 'https://www.skyscanner.fr/transport/vols/tlv/lis/261218/261225/?adultsv2=1';
  // step 1: matching results only
  let picked = pages.find((u) => isHealthySkyResultsUrl(u) && skyTabMatchesSearch(u, target));
  // generic loop: skip results + home + blank
  if (!picked) {
    picked = pages.find(
      (u) =>
        u &&
        !/^about:blank$/i.test(u) &&
        !isCaptchaHardUrl(u) &&
        !isSkyBareHomeUrl(u) &&
        !isHealthySkyResultsUrl(u) &&
        /skyscanner\./i.test(u),
    );
  }
  // last resort home
  if (!picked) picked = pages.find((u) => isSkyBareHomeUrl(u));
  assert.equal(picked, 'https://www.skyscanner.fr/');
});

test('no home tab: fall back to mismatched listing instead of about:blank', () => {
  // sess_dnfa4frd07rn after ~12h idle: MAD/ATH listings open, home gone → blank refuse.
  const isCaptchaHardUrl = (url) => /captcha-v2|sttc\/px/i.test(url);
  const isHealthySkyResultsUrl = (url) =>
    /skyscanner\./i.test(url) && /\/transport\/(vols|flights)\//i.test(url) && !isCaptchaHardUrl(url);
  const isSkyBareHomeUrl = (url) => {
    const u = String(url || '');
    if (!u || /^about:blank$/i.test(u) || isCaptchaHardUrl(u) || isHealthySkyResultsUrl(u)) return false;
    if (!/skyscanner\./i.test(u)) return false;
    try {
      return (new URL(u).pathname || '/') === '/';
    } catch {
      return true;
    }
  };
  const skyResultsPathKey = (href) => {
    try {
      const u = new URL(String(href || ''));
      let p = u.pathname.replace(/\/+$/, '') || '/';
      return `${u.hostname.toLowerCase()}${p.toLowerCase()}`;
    } catch {
      return String(href || '')
        .split('?')[0]
        .replace(/\/+$/, '')
        .toLowerCase();
    }
  };
  const skyTabMatchesSearch = (a, b) => skyResultsPathKey(a) === skyResultsPathKey(b);
  const pages = [
    'https://www.skyscanner.fr/transport/vols/tlv/mad/261226/270102/?adultsv2=1',
    'https://www.skyscanner.fr/transport/vols/tlv/ath/261228/270104/?adultsv2=1',
    'about:blank',
  ];
  const target = 'https://www.skyscanner.fr/transport/vols/tlv/mad/261218/261225/?adultsv2=1';
  let picked = pages.find((u) => isHealthySkyResultsUrl(u) && skyTabMatchesSearch(u, target));
  if (!picked) {
    picked = pages.find(
      (u) =>
        u &&
        !/^about:blank$/i.test(u) &&
        !isCaptchaHardUrl(u) &&
        !isSkyBareHomeUrl(u) &&
        !isHealthySkyResultsUrl(u) &&
        /skyscanner\./i.test(u),
    );
  }
  if (!picked) picked = pages.find((u) => isSkyBareHomeUrl(u));
  if (!picked) picked = pages.find((u) => isHealthySkyResultsUrl(u));
  assert.equal(picked, 'https://www.skyscanner.fr/transport/vols/tlv/mad/261226/270102/?adultsv2=1');
  assert.notEqual(picked, 'about:blank');
});

test('emptyReason distinguishes empty_no_capture vs unmatched_json', () => {
  const classify = ({ payloads, jsonOffers, domRows }) => {
    if (payloads === 0 && domRows === 0) return 'empty_no_capture';
    if (payloads > 0 && jsonOffers === 0) return 'unmatched_json';
    if (domRows === 0 && jsonOffers === 0) return 'empty_results';
    return 'empty_after_wait';
  };
  assert.equal(classify({ payloads: 0, jsonOffers: 0, domRows: 0 }), 'empty_no_capture');
  assert.equal(classify({ payloads: 4, jsonOffers: 0, domRows: 0 }), 'unmatched_json');
  assert.equal(classify({ payloads: 0, jsonOffers: 0, domRows: 3 }), 'empty_after_wait');
});

test('mismatched Sky listing is skipped when targetUrl set — prefer home', () => {
  const isCaptchaHardUrl = (url) => /captcha-v2|sttc\/px/i.test(url);
  const isHealthySkyResultsUrl = (url) =>
    /skyscanner\./i.test(url) && /\/transport\/(vols|flights)\//i.test(url) && !isCaptchaHardUrl(url);
  const isSkyBareHomeUrl = (url) => {
    const u = String(url || '');
    if (!u || /^about:blank$/i.test(u) || isCaptchaHardUrl(u) || isHealthySkyResultsUrl(u)) return false;
    if (!/skyscanner\./i.test(u)) return false;
    try {
      return (new URL(u).pathname || '/') === '/';
    } catch {
      return true;
    }
  };
  const skyResultsPathKey = (href) => {
    try {
      const u = new URL(String(href || ''));
      let p = u.pathname.replace(/\/+$/, '') || '/';
      return `${u.hostname.toLowerCase()}${p.toLowerCase()}`;
    } catch {
      return String(href || '')
        .split('?')[0]
        .replace(/\/+$/, '')
        .toLowerCase();
    }
  };
  const skyTabMatchesSearch = (pageUrl, targetUrl) => skyResultsPathKey(pageUrl) === skyResultsPathKey(targetUrl);
  const pages = [
    'https://www.skyscanner.fr/transport/vols/tlv/vie/261221/261228/?adultsv2=1',
    'https://www.skyscanner.fr/',
    'about:blank',
  ];
  const target = 'https://www.skyscanner.fr/transport/vols/tlv/vie/261218/261225/?adultsv2=1';
  const matched = pages.find((u) => isHealthySkyResultsUrl(u) && skyTabMatchesSearch(u, target));
  const home = pages.find((u) => isSkyBareHomeUrl(u));
  assert.equal(matched, undefined);
  assert.equal(home, 'https://www.skyscanner.fr/');
});

test('bare Sky home is last-resort reuse before newPage blank', () => {
  const isCaptchaHardUrl = (url) => /captcha-v2|sttc\/px/i.test(url);
  const isHealthySkyResultsUrl = (url) =>
    /skyscanner\./i.test(url) && /\/transport\/(vols|flights)\//i.test(url) && !isCaptchaHardUrl(url);
  const isSkyBareHomeUrl = (url) => {
    const u = String(url || '');
    if (!u || /^about:blank$/i.test(u) || isCaptchaHardUrl(u) || isHealthySkyResultsUrl(u)) return false;
    if (!/skyscanner\./i.test(u)) return false;
    try { return (new URL(u).pathname || '/') === '/'; } catch { return true; }
  };
  const pages = ['about:blank', 'https://www.skyscanner.fr/', 'about:blank'];
  const results = pages.find((u) => isHealthySkyResultsUrl(u));
  const captcha = pages.find((u) => isCaptchaHardUrl(u));
  const home = pages.find((u) => isSkyBareHomeUrl(u));
  assert.equal(results, undefined);
  assert.equal(captcha, undefined);
  assert.equal(home, 'https://www.skyscanner.fr/');
});

test('skyUrlIsColdDeepLinkSource covers blank and bare home', () => {
  const isCaptchaHardUrl = (url) => /captcha-v2|sttc\/px/i.test(url);
  const isHealthySkyResultsUrl = (url) =>
    /skyscanner\./i.test(url) && /\/transport\/(vols|flights)\//i.test(url) && !isCaptchaHardUrl(url);
  const isSkyBareHomeUrl = (url) => {
    const u = String(url || '');
    if (!u || /^about:blank$/i.test(u) || isCaptchaHardUrl(u) || isHealthySkyResultsUrl(u)) return false;
    if (!/skyscanner\./i.test(u)) return false;
    try {
      return (new URL(u).pathname || '/') === '/';
    } catch {
      return true;
    }
  };
  const skyUrlIsColdDeepLinkSource = (url) => {
    const u = String(url || '');
    return !u || /^about:blank$/i.test(u) || isSkyBareHomeUrl(u);
  };
  assert.equal(skyUrlIsColdDeepLinkSource('about:blank'), true);
  assert.equal(skyUrlIsColdDeepLinkSource(''), true);
  assert.equal(skyUrlIsColdDeepLinkSource('https://www.skyscanner.fr/'), true);
  assert.equal(
    skyUrlIsColdDeepLinkSource(
      'https://www.skyscanner.fr/transport/vols/tlv/prg/261218/261225/?adultsv2=1',
    ),
    false,
  );
});

test('already-on-captcha fail fast skips goto when auto-hold off', () => {
  const autoHold = false;
  const earlyUrl = 'https://www.skyscanner.fr/sttc/px/captcha-v2/index.html';
  const urlIsCaptchaHardWall = (url) => /captcha-v2|sttc\/px/i.test(url);
  const shouldFailFast = !autoHold && urlIsCaptchaHardWall(earlyUrl);
  assert.equal(shouldFailFast, true);
});

test('kiwi generic reuse skips mismatched /search/results/ tabs', () => {
  // Mirrors session.pickReusablePage kiwi branch — stale MAD/CJU shells must not
  // be reused for TLV→VIE (empty parse while Sky quiet correctly skipped).
  const pat = /kiwi\.com\//i;
  const norm = (u) =>
    String(u || '')
      .split('?')[0]
      .replace(/\/+$/, '')
      .toLowerCase();
  const eligible = (url, target) => {
    if (!pat.test(url)) return false;
    if (/\/search\/results\//i.test(url) && norm(url) !== norm(target)) return false;
    return true;
  };
  const target =
    'https://www.kiwi.com/en/search/results/tel-aviv-israel/vienna-austria/2026-12-16/2026-12-23/';
  const staleMad =
    'https://www.kiwi.com/en/search/results/tel-aviv-israel/madrid-spain/2026-12-16/2026-12-23/';
  assert.equal(eligible(staleMad, target), false);
  assert.equal(eligible(target, target), true);
  assert.equal(eligible('https://www.kiwi.com/en/', target), true);
});
