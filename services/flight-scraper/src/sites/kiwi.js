'use strict';

const { withPage, runWithRetries } = require('./shared');
const { attachJsonCapture } = require('./jsonCapture');
const { scrapeKiwiTequila } = require('./tequila');
const { offerTemplate, segmentsFromRoundTripClocks } = require('../normalize');
const { parseRoundTripHm } = require('../localTime');
const { pageLooksBlocked } = require('../browser/botWall');
const { waitUntil } = require('../browser/fastLoad');
const { extractKiwiUmbrella, kiwiUmbrellaSettled } = require('./kiwiParse');
const {
  kiwiSearchUrl,
  kiwiPathLooksCorrect,
  kiwiHrefIsSearchForm,
} = require('./kiwiUrl');

/**
 * Reset the Kiwi document without touching storage.
 *
 * Prior localStorage/sessionStorage/IDB clears (even "route-only" scrubs) poisoned
 * Fingerprint.com visitor trust → perpetual Loading shell with zero
 * skypicker/umbrella XHR (TLV–VIE 2026-12-14). about:blank alone clears in-memory
 * React route state for the next results goto; cookies + Fingerprint keys stay.
 *
 * Critical: about:blank must fully settle before the results goto. A timed-out
 * blank with waitUntil=domcontentloaded leaves the navigation in-flight; the
 * next page.goto(results) then gets "interrupted by another navigation to
 * about:blank" and lands empty.
 */
async function resetKiwiDocument(page, config) {
  const blankTimeout = Math.min(12_000, Number(config.navigationTimeoutMs) || 30_000);
  const isBlank = () => {
    try {
      return /^about:blank$/i.test(String(page.url() || ''));
    } catch {
      return false;
    }
  };
  for (let attempt = 0; attempt < 2 && !isBlank(); attempt++) {
    try {
      // commit (not domcontentloaded): blank has no DOM; long dcl waits race the
      // following results goto under shared CDP load (Sky home + Hold watch).
      await page.goto('about:blank', { waitUntil: 'commit', timeout: blankTimeout });
    } catch {
      try {
        await page.evaluate(() => {
          try {
            window.stop();
          } catch {
            /* ignore */
          }
        });
      } catch {
        /* ignore */
      }
    }
    if (isBlank()) break;
    try {
      await page.waitForTimeout(150);
    } catch {
      /* ignore */
    }
  }
}

async function ensureKiwiResultsUrl(page, url, req, config, opts = {}) {
  const candidates = [url];
  // Historical Kiwi country slugs that now 302/SPA-redirect to homepage — only
  // try the alternate after the primary lands on the wrong path.
  if (/czech-republic/i.test(url)) {
    candidates.push(url.replace(/czech-republic/gi, 'czechia'));
  } else if (/czechia/i.test(url)) {
    candidates.push(url.replace(/czechia/gi, 'czech-republic'));
  }

  await resetKiwiDocument(page, config);
  // Soft Challenge (_fs-ch) often never reaches domcontentloaded — use commit.
  const navTimeout = Math.max(Number(config.navigationTimeoutMs) || 45_000, 60_000);
  const { dismissCookieBanners } = require('./cookies');
  const gotoCommit = async (href, settleMs = 1500) => {
    await page.goto(href, { waitUntil: 'commit', timeout: navTimeout });
    await dismissCookieBanners(page).catch(() => {});
    if (typeof opts.ready === 'function' && (await opts.ready())) return;
    await page.waitForTimeout(settleMs);
  };
  // Soft-warm homepage first so Fingerprint Soft Challenge can settle and fire
  // search XHR on the subsequent results URL (blank→results alone stayed Loading).
  try {
    await gotoCommit('https://www.kiwi.com/en/', 2500);
  } catch {
    /* continue to results */
  }
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (i > 0) {
      await resetKiwiDocument(page, config);
    }
    try {
      await gotoCommit(candidate, Math.min(4000, Number(config.settleMs) || 2000));
    } catch {
      /* try next / hard path */
    }
    if (kiwiPathLooksCorrect(page.url(), req) || /\/search\/results\//i.test(page.url())) {
      return page.url();
    }
  }
  // Hard reload after a blank reset — prior destination (e.g. MAD) was surviving
  // SPA state and rewriting TLV→CJU into destination=madrid-spain.
  try {
    await resetKiwiDocument(page, config);
    await gotoCommit(url, Math.min(2000, config.settleMs || 2000));
  } catch {
    /* ignore */
  }
  return page.url();
}

async function scrapeKiwi(req, config) {
  if (config.dryRun) {
    return { offers: [], error: 'dry run' };
  }
  if (config.tequilaKey) {
    return scrapeKiwiTequila(req, config);
  }
  const url = kiwiSearchUrl(req);
  let lastHref = '';

  try {
    return await runWithRetries(config.headless, 'kiwi', async () => {
      const offers = await withPage(config.headless, async (page) => {
      // Do NOT warmHomepage on shared CDP — it sticks origin/destination in SPA state
      // and redirects dated /search/results/ URLs to the wrong city (e.g. Athens / Madrid).
      // ensureKiwiResultsUrl owns the blank reset — do not blank twice here (in-flight
      // blank was racing the results goto → empty parse while Sky was correctly quiet).

      const captured = attachJsonCapture(page, /skypicker|kiwi\.com|graphql|search|itinerar|booking-api/i);
      const fromCaptured = () => {
        const umbrella = extractKiwiUmbrella(captured, req);
        return umbrella.length ? umbrella : extractFromCaptured(captured, req);
      };
      // Each umbrella response is the same top-10 re-ranked while providers finish (~13s);
      // give the final version a short grace period, not the whole pending phase.
      let umbrellaSince = 0;
      const jsonReady = () => {
        if (extractKiwiUmbrella(captured, req).length) {
          if (!umbrellaSince) umbrellaSince = Date.now();
          return kiwiUmbrellaSettled(captured) || Date.now() - umbrellaSince >= 3000;
        }
        return extractFromCaptured(captured, req).length > 0;
      };

      lastHref = await ensureKiwiResultsUrl(page, url, req, config, { ready: jsonReady });
      // SPA sometimes commits /search/results/ then bounces to /?origin=&destination=
      // with zero cards (TLV-VIE under CDP load). One hard reset recovers.
      if (kiwiHrefIsSearchForm(lastHref) || !kiwiPathLooksCorrect(lastHref, req)) {
        console.log(
          `[flight-scraper] kiwi results bounce → form/wrong path href=${String(lastHref).slice(0, 120)} — re-ensure`,
        );
        lastHref = await ensureKiwiResultsUrl(page, url, req, config, { ready: jsonReady });
      }
      if (await pageLooksBlocked(page)) {
        return [];
      }
      if (!kiwiPathLooksCorrect(lastHref, req)) {
        // Wrong city / homepage — don't parse unrelated cards.
        return [];
      }

      let fromNetwork = jsonReady() ? fromCaptured() : [];
      if (fromNetwork.length > 0) {
        return fromNetwork.slice(0, config.maxOffersPerSite);
      }

      // Fingerprint Soft Challenge (_fs-ch / "verifying your browser") blocks
      // umbrella XHR for 30–60s+; live probe only saw SearchReturnItinerariesQuery
      // after challenge post-back. Wait it out before declaring empty.
      const softCh = await kiwiSoftChallengePresent(page);
      const xhrWaitMs = softCh || (await kiwiSearchShellStalled(page)) ? 90_000 : 25_000;
      if (softCh) {
        console.log(
          `[flight-scraper] kiwi Soft Challenge present — waiting up to ${xhrWaitMs}ms for umbrella XHR`,
        );
      }
      await waitUntil(page, jsonReady, { timeoutMs: xhrWaitMs, intervalMs: 400 });
      fromNetwork = fromCaptured();
      if (fromNetwork.length > 0) {
        return fromNetwork.slice(0, config.maxOffersPerSite);
      }

      // Still stalled after Soft Challenge window — one soft reload (no storage wipe).
      if (await kiwiSearchShellStalled(page) || (await kiwiSoftChallengePresent(page))) {
        console.log(
          `[flight-scraper] kiwi still stalled after Soft Challenge wait href=${String(lastHref).slice(0, 120)} — soft reload`,
        );
        try {
          await page.reload({ waitUntil: 'domcontentloaded', timeout: config.navigationTimeoutMs });
          const { dismissCookieBanners } = require('./cookies');
          await dismissCookieBanners(page).catch(() => {});
        } catch {
          /* ignore */
        }
        await waitUntil(page, jsonReady, { timeoutMs: 90_000, intervalMs: 400 });
        fromNetwork = fromCaptured();
        if (fromNetwork.length > 0) {
          return fromNetwork.slice(0, config.maxOffersPerSite);
        }
      }

      // Mid-scrape bounce: results URL → homepage form while XHR still empty.
      try {
        lastHref = page.url();
      } catch {
        /* ignore */
      }
      if (kiwiHrefIsSearchForm(lastHref) || !kiwiPathLooksCorrect(lastHref, req)) {
        console.log(
          `[flight-scraper] kiwi mid-scrape SPA bounce href=${String(lastHref).slice(0, 120)} — re-ensure`,
        );
        lastHref = await ensureKiwiResultsUrl(page, url, req, config, { ready: jsonReady });
        fromNetwork = fromCaptured();
        if (fromNetwork.length > 0) {
          return fromNetwork.slice(0, config.maxOffersPerSite);
        }
        await waitUntil(page, jsonReady, { timeoutMs: 8000, intervalMs: 200 });
        fromNetwork = fromCaptured();
        if (fromNetwork.length > 0) {
          return fromNetwork.slice(0, config.maxOffersPerSite);
        }
      }

      const nextData = await extractNextData(page, req);
      if (nextData.length > 0) {
        return nextData.slice(0, config.maxOffersPerSite);
      }

      // Wait for result cards after cookie + challenge settle.
      try {
        await page.waitForSelector('[data-test="ResultCard"], [data-test="ResultCardWrapper"]', {
          timeout: 10000,
        });
      } catch {
        /* DOM fallback may still find prices */
      }

      const fromDom = await page.evaluate(() => {
        const cards = document.querySelectorAll(
          '[data-test="ResultCard"], [data-test="ResultCardWrapper"], [data-test="ResultList-result"]',
        );
        const out = [];
        cards.forEach((card) => {
          const priceText =
            card.querySelector('[data-test="ResultCardPrice"]')?.textContent ||
            card.querySelector('[data-test*="Price"]')?.textContent ||
            card.textContent ||
            '';
          const m = String(priceText).match(/(\d[\d\s.,]*)\s*€|\$\s*(\d[\d\s.,]*)|(\d[\d\s.,]*)/);
          const raw = (m && (m[1] || m[2] || m[3])) || '';
          const num = parseFloat(String(raw).replace(/\s/g, '').replace(',', '.').replace(/[^\d.]/g, ''));
          if (!num || Number.isNaN(num) || num < 15) return;
          const link = card.querySelector('a[href*="/booking"], a[href*="kiwi.com"]')?.href || window.location.href;
          const stamps = [...card.querySelectorAll('[data-test="TripTimestamp"]')]
            .map((el) => (el.textContent || '').trim())
            .filter((t) => /^\d{1,2}:\d{2}$/.test(t));
          // Prefer the first sector (outbound) — RT cards list return stations too.
          const sector =
            card.querySelector('[data-test="ResultCardSectorWrapper"]') || card;
          const stops = [...sector.querySelectorAll('[data-test="ResultCardStopPlace"], [data-test="stationName"]')]
            .map((el) => (el.textContent || '').trim().toUpperCase())
            .filter((t) => /^[A-Z]{3}$/.test(t));
          const logo =
            card.querySelector('[data-test="ResultCardCarrierLogo"] img') ||
            card.querySelector('img[alt*="airline" i], img[class*="Carrier"]');
          const airline =
            (logo?.getAttribute('alt') || '').replace(/\s*logo.*/i, '').trim() ||
            (logo?.getAttribute('src') || '').match(/\/([A-Z0-9]{2})\./i)?.[1] ||
            '';
          const stopBadge =
            card.querySelector('[data-test^="StopCountBadge"]')?.textContent?.trim() || '';
          out.push({
            price: num,
            bookingUrl: link,
            stamps,
            fromCode: stops[0] || '',
            toCode: stops.length > 1 ? stops[stops.length - 1] : '',
            airline,
            stopBadge,
            text: (card.innerText || '').slice(0, 240),
          });
        });
        return out;
      });

      return fromDom
        .map((row) => {
          let clocks = null;
          if (row.stamps?.length >= 2) {
            clocks = {
              outbound: { depHm: row.stamps[0], arrHm: row.stamps[1] },
            };
            if (row.stamps.length >= 4) {
              clocks.inbound = { depHm: row.stamps[2], arrHm: row.stamps[3] };
            }
          } else {
            clocks = parseRoundTripHm(row.text);
          }
          if (!clocks) return null;
          let fromCode = row.fromCode || req.origin;
          let toCode = row.toCode || req.destination;
          // RT cards can still collapse to origin/origin — force search OD.
          if (!toCode || toCode === fromCode) {
            fromCode = req.origin;
            toCode = req.destination;
          }
          const segments = segmentsFromRoundTripClocks(req, clocks, {
            origin: fromCode,
            destination: toCode,
            airline: row.airline || undefined,
          });
          if (!segments.length) return null;
          // DOM cards often collapse connections into one TLV→BCN hop with
          // origin-dep / final-arr clocks (~9h "direct"). Honor StopCountBadge.
          const stopHint = parseKiwiStopBadge(row.stopBadge);
          const textLower = String(row.text || '').toLowerCase();
          const virtual =
            /self[-\s]?transfer|separate tickets|virtual interlining|protect.*connection/i.test(textLower);
          return offerTemplate({
            origin: req.origin,
            destination: req.destination,
            price: row.price,
            currency: req.currency || 'USD',
            bookingUrl: row.bookingUrl,
            segments,
            selfTransfer: virtual,
            stopsHint: stopHint > 0 ? stopHint : undefined,
          });
        })
        .filter(Boolean);
    }, {
      proxyUrl: config.proxyUrl,
      engines: ['chromium', 'firefox'],
      site: 'kiwi',
      // Prefer a fresh tab (or matching results) — stale Kiwi SPA tabs for another
      // OD were surviving partial blank resets and yielding empty parses.
      targetUrl: url,
    });

      if (offers.length) return { offers, error: undefined };
      const wrongRoute = lastHref && !kiwiPathLooksCorrect(lastHref, req);
      const hrefNote = String(lastHref || '').slice(0, 140);
      const stalledHint = /search\/results/i.test(hrefNote) && !wrongRoute;
      return {
        offers: [],
        error: wrongRoute
          ? `kiwi SPA redirected away from results (${hrefNote})`
          : pageLooksBlockedHint(lastHref)
            ? 'Kiwi bot check — set SCRAPER_PROXY_URL (residential) or retry'
            : stalledHint
              ? `kiwi search XHR never fired / soft challenge (Loading shell) href=${hrefNote || '<none>'}`
              : `no kiwi offers parsed (layout or empty route) href=${hrefNote || '<none>'}`,
      };
    }).then(({ offers, error }) => ({
      offers: offers || [],
      error: offers?.length ? undefined : error,
    }));
  } catch (err) {
    return { offers: [], error: String(err.message || err) };
  }
}

function pageLooksBlockedHint(href) {
  return /captcha|perimeterx|bot/i.test(String(href || ''));
}

/** Results URL + Loading copy, no ResultCards — search APIs never started. */
async function kiwiSearchShellStalled(page) {
  try {
    return await page.evaluate(() => {
      const href = String(location.href || '');
      if (!/\/search\/results\//i.test(href)) return false;
      const cards = document.querySelectorAll(
        '[data-test="ResultCard"], [data-test="ResultCardWrapper"]',
      ).length;
      if (cards > 0) return false;
      const text = (document.body && document.body.innerText) || '';
      return /\bLoading\b/i.test(text) || /price alerts/i.test(text);
    });
  } catch {
    return false;
  }
}

/** Fingerprint Soft Challenge interstitial (_fs-ch) / "verifying your browser". */
async function kiwiSoftChallengePresent(page) {
  try {
    return await page.evaluate(() => {
      const text = ((document.body && document.body.innerText) || '').slice(0, 2000);
      if (/verifying your browser|checking your browser|just a moment/i.test(text)) return true;
      const scripts = [...document.scripts].some((s) => /_fs-ch/i.test(s.src || ''));
      const frames = [...document.querySelectorAll('iframe')].some((f) =>
        /_fs-ch/i.test(f.src || ''),
      );
      return scripts || frames;
    });
  } catch {
    return false;
  }
}

async function extractNextData(page, req) {
  try {
    const raw = await page.evaluate(() => {
      const el = document.getElementById('__NEXT_DATA__');
      return el ? el.textContent : '';
    });
    if (!raw) return [];
    const data = JSON.parse(raw);
    return extractFromCaptured([data], req);
  } catch {
    return [];
  }
}

function extractFromCaptured(blobs, req) {
  const flat = [];
  for (const b of blobs) {
    flat.push(...flattenOffers(b));
  }
  const out = [];
  const seen = new Set();
  for (const item of flat) {
    const price = pickNumber(item, [
      'price',
      'priceUsd',
      'priceEur',
      'amount',
      'totalPrice',
      'total',
      'conversion',
    ]);
    if (!price || price < 15) continue;
    let segs = pickSegments(item);
    if (!segs.length && item.route) {
      segs = routeToSegments(item.route, req);
    }
    // Skip price-only rows: identical placeholder segments collapse to 1 offer in API dedupe.
    if (!segs.length) continue;
    const key = [
      price,
      ...segs.map((s) => `${s.fromCode}-${s.toCode}-${s.departureTime || ''}-${s.flightNumber || ''}`),
    ].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(
      offerTemplate({
        origin: req.origin,
        destination: req.destination,
        price,
        currency:
          pickString(item, ['currency', 'currencyCode']) ||
          (typeof item.conversion === 'object' && item.conversion?.currency) ||
          req.currency ||
          'USD',
        bookingUrl: pickString(item, ['bookingUrl', 'deepLink', 'url', 'shareUrl', 'booking_link']),
        selfTransfer: !!item.selfTransfer || !!item.virtualInterlining || !!item.isVirtualInterlining,
        segments: segs,
      }),
    );
  }
  return out;
}

function routeToSegments(route, req) {
  if (!Array.isArray(route)) return [];
  return route.map((s, i) => ({
    leg: i === 0 ? 'outbound' : 'inbound',
    fromCode: s.flyFrom || s.from || s.cityFrom || s.origin?.code,
    toCode: s.flyTo || s.to || s.cityTo || s.destination?.code,
    departureTime: s.dTime || s.local_departure || s.departure?.utc,
    arrivalTime: s.aTime || s.local_arrival || s.arrival?.utc,
    airlineCode: s.airline || s.carrier?.code,
    flightNumber: s.flight_no || s.flightNumber,
  })).filter((s) => s.fromCode && s.toCode);
}

function flattenOffers(node, depth = 0) {
  if (!node || depth > 12) return [];
  if (Array.isArray(node)) {
    return node.flatMap((x) => flattenOffers(x, depth + 1));
  }
  if (typeof node !== 'object') return [];

  const hasPrice =
    pickNumber(node, ['price', 'priceUsd', 'amount', 'totalPrice', 'total']) > 0 ||
    (node.conversion && typeof node.conversion === 'object' && node.conversion.amount);
  if (hasPrice && (node.segments || node.route || node.outbound || node.itinerary)) {
    return [node];
  }
  if (hasPrice && node.flyFrom && node.flyTo) {
    return [node];
  }

  const keys = [
    'data',
    'itineraries',
    'results',
    'items',
    'flights',
    'offers',
    'connections',
    'itinerariesList',
    'search',
    'props',
    'pageProps',
    'initialState',
    'bundles',
  ];
  let out = [];
  for (const k of keys) {
    if (node[k] != null) out = out.concat(flattenOffers(node[k], depth + 1));
  }
  return out;
}

function pickSegments(item) {
  if (Array.isArray(item.segments)) {
    return item.segments.map((s) => ({
      leg: s.leg || s.direction || 'outbound',
      fromCode: s.fromCode || s.from || s.flyFrom || s.cityFrom,
      toCode: s.toCode || s.to || s.flyTo || s.cityTo,
      departureTime: s.departureTime || s.departureTimeUtc || s.dTime,
      arrivalTime: s.arrivalTime || s.arrivalTimeUtc || s.aTime,
      airlineCode: s.airlineCode || s.airline || s.carrier?.code,
      flightNumber: s.flightNumber || s.flight_no,
    }));
  }
  if (Array.isArray(item.outbound) || Array.isArray(item.inbound)) {
    const segs = [];
    for (const s of item.outbound || []) {
      segs.push({ ...mapRouteSeg(s), leg: 'outbound' });
    }
    for (const s of item.inbound || []) {
      segs.push({ ...mapRouteSeg(s), leg: 'inbound' });
    }
    return segs;
  }
  return [];
}

function mapRouteSeg(s) {
  return {
    fromCode: s.flyFrom || s.from || s.cityFrom,
    toCode: s.flyTo || s.to || s.cityTo,
    departureTime: s.dTime || s.local_departure,
    arrivalTime: s.aTime || s.local_arrival,
    airlineCode: s.airline || s.carrier,
    flightNumber: s.flight_no || s.flightNumber,
  };
}

/** Parse Kiwi ResultCard StopCountBadge text → stop count (0 = direct). */
function parseKiwiStopBadge(badge) {
  const s = String(badge || '').toLowerCase().trim();
  if (!s) return 0;
  if (/direct|non[\s-]?stop|0\s*stops?/.test(s)) return 0;
  const m = s.match(/(\d+)\s*stops?/);
  if (m) return Math.max(0, parseInt(m[1], 10) || 0);
  if (/stop/.test(s)) return 1;
  return 0;
}

function pickString(obj, keys) {
  for (const k of keys) {
    if (obj[k] && typeof obj[k] === 'string') return obj[k];
  }
  return '';
}

function pickNumber(obj, keys) {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'number' && v > 0) return v;
    if (typeof v === 'string') {
      const n = parseFloat(v.replace(/[^\d.]/g, ''));
      if (n > 0) return n;
    }
  }
  if (obj.conversion && typeof obj.conversion === 'object') {
    const a = obj.conversion.amount || obj.conversion.EUR || obj.conversion.USD;
    if (typeof a === 'number' && a > 0) return a;
  }
  return 0;
}

module.exports = {
  scrapeKiwi,
  kiwiSearchUrl,
  ensureKiwiResultsUrl,
  parseKiwiStopBadge,
  kiwiPathLooksCorrect,
  kiwiHrefIsSearchForm,
};
