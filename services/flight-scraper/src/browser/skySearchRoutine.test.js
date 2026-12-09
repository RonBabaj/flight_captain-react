'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('sky search routine emits identical step names and writes trace', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-routine-'));
  const prev = process.env.SCRAPER_STATE_DIR;
  process.env.SCRAPER_STATE_DIR = dir;
  try {
    const {
      beginSkySearchTrace,
      skyRoutineStep,
      endSkySearchTrace,
      ROUTINE_STEPS,
    } = require('./skySearchRoutine');

    beginSkySearchTrace({
      origin: 'TLV',
      destination: 'VIE',
      targetUrl: 'https://www.skyscanner.fr/transport/vols/tlv/vie/261220/261227/',
    });
    for (const name of ROUTINE_STEPS) {
      skyRoutineStep(name, 'ok', { fixture: 1 });
    }
    const trace = endSkySearchTrace(true, { offers: 10 });
    assert.equal(trace.ok, true);
    assert.equal(trace.deviations.length, 0);
    assert.deepEqual(
      trace.steps.map((s) => s.name),
      ROUTINE_STEPS,
    );
    const latest = JSON.parse(
      fs.readFileSync(path.join(dir, 'sky-search-trace-latest.json'), 'utf8'),
    );
    assert.equal(latest.id, trace.id);
    assert.equal(latest.offers, 10);
  } finally {
    if (prev === undefined) delete process.env.SCRAPER_STATE_DIR;
    else process.env.SCRAPER_STATE_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing routine steps are recorded as deviations', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-routine-'));
  const prev = process.env.SCRAPER_STATE_DIR;
  process.env.SCRAPER_STATE_DIR = dir;
  try {
    const { beginSkySearchTrace, skyRoutineStep, endSkySearchTrace } = require('./skySearchRoutine');
    beginSkySearchTrace({ targetUrl: 'https://www.skyscanner.fr/' });
    skyRoutineStep('pre_prune', 'ok');
    skyRoutineStep('step_scrape', 'fail', { reason: 'perimeterx_wall' });
    const trace = endSkySearchTrace(false, { offers: 0, emptyReason: 'perimeterx_wall' });
    assert.equal(trace.ok, false);
    assert.ok(trace.deviations.some((d) => d.reason === 'missing_step'));
    assert.ok(trace.deviations.some((d) => d.name === 'step_scrape' && d.status === 'fail'));
  } finally {
    if (prev === undefined) delete process.env.SCRAPER_STATE_DIR;
    else process.env.SCRAPER_STATE_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
