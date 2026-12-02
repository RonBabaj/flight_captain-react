'use strict';

const DEFAULT_SKY_WARM =
  'https://www.skyscanner.fr/transport/vols/tlv/ber/261201/261208/?adultsv2=1&cabinclass=economy&rtn=1&preferdirects=false';

const KIWI_WARM = 'https://www.kiwi.com/en/';

function envTruthy(name, defaultOn) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return defaultOn;
  return raw === '1' || /^true$/i.test(raw);
}

function skyWarmUrl() {
  const raw = String(process.env.SCRAPER_SKY_WARM_URL || DEFAULT_SKY_WARM).trim();
  return raw || DEFAULT_SKY_WARM;
}

function warmLoopIncludesSky() {
  return envTruthy('SCRAPER_WARM_LOOP_SKY', false);
}

function warmStartupIncludesSky() {
  return envTruthy('SCRAPER_WARM_SKY_ON_START', false);
}

function buildWarmUrlsForPass({ startupWarmPass, skyscannerBlockedUntil, now = Date.now() }) {
  const urls = [KIWI_WARM];
  const skyUrl = skyWarmUrl();
  const skyCooling = skyscannerBlockedUntil > now;
  const includeSky =
    !skyCooling &&
    ((startupWarmPass && warmStartupIncludesSky()) || (!startupWarmPass && warmLoopIncludesSky()));
  if (includeSky) {
    urls.push(skyUrl);
  }
  return urls;
}

/** Hard PerimeterX wall left open for human VNC Press&Hold. */
function isSkyCaptchaHoldUrl(href) {
  return /captcha-v2|sttc\/px/i.test(String(href || ''));
}

/**
 * Warm-tab prune policy for the shared Flight Chrome window (tabs only).
 * Must NEVER close captcha-v2 — that was stealing/ruining Ron's Hold when Kiwi warm ran.
 */
function shouldPruneWarmPage(href, { index = -1 } = {}) {
  const u = String(href || '');
  if (index === 0 && (/^about:blank/i.test(u) || u === '')) return false;
  if (isSkyCaptchaHoldUrl(u)) return false;
  return /safeframe|doubleclick|rubicon|onetag|px-cloud|googlesyndication|recaptcha|criteo|pubmatic|inmobi|kiwi\.com\/en\/\?origin=/i.test(
    u,
  );
}

module.exports = {
  KIWI_WARM,
  buildWarmUrlsForPass,
  warmLoopIncludesSky,
  warmStartupIncludesSky,
  skyWarmUrl,
  isSkyCaptchaHoldUrl,
  shouldPruneWarmPage,
};