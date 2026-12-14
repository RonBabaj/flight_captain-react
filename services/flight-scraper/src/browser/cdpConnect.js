'use strict';

const { requestCdpHeal } = require('./cdpHeal');

/**
 * Robust Playwright connectOverCDP:
 * - HTTP /json/version probe before WS
 * - Playwright timeout + hard Promise.race (Playwright can hang after WS open)
 * - exponential backoff retries
 * - heal request on hang / exhausted retries (watchdog soft-heals gateway or
 *   force-restarts on repeated connect_hang while HTTP looks healthy)
 */

function cdpConnectRetries() {
  return Math.min(Math.max(Number(process.env.SCRAPER_CDP_CONNECT_RETRIES || 4) || 4, 1), 8);
}

function cdpConnectTimeoutMs() {
  // Default 60s: Docker→socat→Chrome WS often takes ~15–25s on the VPS; the old
  // 20s Playwright default timed out after the HTTP probe succeeded.
  return Math.min(
    Math.max(Number(process.env.SCRAPER_CDP_CONNECT_TIMEOUT_MS || 60_000) || 60_000, 5_000),
    120_000,
  );
}

function cdpConnectHardSlackMs() {
  return Math.min(
    Math.max(Number(process.env.SCRAPER_CDP_CONNECT_HARD_SLACK_MS || 3_000) || 3_000, 500),
    15_000,
  );
}

function isHangLikeError(err) {
  const msg = String(err?.message || err || '');
  return /hard-timeout|connect_hang|probe failed|ECONNREFUSED|ECONNRESET|Timeout|timed out/i.test(
    msg,
  );
}

async function probeCdpHttp(cdpUrl, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 4_000;
  if (typeof fetchImpl !== 'function') {
    throw new Error('CDP probe failed: fetch unavailable');
  }
  const base = String(cdpUrl || '').replace(/\/$/, '');
  if (!base) throw new Error('CDP probe failed: empty url');
  const url = `${base}/json/version`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal });
    if (!res || !res.ok) {
      throw new Error(`CDP probe failed: HTTP ${res?.status || 0}`);
    }
    const body = typeof res.json === 'function' ? await res.json() : null;
    if (!body || typeof body !== 'object') {
      throw new Error('CDP probe failed: bad json');
    }
    return body;
  } catch (err) {
    const msg = String(err?.message || err);
    if (/abort/i.test(msg)) {
      throw new Error(`CDP probe failed: timeout ${timeoutMs}ms`);
    }
    if (/CDP probe failed/.test(msg)) throw err;
    throw new Error(`CDP probe failed: ${msg.slice(0, 120)}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Single connect attempt with a hard wall-clock deadline. Playwright's own
 * timeout sometimes never fires after the WS handshake succeeds but the
 * browser target never answers Target.getTargets (wedged Chrome / dual client).
 */
async function connectOverCdpOnce(chromium, cdpUrl, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? cdpConnectTimeoutMs();
  const hardMs = timeoutMs + (opts.hardSlackMs ?? cdpConnectHardSlackMs());
  const connect =
    opts.connectFn ||
    ((url, connectOpts) => chromium.connectOverCDP(url, connectOpts));

  let hardTimer;
  try {
    return await Promise.race([
      connect(cdpUrl, { timeout: timeoutMs }),
      new Promise((_, reject) => {
        hardTimer = setTimeout(() => {
          reject(new Error(`connectOverCDP hard-timeout after ${hardMs}ms`));
        }, hardMs);
      }),
    ]);
  } finally {
    if (hardTimer) clearTimeout(hardTimer);
  }
}

function backoffMs(attemptIndex) {
  // 1s, 2s, 4s, 8s (capped)
  return Math.min(8_000, 1_000 * 2 ** attemptIndex);
}

async function connectOverCdp(chromium, cdpUrl, opts = {}) {
  const attempts = opts.retries ?? cdpConnectRetries();
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const heal = opts.requestHeal || requestCdpHeal;
  const probe = opts.probe || probeCdpHttp;
  let lastErr;

  for (let i = 0; i < attempts; i++) {
    try {
      await probe(cdpUrl, opts.probeOpts);
      return await connectOverCdpOnce(chromium, cdpUrl, opts);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err);
      console.warn(
        `[flight-scraper] CDP connect attempt ${i + 1}/${attempts} failed: ${msg.slice(0, 140)}`,
      );
      // Ask watchdog mid-loop on hang-like errors so socat/gateway can recover
      // before the next attempt (HTTP-healthy wedges used to be ignored forever).
      if (isHangLikeError(err) && i >= 1) {
        heal(`connect_hang attempt=${i + 1} ${msg.slice(0, 160)}`);
      }
      if (i + 1 < attempts) {
        await sleep(backoffMs(i));
      }
    }
  }

  heal(`connect_hang exhausted ${String(lastErr?.message || lastErr || 'cdp_connect_failed').slice(0, 160)}`);
  throw lastErr || new Error(`CDP connect failed: ${cdpUrl}`);
}

module.exports = {
  cdpConnectRetries,
  cdpConnectTimeoutMs,
  cdpConnectHardSlackMs,
  isHangLikeError,
  probeCdpHttp,
  connectOverCdpOnce,
  connectOverCdp,
  backoffMs,
};
