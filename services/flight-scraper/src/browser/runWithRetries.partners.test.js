'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runWithRetries } = require('./session');

test('runWithRetries preserves partners from booking resolve runners', async () => {
  const out = await runWithRetries({ sessionRetries: 1 }, 'skyscanner-resolve', async () => ({
    partners: [{ url: 'https://www.austrian.com/checkout', provider: 'austrian.com', price: 286 }],
  }));
  assert.equal(out.error, undefined);
  assert.equal(out.partners.length, 1);
  assert.match(out.partners[0].url, /austrian\.com/);
});

test('runWithRetries still returns offers for search scrapes', async () => {
  const out = await runWithRetries({ sessionRetries: 1 }, 'skyscanner', async () => ({
    offers: [{ id: 'o1', price: 100 }],
  }));
  assert.equal(out.error, undefined);
  assert.equal(out.offers.length, 1);
});
