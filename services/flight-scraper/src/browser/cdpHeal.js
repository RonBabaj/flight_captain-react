'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Ask the host flight-chrome-watchdog to recycle CDP when connectOverCDP fails.
 * Path is a bind-mount shared with the VPS (/var/lib/flight-scraper).
 */
function healRequestPath() {
  return (
    process.env.SCRAPER_CDP_HEAL_REQUEST ||
    process.env.FLIGHT_CDP_HEAL_REQUEST ||
    '/var/lib/flight-scraper/cdp-heal-request'
  );
}

function busyFlagPath() {
  return (
    process.env.SCRAPER_SEARCH_BUSY_FLAG ||
    process.env.FLIGHT_SEARCH_BUSY_FLAG ||
    '/var/lib/flight-scraper/search-busy'
  );
}

function requestCdpHeal(reason = '') {
  const file = healRequestPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      `${new Date().toISOString()} ${String(reason || 'cdp_fail').slice(0, 200)}\n`,
      'utf8',
    );
    console.warn(`[flight-scraper] CDP heal requested reason=${String(reason).slice(0, 120)}`);
  } catch (err) {
    console.warn(
      `[flight-scraper] CDP heal request failed: ${String(err.message || err).slice(0, 120)}`,
    );
  }
}

function setSearchBusyFlag(busy) {
  const file = busyFlagPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (busy) {
      fs.writeFileSync(file, `${Date.now()}\n`, 'utf8');
    } else {
      fs.unlinkSync(file);
    }
  } catch {
    // Host mount may be missing in local/dev — ignore.
  }
}

function chromeRestartedAtPath() {
  return (
    process.env.SCRAPER_CHROME_RESTARTED_AT ||
    process.env.FLIGHT_CHROME_RESTARTED_AT ||
    '/var/lib/flight-scraper/chrome-restarted-at'
  );
}

/**
 * How long after a Chrome restart we treat the session as PX-cold.
 * Default 2m when X11 Hold recovery is enabled (long blackouts are not acceptable —
 * Hold clears the wall). Legacy 15m only when Hold is off.
 */
function coldChromeWindowMs() {
  const holdOn = String(process.env.SCRAPER_PX_X11_REPLAY || '').trim() === '1';
  const fallback = holdOn ? 2 * 60 * 1000 : 15 * 60 * 1000;
  const n = Number(process.env.SCRAPER_CHROME_COLD_MS || process.env.FLIGHT_CHROME_COLD_MS || fallback);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(n, 60 * 60 * 1000);
}

function chromeRestartedAtMs() {
  try {
    const raw = fs.readFileSync(chromeRestartedAtPath(), 'utf8').trim();
    return Date.parse(raw) || Number(raw) || 0;
  } catch {
    return 0;
  }
}

/** True when host watchdog restarted Chrome recently (cold session → PX risk). */
function chromeRecentlyRestarted(withinMs = coldChromeWindowMs()) {
  const ts = chromeRestartedAtMs();
  if (!ts) return false;
  return Date.now() - ts < withinMs;
}

/** Ms until cold window ends (0 when warm). */
function chromeColdRemainingMs(now = Date.now(), withinMs = coldChromeWindowMs()) {
  const ts = chromeRestartedAtMs();
  if (!ts) return 0;
  return Math.max(0, ts + withinMs - now);
}

/**
 * Brief settle after Chrome process restart before CDP goto.
 *
 * Soft-touch dwell does NOT make Playwright goto safe after a process restart —
 * do not stack a long idle-rewarm quarantine. Recovery is X11 Hold (no CDP goto)
 * clearing the wall, then resume. Override with SCRAPER_CHROME_POST_RESTART_SETTLE_MS.
 */
function postRestartQuarantineMs() {
  const raw = process.env.SCRAPER_CHROME_POST_RESTART_SETTLE_MS;
  if (raw != null && String(raw).trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) {
      return Math.min(n, 60 * 60 * 1000);
    }
  }
  // Default: short settle (2m). Legacy long quarantine (cold+rewarm) made Sky
  // black out for ~45–60m after every recycle; Hold recovery needs minutes, not hours.
  return Math.min(2 * 60 * 1000, coldChromeWindowMs());
}

/** Ms until post-restart quarantine ends (0 when clear). */
function chromePostRestartRemainingMs(now = Date.now()) {
  const ts = chromeRestartedAtMs();
  if (!ts) return 0;
  return Math.max(0, ts + postRestartQuarantineMs() - now);
}

module.exports = {
  requestCdpHeal,
  setSearchBusyFlag,
  healRequestPath,
  busyFlagPath,
  chromeRecentlyRestarted,
  chromeRestartedAtPath,
  coldChromeWindowMs,
  chromeRestartedAtMs,
  chromeColdRemainingMs,
  postRestartQuarantineMs,
  chromePostRestartRemainingMs,
};
