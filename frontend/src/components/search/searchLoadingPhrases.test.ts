/**
 * Run: npx --yes tsx src/components/search/searchLoadingPhrases.test.ts
 */
import assert from 'node:assert/strict';
import {
  joinSourceNames,
  pickSearchStatusPhrase,
  resolveOtaSourceIds,
  resolveSearchSourceIds,
  SEARCH_PROVIDER_PHRASES,
} from './searchLoadingPhrases';

assert.match(
  pickSearchStatusPhrase('en', { providersDone: 0, providersTotal: 2, phase: 'searching' }, [], false, 0),
  /Google Flights, Kiwi & World Airfares in parallel/i,
);
assert.doesNotMatch(
  pickSearchStatusPhrase('en', { providersDone: 0, providersTotal: 2, phase: 'searching' }, [], false, 0),
  /Skyscanner/i,
);

assert.match(
  pickSearchStatusPhrase('he', { providersDone: 0, providersTotal: 2, phase: 'searching' }, [], false, 0),
  /Google Flights, Kiwi ו-World Airfares/,
);
assert.match(
  pickSearchStatusPhrase('ru', { providersDone: 0, providersTotal: 2, phase: 'searching' }, [], false, 0),
  /Google Flights, Kiwi и World Airfares/,
);

assert.match(
  pickSearchStatusPhrase('en', { providersDone: 1, providersTotal: 2, phase: 'searching' }, [
    { provider: 'googleflights2', durationMs: 1000, results: 40 },
  ], false, 0),
  /Still checking Kiwi & World Airfares/i,
);
assert.doesNotMatch(
  pickSearchStatusPhrase('en', { providersDone: 1, providersTotal: 2, phase: 'searching' }, [
    { provider: 'googleflights2', durationMs: 1000, results: 40 },
  ], false, 0),
  /Skyscanner/i,
);

// If live siteStats are known (e.g. opt-in Sky), include them in the name list.
assert.deepEqual(
  resolveOtaSourceIds([
    {
      provider: 'multisite',
      durationMs: 10,
      results: 0,
      siteStats: [
        { provider: 'kiwi', results: 0 },
        { provider: 'worldairfares', results: 0 },
        { provider: 'skyscanner', results: 0 },
      ],
    },
  ]),
  ['kiwi', 'worldairfares', 'skyscanner'],
);
assert.match(
  pickSearchStatusPhrase('en', { providersDone: 0, providersTotal: 2, phase: 'searching' }, [
    {
      provider: 'multisite',
      durationMs: 0,
      results: 0,
      siteStats: [
        { provider: 'kiwi', results: 0 },
        { provider: 'skyscanner', results: 0 },
      ],
    },
  ], false, 0),
  /Searching Google Flights, Kiwi & Skyscanner in parallel/i,
);

assert.equal(
  pickSearchStatusPhrase('en', { providersDone: 2, providersTotal: 2, phase: 'finalizing' }, [], true, 0),
  'Almost done…',
);

assert.deepEqual(resolveOtaSourceIds(null), ['kiwi', 'worldairfares']);
assert.deepEqual(resolveSearchSourceIds(null), ['googleflights2', 'kiwi', 'worldairfares']);
assert.equal(joinSourceNames(['Kiwi', 'World Airfares'], 'en'), 'Kiwi & World Airfares');
assert.equal(joinSourceNames(['Kiwi', 'World Airfares'], 'he'), 'Kiwi ו-World Airfares');
assert.equal(joinSourceNames(['Kiwi', 'World Airfares'], 'ru'), 'Kiwi и World Airfares');

for (const lang of ['en', 'he', 'ru'] as const) {
  assert.doesNotMatch(SEARCH_PROVIDER_PHRASES[lang].parallel, /Skyscanner/i);
  assert.doesNotMatch(SEARCH_PROVIDER_PHRASES[lang].gf2, /Skyscanner/i);
}

console.log('searchLoadingPhrases.test.ts OK');
