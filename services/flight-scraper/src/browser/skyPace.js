'use strict';

/**
 * Sky navigation pacing (FB-monitor parity for reputation).
 *
 * Sticky profile alone does not keep PerimeterX warm. Burst deep-link gotos
 * (8 searches in ~2 min + booking resolve CDP) re-armed captcha-v2 ~30 min
 * after a healthy scrape (2026-12-03 ~00:00 Asia/Jerusalem). Facebook sticky
 * works because browsing is slow and tab-reuse heavy — Sky must match that
 * discipline: min interval between Sky navigations, and skip goto when the
 * reused tab already shows the target dated results.
 */

const fs = require('fs');
const path = require('path');

function skyMinNavIntervalMs() {
  // Default 120s — blocks the 8-in-2min burst that burned PX after Hold.
  // Set SCRAPER_SKY_MIN_NAV_INTERVAL_MS=0 only for explicit ops debug.
  const raw = Number(process.env.SCRAPER_SKY_MIN_NAV_INTERVAL_MS);
  if (Number.isFinite(raw) && raw >= 0) {
    return Math.min(raw, 15 * 60 * 1000);
  }
  return 120_000;
}

function skyLastNavPath() {
  return (
    process.env.SCRAPER_SKY_LAST_NAV ||
    process.env.FLIGHT_SKY_LAST_NAV ||
    '/var/lib/flight-scraper/sky-last-nav'
  );
}

let lastSkyNavAt = 0;

function loadLastSkyNavAt() {
  try {
    const raw = fs.readFileSync(skyLastNavPath(), 'utf8').trim();
    const ts = Number(raw) || Date.parse(raw) || 0;
    if (ts > lastSkyNavAt) lastSkyNavAt = ts;
  } catch {
    /* missing in local/dev */
  }
  return lastSkyNavAt;
}

function noteSkyNavigation(at = Date.now()) {
  lastSkyNavAt = at;
  try {
    const file = skyLastNavPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${at}\n`, 'utf8');
  } catch {
    /* ignore */
  }
}

function skyNavWaitMs(now = Date.now()) {
  const min = skyMinNavIntervalMs();
  if (min <= 0) return 0;
  loadLastSkyNavAt();
  if (!lastSkyNavAt) return 0;
  const elapsed = now - lastSkyNavAt;
  return elapsed >= min ? 0 : min - elapsed;
}

/**
 * Wait out the Sky nav pace before a new goto. Does not mark navigation —
 * call noteSkyNavigation() only after a real page.goto.
 */
async function waitForSkyNavPace(label = 'sky') {
  const waitMs = skyNavWaitMs();
  if (waitMs <= 0) return 0;
  console.log(
    `[flight-scraper] ${label} nav pace — waiting ${waitMs}ms (minInterval=${skyMinNavIntervalMs()}ms)`,
  );
  await new Promise((r) => setTimeout(r, waitMs));
  return waitMs;
}

/** Normalize Sky results path for compare (drop query/hash, trailing slash). */
function skyResultsPathKey(href) {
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
}

/**
 * True when the open tab already has the target dated Sky results path.
 * Skipping goto avoids mid-scrape PX re-arm on an otherwise healthy listing.
 */
function skyTabMatchesSearch(pageUrl, targetUrl) {
  const a = skyResultsPathKey(pageUrl);
  const b = skyResultsPathKey(targetUrl);
  if (!a || !b) return false;
  if (/captcha-v2|sttc\/px|px-cloud/i.test(a) || /captcha-v2|sttc\/px|px-cloud/i.test(b)) {
    return false;
  }
  if (!/\/transport\/(?:vols|flights|fluege|voli|vuelos|vluchten|voos)\//i.test(a)) {
    return false;
  }
  return a === b;
}

module.exports = {
  skyMinNavIntervalMs,
  skyLastNavPath,
  loadLastSkyNavAt,
  noteSkyNavigation,
  skyNavWaitMs,
  waitForSkyNavPace,
  skyResultsPathKey,
  skyTabMatchesSearch,
};
