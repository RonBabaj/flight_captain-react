'use strict';

const assert = require('assert');
const { softChallengeVisible } = require('../src/sites/kiwiChallenge');

assert.strictEqual(softChallengeVisible({ text: 'Verifying your browser' }), true);
assert.strictEqual(
  softChallengeVisible({
    text: 'Tel Aviv to Vienna',
    frames: [{ src: 'https://kiwi.com/_fs-ch.js', visible: false }],
  }),
  false,
);
assert.strictEqual(
  softChallengeVisible({
    text: 'results',
    frames: [{ src: 'https://x/_fs-ch/x', visible: true }],
  }),
  true,
);
assert.strictEqual(softChallengeVisible({ text: 'Loading price alerts' }), false);
console.log('test-kiwi-challenge ok');
