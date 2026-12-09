'use strict';

/**
 * Fixed per-search Sky workflow (Ron 2026-12-09): not a session wipe.
 *
 * Sticky Chrome profile / cookies stay. Every live search must follow the same
 * guarded sequence so leftover listings, keepalive collisions, and mid-search
 * Hold/restart are visible deviations instead of silent PX re-arms.
 *
 * Routine:
 *   PRE  — CDP lock held; prune junk; no hard wall; close mismatched listings;
 *          governor pacing OK; pick matching listing OR clean home (never blank).
 *   STEPS — reuse listing in place OR soft-touch home → deep-link → scrape.
 *   POST — close dated listing tabs; ensure bare home; stamps; write trace.
 */

const fs = require('fs');
const path = require('path');

/** Canonical step names — identical order on every successful search. */
const ROUTINE_STEPS = Object.freeze([
  'pre_prune',
  'pre_no_wall',
  'pre_close_stale_listings',
  'pre_pick_tab',
  'pre_governor_or_reuse',
  'step_nav_or_reuse',
  'step_scrape',
  'post_close_listings',
  'post_ensure_home',
  'post_stamps',
]);

let currentTrace = null;

function stateDir() {
  return process.env.SCRAPER_STATE_DIR || '/var/lib/flight-scraper';
}

function beginSkySearchTrace(meta = {}) {
  const id = `skytrace_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  currentTrace = {
    id,
    startedAt: new Date().toISOString(),
    routine: ROUTINE_STEPS.slice(),
    meta: {
      origin: meta.origin || '',
      destination: meta.destination || '',
      departDate: meta.departDate || '',
      returnDate: meta.returnDate || '',
      targetUrl: String(meta.targetUrl || '').slice(0, 160),
      sessionId: meta.sessionId || '',
    },
    steps: [],
    deviations: [],
    tabSnapshotStart: meta.tabSnapshotStart || [],
    tabSnapshotEnd: [],
    endedAt: null,
    ok: null,
    offers: null,
    emptyReason: null,
  };
  console.log(
    `[flight-scraper] sky routine begin id=${id} target=${currentTrace.meta.targetUrl.slice(0, 100)}`,
  );
  return currentTrace;
}

function getSkySearchTrace() {
  return currentTrace;
}

function skyRoutineStep(name, status, detail = {}) {
  const entry = {
    name: String(name),
    status: String(status),
    at: new Date().toISOString(),
  };
  for (const [k, v] of Object.entries(detail || {})) {
    if (v === undefined) continue;
    entry[k] = typeof v === 'string' ? v.slice(0, 240) : v;
  }
  if (currentTrace) {
    currentTrace.steps.push(entry);
    if (status === 'deviate' || status === 'fail' || status === 'skip_unexpected') {
      currentTrace.deviations.push(entry);
    }
  }
  const bits = Object.entries(detail || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .slice(0, 6)
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v.slice(0, 80) : JSON.stringify(v)}`)
    .join(' ');
  console.log(
    `[flight-scraper] sky routine step=${name} status=${status}${bits ? ` ${bits}` : ''}`,
  );
  return entry;
}

function endSkySearchTrace(ok, extra = {}) {
  const trace = currentTrace;
  if (!trace) return null;
  trace.endedAt = new Date().toISOString();
  trace.ok = !!ok;
  if (extra.offers != null) trace.offers = extra.offers;
  if (extra.emptyReason) trace.emptyReason = extra.emptyReason;
  if (extra.tabSnapshotEnd) trace.tabSnapshotEnd = extra.tabSnapshotEnd;
  if (extra.error) trace.error = String(extra.error).slice(0, 200);

  // Deviation: step order/names don't match the fixed routine when ok.
  const names = trace.steps.map((s) => s.name);
  const expectedPresent = ROUTINE_STEPS.filter((n) =>
    // governor step may be skipped when reuse-listing (no nav)
    n !== 'pre_governor_or_reuse' || names.includes(n),
  );
  for (const expected of expectedPresent) {
    if (!names.includes(expected)) {
      const miss = {
        name: expected,
        status: 'deviate',
        at: new Date().toISOString(),
        reason: 'missing_step',
      };
      trace.deviations.push(miss);
    }
  }

  try {
    const dir = path.join(stateDir(), 'sky-search-traces');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${trace.id}.json`);
    fs.writeFileSync(file, `${JSON.stringify(trace, null, 2)}\n`);
    fs.writeFileSync(
      path.join(stateDir(), 'sky-search-trace-latest.json'),
      `${JSON.stringify(trace, null, 2)}\n`,
    );
    console.log(
      `[flight-scraper] sky routine end id=${trace.id} ok=${trace.ok ? 1 : 0} deviations=${trace.deviations.length} offers=${trace.offers ?? '?'} file=${file}`,
    );
  } catch (err) {
    console.log(
      `[flight-scraper] sky routine trace write failed: ${String(err.message || err).slice(0, 120)}`,
    );
  }
  currentTrace = null;
  return trace;
}

function snapshotSkyTabs(context) {
  if (!context) return [];
  const out = [];
  for (const p of context.pages()) {
    try {
      out.push(String(p.url() || '').slice(0, 160));
    } catch {
      out.push('<dead>');
    }
  }
  return out;
}

/**
 * Close dated Sky listing tabs that do not match targetUrl.
 * Never touches captcha-v2 (VNC Hold) or bare home. Sticky profile untouched.
 */
async function closeMismatchedSkyListings(context, targetUrl) {
  const { isHealthySkyResultsUrl, isCaptchaHardUrl, keepCaptchaTabsForVnc } = require('./session');
  const { skyTabMatchesSearch } = require('./skyPace');
  const keepCaptcha = keepCaptchaTabsForVnc();
  const target = String(targetUrl || '');
  let closed = 0;
  const kept = [];
  if (!context) {
    return { closed: 0, kept };
  }
  for (const p of context.pages()) {
    let url = '';
    try {
      url = p.url();
    } catch {
      continue;
    }
    if (keepCaptcha && isCaptchaHardUrl(url)) {
      kept.push(url.slice(0, 120));
      continue;
    }
    if (!isHealthySkyResultsUrl(url)) continue;
    if (target && skyTabMatchesSearch(url, target)) {
      kept.push(url.slice(0, 120));
      continue;
    }
    try {
      await p.close();
      closed += 1;
      skyRoutineStep('pre_close_stale_listings', 'ok', {
        action: 'closed_mismatch',
        url: url.slice(0, 120),
      });
    } catch (err) {
      skyRoutineStep('pre_close_stale_listings', 'deviate', {
        action: 'close_failed',
        url: url.slice(0, 80),
        err: String(err.message || err).slice(0, 80),
      });
    }
  }
  if (closed === 0) {
    skyRoutineStep('pre_close_stale_listings', 'ok', {
      action: 'none',
      kept: kept.length,
    });
  }
  return { closed, kept };
}

/**
 * After a live search (not booking preferReuse): drop dated listings so the next
 * search always starts from clean home — the sess_dng… PX path was home deep-link
 * while stale TLV/VIE listing tabs were still open.
 */
async function closeAllSkyListingTabs(context, opts = {}) {
  const { isHealthySkyResultsUrl, isCaptchaHardUrl, keepCaptchaTabsForVnc } = require('./session');
  const keepCaptcha = keepCaptchaTabsForVnc();
  const except = opts.exceptPage || null;
  let closed = 0;
  if (!context) return { closed: 0 };
  for (const p of context.pages()) {
    if (except && p === except) continue;
    let url = '';
    try {
      url = p.url();
    } catch {
      continue;
    }
    if (keepCaptcha && isCaptchaHardUrl(url)) continue;
    if (!isHealthySkyResultsUrl(url)) continue;
    try {
      await p.close();
      closed += 1;
    } catch {
      /* ignore */
    }
  }
  skyRoutineStep('post_close_listings', closed >= 0 ? 'ok' : 'fail', { closed });
  return { closed };
}

/**
 * Search-scrape postcondition: no leftover listings + bare home present.
 * Booking resolve (preferReuse) keeps the matching listing and skips this.
 */
async function restoreSkySearchPostconditions(context, opts = {}) {
  const preferReuse = !!opts.preferReuse;
  if (preferReuse) {
    skyRoutineStep('post_close_listings', 'ok', { action: 'skipped_preferReuse' });
    skyRoutineStep('post_ensure_home', 'ok', { action: 'skipped_preferReuse' });
    skyRoutineStep('post_stamps', 'ok', { action: 'skipped_preferReuse' });
    return { ok: true, preferReuse: true };
  }

  await closeAllSkyListingTabs(context);

  let homeResult = { ok: false, reason: 'skipped' };
  try {
    const { ensureSkyHomeAfterScrape, noteSkyHomeTouched } = require('./skyHomeKeepalive');
    await ensureSkyHomeAfterScrape(context);
    homeResult = { ok: true, reason: 'ensured' };
    try {
      noteSkyHomeTouched();
    } catch {
      /* optional */
    }
    skyRoutineStep('post_ensure_home', 'ok', homeResult);
  } catch (err) {
    skyRoutineStep('post_ensure_home', 'fail', {
      err: String(err.message || err).slice(0, 100),
    });
  }

  skyRoutineStep('post_stamps', 'ok', {
    homeTouched: 1,
    at: new Date().toISOString(),
  });
  return { ok: !!homeResult.ok, preferReuse: false };
}

module.exports = {
  ROUTINE_STEPS,
  beginSkySearchTrace,
  getSkySearchTrace,
  skyRoutineStep,
  endSkySearchTrace,
  snapshotSkyTabs,
  closeMismatchedSkyListings,
  closeAllSkyListingTabs,
  restoreSkySearchPostconditions,
};
