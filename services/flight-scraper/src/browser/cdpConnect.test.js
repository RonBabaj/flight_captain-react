'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  connectOverCdp,
  connectOverCdpOnce,
  probeCdpHttp,
  isHangLikeError,
  backoffMs,
} = require('./cdpConnect');

test('isHangLikeError matches hard-timeout and probe failures', () => {
  assert.equal(isHangLikeError(new Error('connectOverCDP hard-timeout after 23000ms')), true);
  assert.equal(isHangLikeError(new Error('CDP probe failed: timeout 4000ms')), true);
  assert.equal(isHangLikeError(new Error('Target closed')), false);
});

test('backoffMs doubles then caps', () => {
  assert.equal(backoffMs(0), 1000);
  assert.equal(backoffMs(1), 2000);
  assert.equal(backoffMs(2), 4000);
  assert.equal(backoffMs(3), 8000);
  assert.equal(backoffMs(4), 8000);
});

test('probeCdpHttp succeeds on json/version', async () => {
  const body = await probeCdpHttp('http://cdp.test:9224', {
    timeoutMs: 1000,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ webSocketDebuggerUrl: 'ws://cdp.test:9224/devtools/browser/x' }),
    }),
  });
  assert.equal(body.webSocketDebuggerUrl.includes('devtools'), true);
});

test('probeCdpHttp fails on non-ok', async () => {
  await assert.rejects(
    () =>
      probeCdpHttp('http://cdp.test:9224', {
        fetchImpl: async () => ({ ok: false, status: 502 }),
      }),
    /probe failed: HTTP 502/,
  );
});

test('connectOverCdpOnce hard-timeout when connect never resolves', async () => {
  const chromium = {};
  await assert.rejects(
    () =>
      connectOverCdpOnce(chromium, 'http://cdp.test:9224', {
        timeoutMs: 50,
        hardSlackMs: 20,
        connectFn: () => new Promise(() => {}),
      }),
    /hard-timeout/,
  );
});

test('connectOverCdp retries with backoff then heals', async () => {
  const sleeps = [];
  const heals = [];
  let calls = 0;
  await assert.rejects(
    () =>
      connectOverCdp({}, 'http://cdp.test:9224', {
        retries: 3,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        requestHeal: (r) => heals.push(r),
        probe: async () => ({ ok: true }),
        connectFn: async () => {
          calls += 1;
          throw new Error('connectOverCDP hard-timeout after 50ms');
        },
        timeoutMs: 50,
        hardSlackMs: 10,
      }),
    /hard-timeout/,
  );
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [1000, 2000]);
  assert.ok(heals.length >= 1);
  assert.match(heals[heals.length - 1], /connect_hang exhausted/);
});

test('connectOverCdp succeeds on later attempt', async () => {
  let calls = 0;
  const browser = { ok: true };
  const result = await connectOverCdp({}, 'http://cdp.test:9224', {
    retries: 3,
    sleep: async () => {},
    requestHeal: () => {
      throw new Error('should not heal on success');
    },
    probe: async () => ({ ok: true }),
    connectFn: async () => {
      calls += 1;
      if (calls < 2) throw new Error('ECONNRESET');
      return browser;
    },
    timeoutMs: 50,
    hardSlackMs: 10,
  });
  assert.equal(result, browser);
  assert.equal(calls, 2);
});
