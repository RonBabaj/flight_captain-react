'use strict';

const { withPage, runWithRetries, gotoAndSettle, skyscannerDate } = require('./shared');
const { closePageIfPoisoned } = require('../browser/session');
const { attachJsonCapture } = require('./jsonCapture');
const { offerTemplate, segment, segmentsFromRoundTripClocks } = require('../normalize');
const {
  airlinesFromCardText,
  pickSessionBookingUrl,
  extractUnifiedOffers,
} = require('./skyscannerParse');
const { parseRoundTripHm } = require('../localTime');
const { pageLooksBlocked, getBlockState, urlIsCaptchaHardWall } = require('../browser/botWall');
const {
  recoverSkyCaptcha,
  trySolvePerimeterX,
  pxSolveAttempts,
  x11HoldEnabled,
  readWallClearedGen,
  waitForX11HoldClear,
} = require('../browser/perimeterx');
const { noteSkyscannerBlocked, noteSkyscannerWallPresent } = require('../warm');
const { skyTabMatchesSearch } = require('../browser/skyPace');
const {
  acquireSkyNav,
  recordSkyNavigation,
  noteWallQuiet,
} = require('../browser/skyGovernor');
const {
  beginSkySearchTrace,
  endSkySearchTrace,
  skyRoutineStep,
} = require('../browser/skySearchRoutine');

/** Locale path segment after /transport/ for each Skyscanner TLD. */
const FLIGHTS_PATH_BY_HOST = {
  'www.skyscanner.com': 'flights',
  'www.skyscanner.net': 'flights',
  'www.skyscanner.co.uk': 'flights',
  'www.skyscanner.fr': 'vols',
  'www.skyscanner.de': 'fluege',
  'www.skyscanner.it': 'voli',
  'www.skyscanner.es': 'vuelos',
  'www.skyscanner.nl': 'vluchten',
  'www.skyscanner.pt': 'voos',
};

function flightsSegmentForHost(hostname) {
  const host = String(hostname || '')
    .replace(/^https?:\/\//, '')
    .split('/')[0]
    .toLowerCase();
  if (FLIGHTS_PATH_BY_HOST[host]) return FLIGHTS_PATH_BY_HOST[host];
  // Fallback: keep English path — most mirrors accept /flights/ even when UI is localized.
  return 'flights';
}

function skyscannerUrl(req, host = 'www.skyscanner.com') {
  const o = String(req.origin).toLowerCase();
  const d = String(req.destination).toLowerCase();
  const dep = skyscannerDate(req.departureDate);
  const ret = req.returnDate ? skyscannerDate(req.returnDate) : '';
  const adults = Math.max(1, req.adults || 1);
  const hostname = String(host || 'www.skyscanner.com')
    .replace(/^https?:\/\//, '')
    .split('/')[0];
  const flights = flightsSegmentForHost(hostname);
  const base = `https://${hostname}/transport/${flights}/${o}/${d}/${dep}`;
  const qs = `adultsv2=${adults}&cabinclass=economy&rtn=${ret ? 1 : 0}&preferdirects=false`;
  if (ret) {
    return `${base}/${ret}/?${qs}`;
  }
  return `${base}/?${qs}`;
}

/** True when culture redirect dropped YYMMDD date slugs (lands on month calendar). */
function urlMissingSearchDates(href) {
  const path = String(href || '').split('?')[0];
  // Expect .../origin/dest/YYMMDD/ or .../origin/dest/YYMMDD/YYMMDD/
  return !/\/[a-z0-9-]+\/[a-z0-9-]+\/\d{6}(?:\/\d{6})?\/?$/i.test(path);
}

/** Month-price calendar (oym=/iym=) after Skyscanner strips dated path slugs. */
function urlLooksLikePriceCalendar(href) {
  const u = String(href || '');
  if (/[?&](?:oym|iym)=\d{4}/i.test(u)) return true;
  return urlMissingSearchDates(u) && /\/transport\/(?:vols|flights|fluege|voli|vuelos)\//i.test(u);
}

function departureDateIsPast(req) {
  const d = String(req?.departureDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const today = new Date().toISOString().slice(0, 10);
  return d < today;
}

async function preferUsCulture(page) {
  // Shared CDP context also holds Kiwi cookies — only drop Skyscanner culture cookies.
  const ctx = page.context();
  try {
    const existing = await ctx.cookies();
    const keep = existing.filter((c) => !/skyscanner/i.test(c.domain || ''));
    const sky = existing.filter((c) => /skyscanner/i.test(c.domain || ''));
    if (sky.length) {
      await ctx.clearCookies();
      if (keep.length) {
        await ctx.addCookies(keep);
      }
    }
  } catch {
    /* best-effort */
  }
  const cookieOpts = { path: '/', expires: Math.floor(Date.now() / 1000) + 86400 * 30 };
  try {
    await ctx.addCookies([
      { name: 'ss_csm', value: 'us', domain: '.skyscanner.com', ...cookieOpts },
      { name: 'ss_csm', value: 'us', domain: '.skyscanner.net', ...cookieOpts },
      { name: 'ss_csm', value: 'us', domain: 'www.skyscanner.com', ...cookieOpts },
    ]);
  } catch {
    /* cookie seed best-effort */
  }
}

/** Path Skyscanner wanted before redirecting to sttc/px/captcha-v2 (base64 `url` query). */
function skyscannerPathFromCaptchaPage(href, host = 'www.skyscanner.fr') {
  try {
    const u = new URL(href);
    const enc = u.searchParams.get('url');
    if (!enc) return '';
    const path = Buffer.from(enc, 'base64').toString('utf8');
    if (!/\/transport\//i.test(path)) return '';
    const h = String(host || 'www.skyscanner.fr').replace(/^https?:\/\//, '').split('/')[0];
    return `https://${h}${path.startsWith('/') ? path : `/${path}`}`;
  } catch {
    return '';
  }
}

function skyResultsWaitMs(config, { afterPx = false } = {}) {
  // After PerimeterX, fare cards often take 60–90s to hydrate even on a cleared dated URL.
  const envDefault = afterPx ? 85_000 : 55_000;
  const envKey = afterPx ? 'SCRAPER_SKY_PX_RESULTS_WAIT_MS' : 'SCRAPER_SKY_RESULTS_WAIT_MS';
  const base = Math.min(
    Math.max(Number(process.env[envKey] || envDefault) || envDefault, afterPx ? 45_000 : 15_000),
    afterPx ? 120_000 : 90_000,
  );
  return Math.min(base, Math.max(12_000, skyBudgetMs(config) - 8_000));
}

async function skyDomHasCards(page) {
  try {
    // Require a priced ticket — bare [data-testid=ticket] also matches loading shimmers
    // (logs: cards=5 json=0 → 0 offers because price/times were empty).
    return await page.evaluate(() => {
      const cards = document.querySelectorAll(
        '[data-testid="ticket"], [data-testid="itinerary-card"]',
      );
      for (const card of cards) {
        if (card.closest('[data-testid="ShimmerTicket"]') || card.getAttribute('data-testid') === 'ShimmerTicket') {
          continue;
        }
        const priceEl =
          card.querySelector('[data-testid="price-main-container"]') ||
          card.querySelector('[data-testid="price"]');
        const blob = `${priceEl?.textContent || ''} ${card.innerText || ''}`.replace(/\u00a0/g, ' ');
        if (!/(\d[\d\s.,]*)\s*€|€\s*(\d[\d\s.,]*)|\$\s*(\d[\d\s.,]*)/.test(blob)) continue;
        if (!/\b([01]?\d|2[0-3]):([0-5]\d)\b/.test(blob)) continue;
        return true;
      }
      return false;
    });
  } catch {
    return false;
  }
}

/**
 * Wait only for visible fare cards. Unified/radar JSON is optional gravy if Playwright
 * happened to capture it — we never block on it. Cards on screen → scrape the DOM.
 * If PerimeterX hard-wall appears mid-wait, stop early so the caller can recover
 * (sess_dn9bkna1pv0r sat ~9m on captcha-v2 without ever calling recover).
 * Returns { ok, wall?, hard?, soft? }.
 */
async function waitForSkyCards(page, config, opts = {}) {
  const waitMs = skyResultsWaitMs(config, opts);
  if (await skyDomHasCards(page)) return { ok: true };
  console.log(
    `[flight-scraper] sky waiting for cards up to ${waitMs}ms${opts.afterPx ? ' (post-PX)' : ''}`,
  );
  const started = Date.now();
  while (Date.now() - started < waitMs) {
    try {
      if (await skyDomHasCards(page)) return { ok: true };
      const state = await getBlockState(page);
      if (state.hard || urlIsCaptchaHardWall(page.url())) {
        console.log('[flight-scraper] sky hard PX wall during card wait — hand off to recover');
        return { ok: false, wall: true, hard: true, soft: false };
      }
      if (state.soft && !opts.afterPx) {
        console.log('[flight-scraper] sky soft PX during card wait — hand off to recover');
        return { ok: false, wall: true, hard: false, soft: true };
      }
    } catch {
      /* keep polling */
    }
    await page.waitForTimeout(400);
  }
  try {
    if (await skyDomHasCards(page)) return { ok: true };
  } catch {
    /* ignore */
  }
  const state = await getBlockState(page).catch(() => ({ hard: false, soft: false }));
  if (state.hard || state.soft) {
    return { ok: false, wall: true, hard: !!state.hard, soft: !!state.soft };
  }
  return { ok: false };
}

async function readPageTransportDeeplinks(page) {
  try {
    return await page.evaluate(() =>
      [
        ...document.querySelectorAll(
          'a[href*="transport_deeplink"], a[href*="/deeplink/"], a[data-testid="inlineplus-link"]',
        ),
      ]
        .map((a) => a.href)
        .filter(Boolean),
    );
  } catch {
    return [];
  }
}

function deeplinkTicketPrice(url) {
  try {
    const u = new URL(String(url || ''));
    const raw = u.searchParams.get('ticket_price') || u.searchParams.get('price') || '';
    const n = parseFloat(String(raw).replace(',', '.'));
    return n > 0 && n < 50000 ? n : 0;
  } catch {
    return 0;
  }
}

function pickDeeplinkForPrice(deeplinks, price) {
  const list = (Array.isArray(deeplinks) ? deeplinks : []).filter((h) =>
    /transport_deeplink|\/deeplink\//i.test(h),
  );
  if (!list.length) return '';
  const withItin = list.filter((h) => {
    try {
      const u = new URL(h);
      const itin =
        u.searchParams.get('itinerary') ||
        u.searchParams.get('itineraryid') ||
        u.searchParams.get('itineraryId') ||
        '';
      return String(itin).trim().length >= 2;
    } catch {
      return false;
    }
  });
  const pool = withItin.length ? withItin : list;
  const want = Number(price) || 0;
  if (!(want > 0)) return pool[0];
  let best = '';
  let bestDelta = Infinity;
  for (const h of pool) {
    const dp = deeplinkTicketPrice(h);
    if (!(dp > 0)) continue;
    const d = Math.abs(dp - want);
    if (d < bestDelta) {
      bestDelta = d;
      best = h;
    }
  }
  if (best && bestDelta <= 30) return best;
  return pool[0];
}

async function readDomCardRows(page) {
  try {
    return await page.evaluate(() => {
      const out = [];
      const cards = document.querySelectorAll(
        '[data-testid="ticket"], [data-testid="itinerary-card"], [class*="FlightsTicket"]',
      );
      const hmRe = /\b([01]?\d|2[0-3]):([0-5]\d)\b/g;
      const skipAlt =
        /logo|icon|image|photo|arrow|chevron|skyscanner|direct|stop|airport|a[eé]roport|international|ben[-\s]?gour?ion|terminal|flughafen|depart|arriv|hour|heure|minute/i;
      cards.forEach((card) => {
        if (card.getAttribute('data-testid') === 'ShimmerTicket') return;
        const priceEl =
          card.querySelector('[data-testid="price-main-container"]') ||
          card.querySelector('[data-testid="price"]') ||
          card.querySelector('[class*="Price"]') ||
          card.querySelector('span[class*="price"]');
        let priceText = (priceEl?.textContent || '').replace(/\u00a0/g, ' ').trim();
        const fullText = (card.innerText || card.textContent || '').replace(/\u00a0/g, ' ');
        if (!priceText || !/\d/.test(priceText)) {
          const m =
            fullText.match(/(\d[\d\s.,]*)\s*€/) ||
            fullText.match(/€\s*(\d[\d\s.,]*)/) ||
            fullText.match(/\$\s*(\d[\d\s.,]*)/) ||
            fullText.match(/Montant total\s*:\s*(\d[\d\s.,]*)\s*€/i);
          priceText = m ? m[0] : '';
        }
        // Collect visible route clocks AND full-card clocks. RT cards often expose only
        // outbound in route-partial-time while return lives in a11y prose / collapsed leg.
        const routeTimes = [];
        card.querySelectorAll('[data-testid="route-partial-time"]').forEach((el) => {
          const t = (el.textContent || '').trim();
          if (/^([01]?\d|2[0-3]):([0-5]\d)$/.test(t)) routeTimes.push(t);
        });
        const textTimes = fullText.match(hmRe) || [];
        const times = routeTimes.length >= textTimes.length ? routeTimes : textTimes;
        const airlines = [];
        const pushAirline = (raw) => {
          const label = String(raw || '')
            .replace(/\s+/g, ' ')
            .replace(/\s*logo.*/i, '')
            .trim();
          if (!label || label.length < 2 || label.length > 40 || skipAlt.test(label)) return;
          if (/^[A-Z0-9]{3}$/i.test(label)) return;
          if (!airlines.includes(label)) airlines.push(label);
        };
        const carrierHeader = card.querySelector('[data-testid="TicketBodyCarrierHeader"]');
        if (carrierHeader) pushAirline(carrierHeader.textContent);
        card
          .querySelectorAll(
            '[data-testid*="airline"], [data-testid*="carrier"], [class*="Airline"], [class*="Carrier"]',
          )
          .forEach((el) => {
            pushAirline(el.getAttribute('alt') || el.getAttribute('title') || el.textContent);
          });
        if (!airlines.length) {
          card.querySelectorAll('img[alt], img[title]').forEach((el) => {
            pushAirline(el.getAttribute('alt') || el.getAttribute('title'));
          });
        }
        const hrefs = [];
        card.querySelectorAll('a[href]').forEach((a) => {
          if (a.href) hrefs.push(a.href);
        });
        out.push({
          priceText,
          link: card.querySelector('a')?.href || window.location.href,
          hrefs,
          times,
          airlines,
          text: fullText.slice(0, 1500),
        });
      });
      return out.slice(0, 30);
    });
  } catch (err) {
    console.warn(`[flight-scraper] sky DOM read failed: ${String(err.message || err).slice(0, 120)}`);
    return [];
  }
}

function clocksFromDomRow(row, req) {
  const fromTimes =
    Array.isArray(row.times) && row.times.length >= 2
      ? {
          outbound: { depHm: row.times[0], arrHm: row.times[1] },
          ...(row.times.length >= 4
            ? { inbound: { depHm: row.times[2], arrHm: row.times[3] } }
            : {}),
        }
      : null;
  const fromText = parseRoundTripHm(row.text);
  // RT searches: never keep outbound-only clocks when a11y text has return times.
  // Visible route-partial-time often only lists the outbound pair (UI "return not loaded").
  if (req.returnDate) {
    if (fromText?.inbound?.depHm && fromText?.inbound?.arrHm) return fromText;
    if (fromTimes?.inbound?.depHm && fromTimes?.inbound?.arrHm) return fromTimes;
    return fromText || fromTimes;
  }
  return fromTimes || fromText;
}

function offersFromDomRows(dom, req, url, config, pageDeeplinks = []) {
  const fromDom = [];
  const seenDom = new Set();
  for (const row of dom) {
    const price = parsePriceText(row.priceText) || parsePriceText(row.text);
    if (!price) continue;
    const clocks = clocksFromDomRow(row, req);
    if (!clocks) continue;
    // Keep incomplete RT rows only as last resort — prefer cards with inbound clocks.
    const fromText = airlinesFromCardText(row.text);
    const outboundAirline =
      (Array.isArray(row.airlines) && row.airlines[0]) || fromText.outbound || undefined;
    const inboundAirline =
      (Array.isArray(row.airlines) && row.airlines[1]) || fromText.inbound || outboundAirline;
    const segments = segmentsFromRoundTripClocks(req, clocks, {
      airline: outboundAirline,
      inboundAirline,
    });
    if (!segments.length) continue;
    const key = `${price}|${segments.map((s) => `${s.leg}:${s.departureTime}:${s.arrivalTime}`).join('|')}`;
    if (seenDom.has(key)) continue;
    seenDom.add(key);
    // Prefer card href deeplink; else page-level inlineplus transport_deeplink with itinerary
    // (Continue opens booking stage — listing URL alone is not bookable).
    const bookingUrl =
      pickSessionBookingUrl(row.hrefs) ||
      pickDeeplinkForPrice(pageDeeplinks, price) ||
      row.link ||
      url;
    fromDom.push(
      offerTemplate({
        origin: req.origin,
        destination: req.destination,
        price,
        currency: req.currency || 'EUR',
        bookingUrl,
        segments,
      }),
    );
  }
  const max = config.maxOffersPerSite || 60;
  if (req.returnDate) {
    const withInbound = fromDom.filter((o) =>
      (o.segments || []).some((s) => String(s.leg || '').toLowerCase() === 'inbound'),
    );
    // Prefer complete RT cards; outbound-only shells become "return not loaded" in the UI.
    if (withInbound.length) return withInbound.slice(0, max);
  }
  return fromDom.slice(0, max);
}

async function humanSkyPause(page) {
  const base = Math.min(Math.max(Number(process.env.SCRAPER_SKY_HUMAN_MS || 450) || 450, 0), 3000);
  if (base <= 0) return;
  const jitter = Math.floor(Math.random() * Math.min(400, base));
  await page.waitForTimeout(base + jitter);
}

function skyBudgetMs(config) {
  // Prefer siteMaxMs from scrapeBudget — Math.min(envDefault, siteMaxMs) used to clamp a
  // 240s PX-cooldown budget back down to the 150s env default, racing cards that hydrate later.
  // Room for X11 Hold (attempt + retry can take ~2–3 min) after deep-link.
  const fallback = Math.min(
    Math.max(Number(process.env.SCRAPER_SKY_MAX_MS || 300_000) || 300_000, 45_000),
    360_000,
  );
  const cap = Number(config?.siteMaxMs);
  if (Number.isFinite(cap) && cap > 0) {
    return Math.min(Math.max(cap, 45_000), 360_000);
  }
  return fallback;
}

async function leaveCaptchaForSearch(page, req, config, preferFr) {
  const resume = skyscannerPathFromCaptchaPage(page.url(), preferFr);
  const target = resume || skyscannerUrl(req, preferFr);
  if (!target || /captcha-v2/i.test(target)) return false;
  try {
    await gotoAndSettle(page, target, config);
    recordSkyNavigation(Date.now(), { countBudget: false });
  } catch {
    /* checked below */
    recordSkyNavigation(Date.now(), { countBudget: false });
  }
  const state = await getBlockState(page);
  return !state.hard && !state.soft;
}

/**
 * Culture/geo redirects often strip YYMMDD date slugs (land on month calendar).
 * Re-navigate on the redirected host with the localized flights segment + dates.
 * Skip repair when already on captcha — another navigation usually deepens the wall.
 * Falls back to .com when .fr keeps dumping us on the calendar.
 */
async function ensureDatedResultsUrl(page, req, config, preferHost) {
  let href = page.url();
  if (/captcha-v2/i.test(href) || (await pageLooksBlocked(page))) {
    return href;
  }
  if (
    !urlMissingSearchDates(href) &&
    !urlLooksLikePriceCalendar(href) &&
    !/previousCultureSource=/i.test(href)
  ) {
    return href;
  }
  let host;
  try {
    host = new URL(href).hostname;
  } catch {
    host = preferHost || 'www.skyscanner.fr';
  }
  const hosts = [...new Set([host, preferHost, 'www.skyscanner.com', 'www.skyscanner.fr'].filter(Boolean))];
  for (const h of hosts) {
    const repaired = skyscannerUrl(req, h);
    if (repaired.split('?')[0] === page.url().split('?')[0] && !urlMissingSearchDates(page.url())) {
      return page.url();
    }
    try {
      await gotoAndSettle(page, repaired, config, { networkIdleMs: 3500 });
      recordSkyNavigation(Date.now(), { countBudget: false });
    } catch {
      /* captcha may interrupt — caller checks */
      recordSkyNavigation(Date.now(), { countBudget: false });
    }
    href = page.url();
    if (/captcha-v2/i.test(href) || (await pageLooksBlocked(page))) {
      return href;
    }
    if (!urlMissingSearchDates(href) && !urlLooksLikePriceCalendar(href)) {
      return href;
    }
    // Dated path kept — good enough even if query still has culture junk.
    if (!urlMissingSearchDates(href)) {
      return href;
    }
  }
  return page.url();
}

function parsePriceText(text) {
  const t = String(text || '').replace(/\u00a0/g, ' ').trim();
  // "164 €", "€164", "$118", "118", French "118 €"
  const m =
    t.match(/(\d[\d\s.,]*)\s*€/) ||
    t.match(/€\s*(\d[\d\s.,]*)/) ||
    t.match(/\$\s*(\d[\d\s.,]*)/) ||
    t.match(/^(\d[\d.,]+)$/);
  if (!m) return 0;
  const num = parseFloat(m[1].replace(/\s/g, '').replace(',', '.'));
  return num > 15 && num < 50000 ? num : 0;
}

async function scrapeSkyscanner(req, config) {
  if (config.dryRun) {
    return { offers: [], error: 'dry run' };
  }
  // VPS egress is FR — start on .fr /vols/ so geo redirect does not strip YYMMDD dates.
  // Fall back to .com for non-FR deployments (culture cookie / ss_csm still applied).
  const preferFr = process.env.SCRAPER_SKYSCANNER_HOST || 'www.skyscanner.fr';
  const url = skyscannerUrl(req, preferFr);

  if (departureDateIsPast(req)) {
    return { offers: [], error: 'skyscanner rejected past departure date' };
  }

  return runWithRetries(config.headless, 'skyscanner', async () => {
    let endedOnWall = false;
    let endedOnCalendar = false;
    /** Distinguishes refuse / empty / unmatched for API notes (not PX). */
    let emptyReason = '';
    let captureDiag = { payloads: 0, jsonOffers: 0, domRows: 0 };
    const homeUrl = `https://${preferFr}/`;
    beginSkySearchTrace({
      origin: req.origin,
      destination: req.destination,
      departDate: req.departDate,
      returnDate: req.returnDate,
      targetUrl: url,
      sessionId: req.sessionId || req.searchId || '',
    });
    let offers = [];
    try {
    offers = await withPage(
      config.headless,
      async (page) => {
        // Already on captcha-v2 with auto-hold off: do NOT goto search.
        // Fresh navigations while Hold is pending open more captcha tabs and re-arm PX,
        // still returning 0 offers — burn without recovery until a human Hold clears the wall.
        const autoHoldEarly = pxSolveAttempts() > 0;
        let earlyUrl = '';
        try {
          earlyUrl = page.url();
        } catch {
          earlyUrl = '';
        }
        console.log(
          `[flight-scraper] sky tab start url=${String(earlyUrl).slice(0, 140)} target=${String(url).slice(0, 100)}`,
        );
        if (!autoHoldEarly && urlIsCaptchaHardWall(earlyUrl)) {
          skyRoutineStep('pre_no_wall', 'fail', {
            url: String(earlyUrl).slice(0, 120),
            reason: 'already_captcha',
          });
          console.log(
            '[flight-scraper] sky already on captcha-v2 — fail fast, no new navigation (anti-rearm)',
          );
          try {
            await page.bringToFront();
          } catch {
            /* ignore */
          }
          endedOnWall = true;
          // Existing wall: Hold clears it. Do not notePxFailure / re-arm 4h burn streak.
          noteSkyscannerWallPresent();
          return [];
        }
        skyRoutineStep('pre_no_wall', 'ok', { url: String(earlyUrl).slice(0, 120) });

        // Park without a separate nav acquire — caller holds one acquireSkyNav for
        // park→home then deep-link (two gotos, one governor token).
        async function parkToHome(reason) {
          console.log(
            `[flight-scraper] sky park → home reason=${reason} from=${String(earlyUrl).slice(0, 100)}`,
          );
          try {
            await gotoAndSettle(page, homeUrl, config, { networkIdleMs: 2500 });
          } catch {
            /* captcha may interrupt */
          }
          try {
            earlyUrl = page.url();
          } catch {
            earlyUrl = homeUrl;
          }
          if (urlIsCaptchaHardWall(earlyUrl)) {
            endedOnWall = true;
            noteSkyscannerBlocked();
            noteWallQuiet();
            emptyReason = 'park_home_hit_captcha';
            return false;
          }
          return true;
        }

        // Only seed US culture when scraping .com; on .fr it fights geo and can worsen PX.
        if (!/\.fr$/i.test(preferFr)) {
          await preferUsCulture(page);
        } else {
          await page.addInitScript(() => {
            Object.defineProperty(navigator, 'languages', { get: () => ['fr-FR', 'fr', 'en'] });
          });
        }

        // Skip homepage warm — it often hits PerimeterX; deep search URLs work in headed Chrome.
        const captured = attachJsonCapture(
          page,
          /skyscanner|graphql|radar|chicken-wings|flights|unified|itinerary|slipstream|falcon|acorn/i,
        );
        await humanSkyPause(page);
        // Reused healthy listing for the same dated path: scrape DOM/JSON in place.
        // Re-goto of a warm results URL was a mid-scrape PX re-arm trigger (burst searches).
        const skipGoto = skyTabMatchesSearch(earlyUrl, url);
        if (skipGoto) {
          skyRoutineStep('pre_governor_or_reuse', 'ok', { mode: 'reuse_listing_no_nav' });
          skyRoutineStep('step_nav_or_reuse', 'ok', {
            mode: 'reuse',
            url: String(earlyUrl).slice(0, 120),
          });
          console.log(
            `[flight-scraper] sky reuse listing without goto url=${String(earlyUrl).slice(0, 120)}`,
          );
        } else {
          // Deep-link from about:blank / bare homepage after a Chrome wipe re-arms PX
          // even when cold_chrome quiet already expired (restart not stamped). Refuse
          // that cold start — wait for a warm listing or captcha fail-fast tab.
          const {
            skyUrlIsColdDeepLinkSource,
            isHealthySkyResultsUrl,
          } = require('../browser/session');
          const {
            chromeColdRemainingMs,
            chromeRecentlyRestarted,
            chromeRestartedAtMs,
          } = require('../browser/cdpHeal');
          const { loadLastSkyNavAt } = require('../browser/skyPace');
          const { isSkyscannerBlocked } = require('../warm');
          // While sky-block-until is active (4h after PX), deep-links re-arm walls
          // (sess_dneu9yamp8yj). Only matching-listing reuse is safe until Hold PASS
          // clears the block file.
          if (isSkyscannerBlocked()) {
            emptyReason = 'refused_sky_block_until';
            skyRoutineStep('pre_governor_or_reuse', 'fail', { reason: emptyReason });
            console.log(
              '[flight-scraper] sky refuse deep-link while sky-block-until active — wait Hold clear',
            );
            endedOnWall = false;
            return [];
          }
          // Defense in depth: governor should already defer as cold_chrome during
          // post-restart quarantine. If we still reach here, refuse without PX risk.
          {
            const { chromePostRestartRemainingMs, postRestartQuarantineMs } = require('../browser/cdpHeal');
            const waitMs = chromePostRestartRemainingMs();
            if (waitMs > 0) {
              emptyReason = 'refused_post_restart_quarantine';
              skyRoutineStep('pre_governor_or_reuse', 'fail', {
                reason: emptyReason,
                waitMs,
              });
              console.log(
                `[flight-scraper] sky refuse CDP goto during post-restart quarantine waitMs=${waitMs} windowMs=${postRestartQuarantineMs()}`,
              );
              endedOnWall = false;
              return [];
            }
          }
          // Governor already decided we may navigate (or governor off). Safety net:
          // one acquire covers park→home + deep-link (avoid double pace gate).
          const nav = await acquireSkyNav('sky');
          if (!nav.allowed) {
            emptyReason = `refused_goto_${nav.reason || 'gated'}`;
            skyRoutineStep('pre_governor_or_reuse', 'fail', {
              reason: nav.reason || 'gated',
              waitMs: nav.waitMs,
            });
            console.log(
              `[flight-scraper] sky goto denied by governor reason=${nav.reason} waitMs=${nav.waitMs}`,
            );
            endedOnWall = false;
            return [];
          }
          skyRoutineStep('pre_governor_or_reuse', 'ok', { mode: 'nav_acquired' });
          // Mismatched listing or about:blank: park to home first (never deep-link
          // search from blank — sess_dnegv4obx5q4; never cross-route from listing —
          // sess_dnetv50sr2ly). sess_dnfa4frd07rn had only stale MAD/ATH tabs after
          // ~12h idle, opened blank, refused, and lied with "empty or unmatched json".
          let parked = false;
          let parkedFromBlank = false;
          if (isHealthySkyResultsUrl(earlyUrl)) {
            // Prefetch close should have removed mismatches; park is a guarded fallback.
            skyRoutineStep('step_nav_or_reuse', 'deviate', {
              mode: 'unexpected_listing_after_pre_close',
              url: String(earlyUrl).slice(0, 120),
            });
            if (!(await parkToHome('mismatched_listing'))) {
              recordSkyNavigation();
              endedOnWall = endedOnWall || emptyReason === 'park_home_hit_captcha';
              return [];
            }
            parked = true;
          } else if (!earlyUrl || /^about:blank$/i.test(earlyUrl)) {
            skyRoutineStep('step_nav_or_reuse', 'deviate', {
              mode: 'about_blank_after_pick',
            });
            if (!(await parkToHome('about_blank'))) {
              recordSkyNavigation();
              endedOnWall = endedOnWall || emptyReason === 'park_home_hit_captcha';
              return [];
            }
            parked = true;
            parkedFromBlank = true;
          }
          if (skyUrlIsColdDeepLinkSource(earlyUrl) || parked) {
            const coldMs = chromeColdRemainingMs();
            if (coldMs > 0 || chromeRecentlyRestarted()) {
              emptyReason = 'refused_cold_chrome';
              skyRoutineStep('step_nav_or_reuse', 'fail', { reason: emptyReason, coldMs });
              console.log(
                `[flight-scraper] sky refuse cold deep-link from blank/home (coldMs=${coldMs}) url=${String(earlyUrl).slice(0, 80)}`,
              );
              endedOnWall = false;
              return [];
            }
            // Same-scrape park from about:blank then deep-link re-arms PX
            // (sess_dnfkilbcbszm after Chrome restart). Leave the freshly parked
            // home for keepalive soft-touch; next search deep-links from warm home.
            if (parkedFromBlank) {
              emptyReason = 'refused_fresh_park';
              skyRoutineStep('step_nav_or_reuse', 'fail', { reason: emptyReason });
              console.log(
                `[flight-scraper] sky refuse deep-link after same-scrape park from blank — leave home for keepalive dwell url=${String(earlyUrl).slice(0, 80)}`,
              );
              endedOnWall = false;
              return [];
            }
            // Always soft-rewarm before deep-link from home. The fixed search
            // POST restores clean home, so every new-route search deep-links —
            // skipping rewarm when idleMs < SCRAPER_SKY_IDLE_REWARM_MS re-armed
            // PX on sess_dng6y4ue80f0 (routine ok, scrape wall).
            const lastNav = loadLastSkyNavAt();
            const idleMs = lastNav ? Date.now() - lastNav : Number.POSITIVE_INFINITY;
            const rewarmAfter = Math.min(
              Math.max(Number(process.env.SCRAPER_SKY_IDLE_REWARM_MS || 2_700_000) || 2_700_000, 600_000),
              6 * 3600_000,
            );
            const restartedAt = chromeRestartedAtMs();
            const sinceRestartMs = restartedAt ? Date.now() - restartedAt : Number.POSITIVE_INFINITY;
            const { softTouchHome, homeTouchedSinceChromeRestart } = require('../browser/skyHomeKeepalive');
            const homeTouched = homeTouchedSinceChromeRestart();
            const fromHome = skyUrlIsColdDeepLinkSource(earlyUrl) || parked;
            // Ron sess_dng9vexwmbe2: ~36m idle + short soft-touch still PX'd on
            // deep-link. After SCRAPER_SKY_LONG_IDLE_MS, reload home and dwell longer.
            const longIdleMs = Math.min(
              Math.max(Number(process.env.SCRAPER_SKY_LONG_IDLE_MS || 900_000) || 900_000, 300_000),
              3_600_000,
            );
            const longIdle = idleMs >= longIdleMs;
            console.log(
              `[flight-scraper] sky home rewarm before deep-link idleMs=${Math.round(idleMs)} threshold=${rewarmAfter} longIdleMs=${longIdleMs} longIdle=${longIdle ? 1 : 0} parked=${parked ? 1 : 0} sinceRestartMs=${Math.round(sinceRestartMs)} homeTouched=${homeTouched ? 1 : 0} fromHome=${fromHome ? 1 : 0}`,
            );
            skyRoutineStep('step_nav_or_reuse', 'ok', {
              mode: longIdle ? 'home_rewarm_long_idle' : 'home_rewarm',
              idleMs: Math.round(idleMs),
            });
            if (longIdle) {
              try {
                await page.reload({ waitUntil: 'domcontentloaded', timeout: 25_000 });
                try {
                  earlyUrl = page.url();
                } catch {
                  earlyUrl = homeUrl;
                }
              } catch {
                try {
                  await gotoAndSettle(page, homeUrl, config, { networkIdleMs: 2500 });
                  earlyUrl = page.url();
                } catch {
                  /* continue with soft-touch anyway */
                }
              }
              if (urlIsCaptchaHardWall(earlyUrl)) {
                endedOnWall = true;
                noteSkyscannerBlocked();
                noteWallQuiet();
                emptyReason = 'long_idle_reload_hit_captcha';
                skyRoutineStep('step_nav_or_reuse', 'fail', { reason: emptyReason });
                return [];
              }
            }
            try {
              await softTouchHome(page);
              await page.mouse.move(420 + Math.random() * 200, 280 + Math.random() * 120);
              await page.evaluate(() => window.scrollBy(0, 180 + Math.floor(Math.random() * 220)));
            } catch {
              /* ignore */
            }
            await humanSkyPause(page);
            const dwellMs = longIdle
              ? 8000 + Math.floor(Math.random() * 7000)
              : 2500 + Math.floor(Math.random() * 2000);
            await new Promise((r) => setTimeout(r, dwellMs));
            console.log(
              `[flight-scraper] sky deep-link from home tab url=${String(earlyUrl).slice(0, 80)} dwellMs=${dwellMs}`,
            );
          }
          try {
            await gotoAndSettle(page, url, config, { networkIdleMs: 3500 });
            recordSkyNavigation();
            skyRoutineStep('step_nav_or_reuse', 'ok', {
              mode: parked ? 'park_then_deeplink' : 'deeplink',
              from: String(earlyUrl).slice(0, 80),
            });
          } catch {
            /* captcha may interrupt navigation */
            recordSkyNavigation();
            skyRoutineStep('step_nav_or_reuse', 'deviate', {
              mode: 'goto_interrupted',
              from: String(earlyUrl).slice(0, 80),
            });
          }
        }

        const scrapeStarted = Date.now();
        skyRoutineStep('step_scrape', 'ok', { phase: 'start' });
        const overSkyBudget = () => Date.now() - scrapeStarted > skyBudgetMs(config);
        const cardsReady = () => skyDomHasCards(page);
        let sawPxThisScrape = false;

        /** After PX clear, always reopen the dated search — captcha leave often lands empty. */
        const resumeDatedSearch = async () => {
          if (await cardsReady()) return true;
          const left = await leaveCaptchaForSearch(page, req, config, preferFr);
          if (left || (await cardsReady())) return true;
          await ensureDatedResultsUrl(page, req, config, preferFr);
          return !!(await cardsReady()) || !urlMissingSearchDates(page.url());
        };

        /**
         * Hard captcha URL or soft overlay: stronger hold, then resume search URL.
         * If fare cards are scrapable (results URL + overlay, or after hold), keep going —
         * do not abort the whole search just because PX chrome is still on the page.
         */
        const clearOrBypassWall = async () => {
          const state = await getBlockState(page);
          if (!state.blocked && !urlIsCaptchaHardWall(state.url)) {
            return { ok: true };
          }
          sawPxThisScrape = true;
          // Sticky VNC path (SCRAPER_PX_SOLVE_ATTEMPTS=0): do not burn a 55s recover budget —
          // auto-hold is off; leave captcha-v2 frontmost for a human Press&Hold.
          const autoHold = pxSolveAttempts() > 0;
          const recoverBudgetMs = autoHold
            ? Math.min(
                Math.max(Number(process.env.SCRAPER_PX_RECOVER_BUDGET_MS || 55000) || 55000, 12000),
                120_000,
              )
            : Math.min(Math.max(Number(process.env.SCRAPER_PX_RECOVER_BUDGET_MS || 4000) || 4000, 1500), 12_000);
          let recovered = { cleared: false, usable: false, hasCards: false, soft: false, hard: true };
          try {
            recovered = await Promise.race([
              recoverSkyCaptcha(page, { hasCards: cardsReady }),
              new Promise((resolve) =>
                setTimeout(
                  () => resolve({ cleared: false, usable: false, hasCards: false, soft: false, hard: true, timedOut: true }),
                  recoverBudgetMs,
                ),
              ),
            ]);
            if (recovered.timedOut) {
              console.log(`[flight-scraper] sky PX recover budgetMs=${recoverBudgetMs} timed out`);
            }
          } catch (err) {
            console.log(`[flight-scraper] sky PX recover error: ${String(err.message || err).slice(0, 120)}`);
          }
          if (recovered.cleared || recovered.usable) {
            console.log(
              `[flight-scraper] sky PX recover cleared=${recovered.cleared} usable=${recovered.usable} cards=${recovered.hasCards}`,
            );
            if (!recovered.hasCards) {
              await resumeDatedSearch();
              // Cards hydrate slowly after a hold — wait here so we do not return empty
              // while the results page is still spinning up.
              if (!(await cardsReady()) && !overSkyBudget()) {
                await waitForSkyCards(page, config, { afterPx: true });
                // Ignore wall signal here — we already recovered once; caller scrapes next.
              }
            }
            return { ok: true, soft: recovered.soft };
          }
          // Auto-hold off + X11 Hold on: wait for the headed watch to clear the wall
          // (sess_dng9vexwmbe2 Hold PASS ~40s later while scrape had already failed).
          // Do NOT leaveCaptchaForSearch while waiting — that destroys the Hold surface.
          if (urlIsCaptchaHardWall(page.url()) && !autoHold) {
            try {
              await page.bringToFront();
            } catch {
              /* ignore */
            }
            if (x11HoldEnabled() && !overSkyBudget()) {
              // Hold sometimes needs 2–3 minutes (proof #01 waited 120s and timed
              // out; X11 PASS landed ~150s after the wall). Prefer most of the
              // remaining sky budget over a short fixed cap.
              const remainMs = Math.max(0, skyBudgetMs(config) - (Date.now() - scrapeStarted));
              const waitMs = Math.min(
                Math.max(
                  Number(process.env.SCRAPER_PX_X11_WAIT_MS || 180_000) || 180_000,
                  60_000,
                ),
                Math.max(remainMs - 20_000, 60_000),
                220_000,
              );
              skyRoutineStep('step_scrape', 'ok', { phase: 'wait_x11_hold', waitMs });
              const genBefore = readWallClearedGen();
              const waited = await waitForX11HoldClear(page, { timeoutMs: waitMs, genBefore });
              if (waited.cleared) {
                console.log(
                  `[flight-scraper] sky PX X11 Hold cleared reason=${waited.reason} url=${String(waited.url || '').slice(0, 100)}`,
                );
                skyRoutineStep('step_scrape', 'ok', {
                  phase: 'x11_hold_cleared',
                  reason: waited.reason,
                });
                try {
                  const { softTouchHome } = require('../browser/skyHomeKeepalive');
                  const { isSkyBareHomeUrl } = require('../browser/session');
                  let cur = '';
                  try {
                    cur = page.url();
                  } catch {
                    cur = '';
                  }
                  if (isSkyBareHomeUrl(cur)) {
                    await softTouchHome(page);
                    await humanSkyPause(page);
                  }
                } catch {
                  /* best-effort */
                }
                await resumeDatedSearch();
                if (!(await cardsReady()) && !overSkyBudget()) {
                  await waitForSkyCards(page, config, { afterPx: true });
                }
                if (await cardsReady()) {
                  endedOnWall = false;
                  return { ok: true };
                }
                // Cleared but no cards yet — caller may still scrape JSON/DOM.
                endedOnWall = false;
                return { ok: true };
              }
              console.log(
                `[flight-scraper] sky PX X11 Hold wait failed reason=${waited.reason}`,
              );
              skyRoutineStep('step_scrape', 'fail', {
                phase: 'wait_x11_hold',
                reason: waited.reason,
              });
            } else {
              console.log('[flight-scraper] sky PX — staying on captcha-v2 for VNC (auto-hold off)');
            }
            endedOnWall = true;
            noteSkyscannerBlocked();
            return { ok: false };
          }
          if (!overSkyBudget() && urlIsCaptchaHardWall(page.url())) {
            const left = await leaveCaptchaForSearch(page, req, config, preferFr);
            if (left || (await cardsReady())) return { ok: true };
          }
          // Last chance: cards under/after overlay.
          if (await cardsReady()) {
            console.log('[flight-scraper] sky PX soft overlay — scraping visible cards');
            return { ok: true, soft: true };
          }
          endedOnWall = true;
          noteSkyscannerBlocked();
          return { ok: false };
        };

        const parsedWithReturn = () => {
          const parsed = extractSkyscanner(captured, req);
          if (!parsed.length) return [];
          if (!req.returnDate) return parsed.slice(0, config.maxOffersPerSite);
          // Keep only itineraries that include an inbound leg — mixed arrays used to
          // ship outbound-only shells that the UI labels "return not loaded".
          const withInbound = parsed.filter((o) =>
            (o.segments || []).some((s) => String(s.leg || '').toLowerCase() === 'inbound'),
          );
          return withInbound.slice(0, config.maxOffersPerSite);
        };

        const scrapeDomNow = async (reason) => {
          // Inlineplus deeplinks trail ticket cards by a beat — wait briefly.
          try {
            await page.waitForSelector(
              'a[href*="transport_deeplink"], a[data-testid="inlineplus-link"]',
              { timeout: 5000 },
            );
          } catch {
            /* optional */
          }
          const rows = await readDomCardRows(page);
          const pageDeeplinks = await readPageTransportDeeplinks(page);
          const fromDom = offersFromDomRows(rows, req, url, config, pageDeeplinks);
          if (fromDom.length) {
            const withDeeplink = fromDom.filter((o) =>
              /transport_deeplink|\/deeplink\//i.test(o.bookingUrl || ''),
            ).length;
            console.log(
              `[flight-scraper] sky DOM offers=${fromDom.length} deeplinks=${pageDeeplinks.length}->${withDeeplink} (${reason})`,
            );
            endedOnWall = false;
            return fromDom;
          }
          if (rows.length) {
            const sample = rows.slice(0, 2).map((r) => ({
              priceText: String(r.priceText || '').slice(0, 40),
              times: (r.times || []).slice(0, 6),
              textLen: String(r.text || '').length,
            }));
            console.log(
              `[flight-scraper] sky DOM rows=${rows.length} parsed=0 (${reason}) sample=${JSON.stringify(sample)}`,
            );
          }
          return null;
        };

        let wall = await clearOrBypassWall();
        if (!wall.ok || overSkyBudget()) {
          // Even on wall failure, scrape cards if present (overlay on results).
          const earlyDom = await scrapeDomNow('wall-fail');
          if (earlyDom) return earlyDom;
          // Sticky VNC: never closePageIfPoisoned here — leave captcha-v2 for Press&Hold.
          if (endedOnWall && pxSolveAttempts() > 0) await closePageIfPoisoned(page);
          else if (endedOnWall) {
            try {
              await page.bringToFront();
            } catch {
              /* ignore */
            }
          }
          return [];
        }

        // Critical: after PX clear, fare cards are often already on screen.
        // Do NOT call ensureDatedResultsUrl here — re-navigation re-arms captcha-v2
        // and drops the cards we just recovered (logs: cards=true → hard=true cards=0).
        if (await cardsReady()) {
          const early = await scrapeDomNow('post-px-immediate');
          if (early) return early;
        } else {
          await ensureDatedResultsUrl(page, req, config, preferFr);
          if (overSkyBudget()) return [];
          wall = await clearOrBypassWall();
          if (!wall.ok) {
            const earlyDom = await scrapeDomNow('post-ensure-wall');
            if (earlyDom) return earlyDom;
            return [];
          }
          if (await cardsReady()) {
            const early = await scrapeDomNow('post-ensure-cards');
            if (early) return early;
          }
        }
        if ((urlMissingSearchDates(page.url()) || urlLooksLikePriceCalendar(page.url())) && !(await cardsReady())) {
          // Captcha-v2 has no dated path — do not mislabel it as "price calendar".
          const calUrl = page.url();
          if (urlIsCaptchaHardWall(calUrl) || (await pageLooksBlocked(page))) {
            endedOnWall = true;
            noteSkyscannerBlocked();
            noteWallQuiet();
            console.log(
              `[flight-scraper] sky hard PX wall during date/calendar check url=${calUrl.slice(0, 160)}`,
            );
            return [];
          }
          // One more host/date repair before giving up as calendar.
          await ensureDatedResultsUrl(page, req, config, preferFr);
          if (!(await cardsReady()) && urlMissingSearchDates(page.url())) {
            if (urlIsCaptchaHardWall(page.url()) || (await pageLooksBlocked(page))) {
              endedOnWall = true;
              noteSkyscannerBlocked();
              noteWallQuiet();
              console.log(
                `[flight-scraper] sky hard PX wall after date repair url=${page.url().slice(0, 160)}`,
              );
              return [];
            }
            endedOnCalendar = true;
            console.log(`[flight-scraper] sky stuck on price calendar url=${page.url().slice(0, 160)}`);
            return [];
          }
        }

        // Wait for cards; if PX appears mid-wait, recover immediately (do not sit on captcha-v2).
        let cardWait = await waitForSkyCards(page, config, { afterPx: sawPxThisScrape });
        if (cardWait.wall && !overSkyBudget()) {
          wall = await clearOrBypassWall();
          if (!wall.ok) {
            const earlyDom = await scrapeDomNow('mid-wait-wall');
            if (earlyDom) return earlyDom;
            if (endedOnWall && pxSolveAttempts() > 0) await closePageIfPoisoned(page);
            else if (endedOnWall) {
              try {
                await page.bringToFront();
              } catch {
                /* ignore */
              }
            }
            return [];
          }
          if (!(await cardsReady())) {
            cardWait = await waitForSkyCards(page, config, { afterPx: true });
            if (cardWait.wall && !overSkyBudget()) {
              wall = await clearOrBypassWall();
              if (!wall.ok) {
                const earlyDom = await scrapeDomNow('mid-wait-wall-2');
                if (earlyDom) return earlyDom;
                return [];
              }
              if (!(await cardsReady())) {
                await waitForSkyCards(page, config, { afterPx: true });
              }
            }
          }
        }
        if (overSkyBudget() && !(await cardsReady())) return [];

        // Cards on screen → scrape them. Do not wait for unified JSON.
        let fromDom = await scrapeDomNow('cards-ready');
        if (fromDom) return fromDom;
        let found = parsedWithReturn();
        if (found.length) {
          endedOnWall = false;
          return found;
        }

        // Mid-search PX swap: hold + resume, then DOM again.
        if ((await getBlockState(page)).blocked || urlIsCaptchaHardWall(page.url())) {
          wall = await clearOrBypassWall();
          if (!wall.ok) {
            const earlyDom = await scrapeDomNow('mid-search-wall');
            if (earlyDom) return earlyDom;
            return [];
          }
          if (!overSkyBudget() && urlMissingSearchDates(page.url())) {
            try {
              await gotoAndSettle(page, url, config, { networkIdleMs: 3500 });
              recordSkyNavigation(Date.now(), { countBudget: false });
            } catch {
              /* checked below */
              recordSkyNavigation(Date.now(), { countBudget: false });
            }
            await clearOrBypassWall();
          }
          cardWait = await waitForSkyCards(page, config, { afterPx: true });
          if (cardWait.wall && !overSkyBudget()) {
            await clearOrBypassWall();
            if (!(await cardsReady())) {
              await waitForSkyCards(page, config, { afterPx: true });
            }
          }
          fromDom = await scrapeDomNow('post-mid-search-wall');
          if (fromDom) return fromDom;
          found = parsedWithReturn();
          if (found.length) {
            endedOnWall = false;
            return found;
          }
        }

        try {
          const cheapest = page
            .locator(
              '[data-testid="FqsTab_CHEAPEST"], button:has-text("Cheapest"), button:has-text("moins cher"), button:has-text("Le moins cher"), [role="tab"]:has-text("Cheapest"), [role="tab"]:has-text("moins cher")',
            )
            .first();
          if (await cheapest.isVisible({ timeout: 2000 })) {
            await cheapest.click({ timeout: 2000 });
            await page.waitForTimeout(600);
          }
        } catch {
          /* optional sort */
        }

        await page.evaluate(() => window.scrollBy(0, 800)).catch(() => {});
        await page.waitForTimeout(400);

        fromDom = await scrapeDomNow('after-scroll');
        if (fromDom) return fromDom;
        found = parsedWithReturn();
        if (found.length) {
          endedOnWall = false;
          return found;
        }

        const finalBlock = await getBlockState(page);
        if (finalBlock.hard || (finalBlock.soft && !(await cardsReady()))) {
          endedOnWall = true;
          noteSkyscannerBlocked();
        }
        const jsonOffers = extractSkyscanner(captured, req);
        captureDiag = {
          payloads: Array.isArray(captured) ? captured.length : 0,
          jsonOffers: jsonOffers.length,
          domRows: Array.isArray(domRows) ? domRows.length : 0,
        };
        if (!emptyReason) {
          if (captureDiag.payloads === 0 && captureDiag.domRows === 0) {
            emptyReason = 'empty_no_capture';
          } else if (captureDiag.payloads > 0 && captureDiag.jsonOffers === 0) {
            emptyReason = 'unmatched_json';
          } else if (captureDiag.domRows === 0 && captureDiag.jsonOffers === 0) {
            emptyReason = 'empty_results';
          } else {
            emptyReason = 'empty_after_wait';
          }
        }
        console.log(
          `[flight-scraper] sky 0 offers after wait reason=${emptyReason} cards=${captureDiag.domRows} json=${captureDiag.jsonOffers} payloads=${captureDiag.payloads} hard=${finalBlock.hard} soft=${finalBlock.soft}`,
        );
        return [];
      },
      {
        proxyUrl: config.proxyUrl,
        engines: ['chromium'],
        site: 'skyscanner',
        // Prefer matching listing or home — never a stale mismatched results tab.
        targetUrl: url,
      },
    );
    } finally {
      if (endedOnWall) {
        skyRoutineStep('step_scrape', 'fail', { reason: 'perimeterx_wall' });
      } else if (offers.length) {
        skyRoutineStep('step_scrape', 'ok', { phase: 'done', offers: offers.length });
      } else if (emptyReason) {
        skyRoutineStep('step_scrape', 'deviate', { reason: emptyReason });
      }
      endSkySearchTrace(!!offers.length && !endedOnWall, {
        offers: offers.length,
        emptyReason: emptyReason || (endedOnWall ? 'perimeterx_wall' : ''),
      });
    }

    if (offers.length) return { offers, error: undefined };
    if (endedOnWall) {
      // Post-restart wall while X11 Hold recovery is on: warming UX, not bot-protection.
      // Soft-touch+goto still PX's after process restart; Hold clears without CDP goto.
      try {
        const holdOn = String(process.env.SCRAPER_PX_X11_REPLAY || '').trim() === '1';
        const { chromeRestartedAtMs, chromePostRestartRemainingMs } = require('../browser/cdpHeal');
        const recovering =
          holdOn && (chromePostRestartRemainingMs() > 0 || chromeRestartedAtMs() > 0);
        if (recovering) {
          return {
            offers: [],
            error: 'skyscanner cold_chrome (warming — Hold recovering after Chrome restart)',
          };
        }
      } catch {
        /* fall through to blocked */
      }
      return { offers: [], error: 'skyscanner blocked (perimeterx captcha)' };
    }
    if (endedOnCalendar) {
      return { offers: [], error: 'skyscanner price calendar (dates stripped)' };
    }
    if (emptyReason) {
      return {
        offers: [],
        error: `skyscanner ${emptyReason}` +
          (captureDiag.payloads || captureDiag.domRows
            ? ` (payloads=${captureDiag.payloads} cards=${captureDiag.domRows} json=${captureDiag.jsonOffers})`
            : ''),
      };
    }
    return {
      offers: [],
      error: config.proxyUrl
        ? 'no skyscanner offers parsed'
        : 'no skyscanner offers (empty_no_capture)',
    };
  }).then(({ offers, error }) => ({
    offers: offers || [],
    error: offers?.length ? undefined : error,
  }));
}

function extractSkyscanner(payloads, req) {
  const unified = extractUnifiedOffers(payloads, req);
  if (unified.length) return unified;
  const out = [];
  const seen = new Set();
  for (const p of payloads) {
    walk(p, (node) => {
      let price = node.price || node.rawPrice || node.amount || node.minPrice;
      if (price && typeof price === 'object') price = price.amount || price.value;
      if (typeof price !== 'number' || price <= 0) return;
      const segs = normalizeLegs(node, req);
      // Skip price-only nodes — identical placeholders collapse to 1 offer after API dedupe.
      if (!segs.length) return;
      const key = [
        price,
        ...segs.map((s) => `${s.fromCode}-${s.toCode}-${s.departureTime || ''}-${s.flightNumber || ''}`),
      ].join('|');
      if (seen.has(key)) return;
      seen.add(key);
      out.push(
        offerTemplate({
          origin: req.origin,
          destination: req.destination,
          price,
          currency: req.currency || 'USD',
          bookingUrl: node.deepLink || node.deeplink || skyscannerUrl(req),
          segments: segs,
        }),
      );
    });
  }
  return out;
}

function walk(node, fn, depth = 0) {
  if (!node || depth > 12) return;
  if (Array.isArray(node)) {
    node.forEach((x) => walk(x, fn, depth + 1));
    return;
  }
  if (typeof node === 'object') {
    fn(node);
    for (const v of Object.values(node)) walk(v, fn, depth + 1);
  }
}

function normalizeLegs(node, req = {}) {
  const segs = [];
  // Prefer explicit outbound / inbound arrays when present.
  const outArr = node.outboundLegs || node.outbound || node.outSegments;
  const inArr = node.inboundLegs || node.inbound || node.returnLegs || node.returnSegments;
  if (Array.isArray(outArr) && outArr.length) {
    for (const leg of outArr) {
      const s = legToSegment(leg, 'outbound');
      if (s) segs.push(s);
    }
    if (Array.isArray(inArr)) {
      for (const leg of inArr) {
        const s = legToSegment(leg, 'inbound');
        if (s) segs.push(s);
      }
    }
    return segs;
  }

  const legs = node.legs || node.segments || [];
  if (!Array.isArray(legs)) return segs;
  // Skyscanner itineraries: legs[0]=outbound, legs[1]=return for RT.
  // Only treat as RT directions when we have exactly 2 leg objects (not stopover segments).
  const rtPair =
    !!req.returnDate &&
    legs.length === 2 &&
    looksLikeItineraryLegPair(legs, req);
  for (let i = 0; i < legs.length; i++) {
    const direction = rtPair && i > 0 ? 'inbound' : 'outbound';
    const s = legToSegment(legs[i], direction);
    if (s) segs.push(s);
  }
  return segs;
}

function legToSegment(leg, direction) {
  if (!leg || typeof leg !== 'object') return null;
  const from = leg.origin?.iata || leg.originPlaceId || leg.origin || leg.from || leg.fromCode;
  const to = leg.destination?.iata || leg.destinationPlaceId || leg.destination || leg.to || leg.toCode;
  if (!from || !to) return null;
  let airline =
    leg.marketingCarrier?.iata ||
    leg.marketingCarrier?.code ||
    leg.carrier?.iata ||
    leg.carrier?.code ||
    (typeof leg.carrier === 'string' ? leg.carrier : '') ||
    leg.airlineCode ||
    leg.airline?.iata ||
    leg.airline?.code ||
    (typeof leg.airline === 'string' ? leg.airline : '') ||
    leg.marketingCarrier?.name ||
    leg.carrier?.name ||
    '';
  airline = String(airline || '').trim();
  // Keep IATA codes as-is; pass display names through for backend LookupAirlineIATA
  // (do not slice names to 2 chars — "Austrian" → "AU" is wrong).
  if (/^[A-Za-z0-9]{2}$/.test(airline)) {
    airline = airline.toUpperCase();
  }
  // Prefer full designator when present — GF2 fingerprint match needs flight identity.
  let flightNumber =
    leg.marketingFlightNumber ||
    leg.flightNumber ||
    leg.marketingCarrier?.flightNumber ||
    '';
  if (
    flightNumber &&
    /^[A-Za-z0-9]{2}$/.test(airline) &&
    !String(flightNumber).toUpperCase().startsWith(airline)
  ) {
    flightNumber = `${airline}${String(flightNumber).replace(/\D/g, '')}`;
  }
  return segment({
    leg: direction,
    from: String(from).slice(-3).toUpperCase(),
    to: String(to).slice(-3).toUpperCase(),
    departureTime: leg.departure || leg.departureTime || leg.departureDateTime,
    arrivalTime: leg.arrival || leg.arrivalTime || leg.arrivalDateTime,
    airline,
    flightNumber: flightNumber ? String(flightNumber) : '',
  });
}

function looksLikeItineraryLegPair(legs, req) {
  const o = String(req.origin || '').toUpperCase();
  const d = String(req.destination || '').toUpperCase();
  if (!o || !d || legs.length !== 2) return false;
  const from0 = String(
    legs[0].origin?.iata || legs[0].origin || legs[0].from || legs[0].fromCode || '',
  )
    .slice(-3)
    .toUpperCase();
  const to0 = String(
    legs[0].destination?.iata || legs[0].destination || legs[0].to || legs[0].toCode || '',
  )
    .slice(-3)
    .toUpperCase();
  const from1 = String(
    legs[1].origin?.iata || legs[1].origin || legs[1].from || legs[1].fromCode || '',
  )
    .slice(-3)
    .toUpperCase();
  const to1 = String(
    legs[1].destination?.iata || legs[1].destination || legs[1].to || legs[1].toCode || '',
  )
    .slice(-3)
    .toUpperCase();
  // Classic RT: A→B then B→A (or at least second leg starts at dest / ends at origin).
  if (from0 === o && to0 === d && (from1 === d || to1 === o)) return true;
  if (to0 === d && from1 === d) return true;
  return false;
}

module.exports = {
  scrapeSkyscanner,
  skyscannerUrl,
  urlMissingSearchDates,
  flightsSegmentForHost,
  preferUsCulture,
  trySolvePerimeterX,
  ensureDatedResultsUrl,
  parsePriceText,
  offersFromDomRows,
};
