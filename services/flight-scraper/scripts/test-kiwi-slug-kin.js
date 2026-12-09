'use strict';

const assert = require('assert');
const { kiwiPlaceSlug } = require('../src/sites/kiwiPlaces');

assert.strictEqual(kiwiPlaceSlug('KIN'), 'kingston-jamaica');
assert.strictEqual(kiwiPlaceSlug('MBJ'), 'montego-bay-jamaica');
assert.strictEqual(kiwiPlaceSlug('TLV'), 'tel-aviv-israel');
assert.strictEqual(kiwiPlaceSlug('CJU'), 'jeju-south-korea');
assert.strictEqual(kiwiPlaceSlug('ICN'), 'seoul-south-korea');
const urlBit = `${kiwiPlaceSlug('TLV')}/${kiwiPlaceSlug('KIN')}`;
assert.ok(urlBit.includes('kingston-jamaica'), urlBit);
assert.ok(
  `${kiwiPlaceSlug('TLV')}/${kiwiPlaceSlug('CJU')}`.includes('jeju-south-korea'),
  'CJU must map to jeju-south-korea (bare cju is empty on Kiwi SPA)',
);

console.log('test-kiwi-slug-kin.js OK');