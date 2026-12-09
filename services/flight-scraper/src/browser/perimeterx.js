'use strict';

const fs = require('fs');
const { pageLooksBlocked, getBlockState, urlIsCaptchaHardWall } = require('./botWall');

function pxHoldMs() {
  return Math.min(Math.max(Number(process.env.SCRAPER_PX_HOLD_MS || 7200) || 7200, 3000), 16_000);
}

function x11HoldEnabled() {
  return String(process.env.SCRAPER_PX_X11_REPLAY || '').trim() === '1';
}

function readWallClearedGen() {
  try {
    const { wallClearedGenPath } = require('./skyGovernor');
    const raw = fs.readFileSync(wallClearedGenPath(), 'utf8').trim().split(/\s+/)[0];
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * When CDP auto-hold is off but X11 Hold watch is on, wait for the headed
 * Press&Hold to clear captcha-v2 instead of failing the search in ~4s.
 * Ron sess_dng9vexwmbe2: Hold PASS ~40s after wall, but scrape already returned blocked.
 */
async function waitForX11HoldClear(page, opts = {}) {
  if (!x11HoldEnabled()) {
    return { cleared: false, reason: 'x11_hold_off' };
  }
  const timeoutMs = Math.min(
    Math.max(Number(opts.timeoutMs || 120_000) || 120_000, 15_000),
    180_000,
  );
  const genBefore = Number(opts.genBefore || readWallClearedGen()) || 0;
  const deadline = Date.now() + timeoutMs;
  console.log(
    `[flight-scraper] sky PX waiting for X11 Hold clear timeoutMs=${timeoutMs} genBefore=${genBefore}`,
  );
  try {
    await page.bringToFront();
  } catch {
    /* ignore */
  }
  while (Date.now() < deadline) {
    let url = '';
    try {
      url = page.url();
    } catch {
      url = '';
    }
    if (url && !urlIsCaptchaHardWall(url)) {
      return { cleared: true, reason: 'left_captcha', url: String(url).slice(0, 160) };
    }
    const gen = readWallClearedGen();
    if (gen > genBefore) {
      // Hold script stamps gen then navigates; give the tab a beat.
      await new Promise((r) => setTimeout(r, 1500));
      try {
        url = page.url();
      } catch {
        url = '';
      }
      if (url && !urlIsCaptchaHardWall(url)) {
        return { cleared: true, reason: 'wall_cleared_gen', url: String(url).slice(0, 160), gen };
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return { cleared: false, reason: 'timeout', timeoutMs };
}

/**
 * Sticky Flight Chrome: default 0 — no Press&Hold automation.
 * Leave captcha-v2 on the headed profile for human VNC.
 * SCRAPER_SKY_FRESH_TAB=1 (debug) still defaults to 6 auto attempts.
 * Explicit SCRAPER_PX_SOLVE_ATTEMPTS=0 disables hold even in fresh-tab mode.
 */
function pxSolveAttempts() {
  const raw = process.env.SCRAPER_PX_SOLVE_ATTEMPTS;
  if (raw === undefined || raw === '') {
    return process.env.SCRAPER_SKY_FRESH_TAB === '1' ? 6 : 0;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, 10);
}

async function pressHoldAt(page, x, y, holdMs) {
  const jx = (Math.random() - 0.5) * 8;
  const jy = (Math.random() - 0.5) * 6;
  const tx = x + jx;
  const ty = y + jy;
  await page.mouse.move(tx - 6, ty - 3, { steps: 4 }).catch(() => {});
  await page.waitForTimeout(60 + Math.floor(Math.random() * 80));
  await page.mouse.move(tx, ty, { steps: 3 });
  await page.waitForTimeout(120 + Math.floor(Math.random() * 180));
  await page.mouse.down();
  await page.waitForTimeout(holdMs);
  await page.mouse.up();
  await page.waitForTimeout(900 + Math.floor(Math.random() * 700));
}

async function pressHoldInBox(page, box, holdMs = pxHoldMs()) {
  const points = [
    [0.5, 0.5],
    [0.45, 0.55],
    [0.55, 0.48],
    [0.5, Math.min(0.7, 280 / Math.max(box.height, 1))],
  ];
  for (const [fx, fy] of points) {
    const x = box.x + box.width * fx;
    const y = box.y + Math.min(box.height * fy, box.height - 4);
    await pressHoldAt(page, x, y, holdMs);
    if (!(await pageLooksBlocked(page)) && !urlIsCaptchaHardWall(page.url())) {
      return true;
    }
  }
  return false;
}

async function collectHoldTargets(page) {
  const selectors = [
    '#px-captcha',
    '#px-captcha-wrapper',
    '[id*="px-captcha"]',
    'iframe[src*="captcha"]',
    'iframe[title*="captcha" i]',
    'button:has-text("Appuyer")',
    'button:has-text("maintenir")',
    'button:has-text("Press & Hold")',
    'button:has-text("Press and Hold")',
    'button:has-text("Press")',
    'button:has-text("hold")',
    '[class*="captcha"]',
  ];
  const boxes = [];
  const seen = new Set();
  const push = (box) => {
    if (!box || box.width < 24 || box.height < 24) return;
    const key = `${Math.round(box.x)}|${Math.round(box.y)}|${Math.round(box.width)}`;
    if (seen.has(key)) return;
    seen.add(key);
    boxes.push(box);
  };

  for (const frame of [page, ...page.frames()]) {
    for (const sel of selectors) {
      try {
        const loc = frame.locator(sel).first();
        const box = await loc.boundingBox({ timeout: 800 });
        push(box);
      } catch {
        /* next */
      }
    }
  }

  // Viewport-center fallback — PX often paints a large invisible hit area.
  try {
    const vp = page.viewportSize() || { width: 1400, height: 900 };
    push({ x: vp.width * 0.25, y: vp.height * 0.25, width: vp.width * 0.5, height: Math.min(420, vp.height * 0.45) });
  } catch {
    /* ignore */
  }
  return boxes;
}

async function pxCleared(page) {
  const state = await getBlockState(page);
  if (state.hard) return false;
  if (state.soft) return false;
  return true;
}

/**
 * Best-effort PerimeterX "Press & Hold" on headed Chrome (CDP).
 * Returns true when the hard/soft challenge is gone.
 */
async function trySolvePerimeterX(page) {
  const state = await getBlockState(page);
  if (!state.blocked && !urlIsCaptchaHardWall(page.url())) {
    return false;
  }

  const attempts = pxSolveAttempts();
  if (attempts <= 0) {
    // Sticky prod: do not mouse-spam Press&Hold — bring captcha front for VNC.
    try {
      await page.bringToFront();
    } catch {
      /* ignore */
    }
    console.log(
      '[flight-scraper] PX CDP auto-hold disabled (SCRAPER_PX_SOLVE_ATTEMPTS=0) — captcha left for VNC / opt-in X11 replay',
    );
    return false;
  }
  for (let attempt = 0; attempt < attempts; attempt++) {
    const holdMs = pxHoldMs() + attempt * 400;
    const targets = await collectHoldTargets(page);
    for (const box of targets) {
      try {
        const ok = await pressHoldInBox(page, box, holdMs);
        if (ok || (await pxCleared(page))) {
          console.log(`[flight-scraper] PX hold cleared attempt=${attempt + 1}`);
          return true;
        }
      } catch {
        /* try next box */
      }
    }
    // Full-viewport hold as last resort this attempt.
    try {
      const vp = page.viewportSize() || { width: 1400, height: 900 };
      await pressHoldAt(page, vp.width * 0.5, Math.min(360, vp.height * 0.42), holdMs);
      if (await pxCleared(page)) {
        console.log(`[flight-scraper] PX viewport hold cleared attempt=${attempt + 1}`);
        return true;
      }
    } catch {
      /* continue */
    }
    await page.waitForTimeout(500 + attempt * 200);
  }
  return pxCleared(page);
}

/**
 * Soft overlay on a results URL: try hold, then continue if tickets are scrapable.
 * Returns { cleared, hasCards } so callers can scrape DOM instead of aborting.
 */
async function recoverSkyCaptcha(page, { hasCards } = {}) {
  const before = await getBlockState(page);
  if (!before.blocked && !urlIsCaptchaHardWall(before.url)) {
    return { cleared: true, hasCards: !!(await hasCards?.()), soft: false, hard: false };
  }
  const solved = await trySolvePerimeterX(page);
  const after = await getBlockState(page);
  const cards = !!(await hasCards?.());
  return {
    cleared: solved || (!after.hard && !after.soft),
    hasCards: cards,
    soft: after.soft,
    hard: after.hard,
    // Usable when we left the hard captcha page or cards are visible under/after overlay.
    usable: (!after.hard && cards) || (urlIsCaptchaHardWall(before.url) === false && cards),
  };
}

module.exports = {
  trySolvePerimeterX,
  recoverSkyCaptcha,
  pxHoldMs,
  pxSolveAttempts,
  getBlockState,
  x11HoldEnabled,
  readWallClearedGen,
  waitForX11HoldClear,
};
