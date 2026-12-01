'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isPartnerCheckoutURL } = require('./resolvePartners');

test('rejects Skyscanner CDN / telemetry noise', () => {
  assert.equal(
    isPartnerCheckoutURL('https://js.skyscnr.com/sttc/nx/web-platform/banana/static/css/ExploreHotelsCard.css'),
    false,
  );
  assert.equal(isPartnerCheckoutURL('https://eu.ketchcdn.com/web/v3/consent/skyscanner_eu/get'), false);
  assert.equal(isPartnerCheckoutURL('https://ift.px-cloud.net/ns?c=abc'), false);
  assert.equal(isPartnerCheckoutURL('https://www.skyscanner.fr/transport/vols/tlv/vie/261219/'), false);
});

test('accepts real seller checkout-ish URLs', () => {
  assert.equal(isPartnerCheckoutURL('https://www.kiwi.com/en/booking?token=abc'), true);
  assert.equal(isPartnerCheckoutURL('https://www2.esky.com/flights/deeplink/abc123'), true);
  assert.equal(isPartnerCheckoutURL('https://www.expedia.com/Flight-Booking?offerToken=x'), true);
});

test('accepts Skyscanner transport_deeplink with itinerary (booking-stage handoff)', () => {
  assert.equal(
    isPartnerCheckoutURL(
      'https://www.skyscanner.fr/transport_deeplink/4.0/FR/fr/EUR/air/os/flights?itinerary=tlv-vie-xyz',
    ),
    true,
  );
  assert.equal(
    isPartnerCheckoutURL('https://www.skyscanner.fr/transport_deeplink/4.0/FR/fr/EUR/air/os/flights'),
    false,
  );
});

test('rejects bare homepages', () => {
  assert.equal(isPartnerCheckoutURL('https://www.austrian.com/'), false);
  assert.equal(isPartnerCheckoutURL('https://www.austrian.com'), false);
});
