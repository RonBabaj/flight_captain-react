/**
 * Run: npx --yes tsx src/utils/placeSearch.test.ts
 *
 * Regression: typing "VI" (Vienna / VIE prefix) must not auto-resolve to
 * COUNTRY:VI (U.S. Virgin Islands) — that failed sess_dn9o2nrcpd49.
 */
import assert from 'node:assert/strict';
import { placeResultToCode, resolvePlaceQuery, searchPlacesLocal } from './placeSearch';

assert.equal(resolvePlaceQuery('Vienna', 'en'), 'VIE');
assert.equal(resolvePlaceQuery('וינה', 'he'), 'VIE');
assert.equal(resolvePlaceQuery('VIE', 'en'), 'VIE');

// Bare ISO "VI" conflicts with VIE — require explicit autocomplete pick.
assert.equal(resolvePlaceQuery('VI', 'en'), null);
assert.equal(resolvePlaceQuery('vi', 'en'), null);

const viTop = searchPlacesLocal('VI', 6, 'en');
assert.ok(viTop.length >= 2, 'VI should surface Vienna + country');
assert.equal(placeResultToCode(viTop[0]), 'VIE', `expected Vienna first, got ${placeResultToCode(viTop[0])}`);

// Full country name still resolves.
assert.equal(resolvePlaceQuery('U.S. Virgin Islands', 'en'), 'COUNTRY:VI');

// Unambiguous 2-letter country with no IATA prefix conflict still works when possible.
// "AL" (Albania) — check it either resolves to country or null if airports conflict.
const al = resolvePlaceQuery('AL', 'en');
assert.ok(al === 'COUNTRY:AL' || al === null, `AL unexpected: ${al}`);

console.log('placeSearch.test.ts OK');
