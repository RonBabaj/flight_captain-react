'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('x11HoldEnabled reads SCRAPER_PX_X11_REPLAY', () => {
  const prev = process.env.SCRAPER_PX_X11_REPLAY;
  try {
    delete process.env.SCRAPER_PX_X11_REPLAY;
    const { x11HoldEnabled } = require('./perimeterx');
    assert.equal(x11HoldEnabled(), false);
    process.env.SCRAPER_PX_X11_REPLAY = '1';
    // re-require not needed — function reads env each call
    assert.equal(x11HoldEnabled(), true);
  } finally {
    if (prev === undefined) delete process.env.SCRAPER_PX_X11_REPLAY;
    else process.env.SCRAPER_PX_X11_REPLAY = prev;
  }
});

test('waitForX11HoldClear returns left_captcha when page leaves wall', async () => {
  const prev = process.env.SCRAPER_PX_X11_REPLAY;
  process.env.SCRAPER_PX_X11_REPLAY = '1';
  try {
    const { waitForX11HoldClear } = require('./perimeterx');
    let n = 0;
    const page = {
      async bringToFront() {},
      url() {
        n += 1;
        return n < 2
          ? 'https://www.skyscanner.fr/sttc/px/captcha-v2/index.html?url=Lw=='
          : 'https://www.skyscanner.fr/';
      },
    };
    const out = await waitForX11HoldClear(page, { timeoutMs: 8000, genBefore: 0 });
    assert.equal(out.cleared, true);
    assert.equal(out.reason, 'left_captcha');
  } finally {
    if (prev === undefined) delete process.env.SCRAPER_PX_X11_REPLAY;
    else process.env.SCRAPER_PX_X11_REPLAY = prev;
  }
});

test('long-idle threshold defaults to 15m and classifies Ron idle', () => {
  const longIdleMs = Math.min(
    Math.max(Number(process.env.SCRAPER_SKY_LONG_IDLE_MS || 900_000) || 900_000, 300_000),
    3_600_000,
  );
  assert.equal(longIdleMs, 900_000);
  const ronIdleMs = 2_160_903;
  assert.equal(ronIdleMs >= longIdleMs, true, 'Ron 36m idle must trigger long-idle rewarm');
  assert.equal(600_000 >= longIdleMs, false, '10m idle stays short rewarm');
});
