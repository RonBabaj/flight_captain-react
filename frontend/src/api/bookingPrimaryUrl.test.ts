import assert from 'node:assert/strict';
import {
  isPartnerCheckoutOffer,
  pickPrimaryBookingUrl,
  type BookingResolveResponse,
  type PublicBookingOffer,
} from './booking';

const partner: PublicBookingOffer = {
  provider: 'Trip.com',
  domain: 'trip.com',
  url: 'https://www.trip.com/flights/showfarefirst/?dcity=TLV&acity=VIE',
  urlType: 'exact_booking_deeplink',
  price: 720,
  currency: 'EUR',
  matchConfidence: 100,
  priceLabel: 'cheapest_ota',
  checkedAt: new Date().toISOString(),
};

const skyDeeplink: PublicBookingOffer = {
  provider: 'skyscanner.net',
  domain: 'skyscanner.net',
  url: 'https://www.skyscanner.net/transport_deeplink/4.0/FR/fr/EUR/air/os?itinerary=tlv-vie',
  urlType: 'exact_booking_deeplink',
  price: 312,
  currency: 'EUR',
  matchConfidence: 100,
  priceLabel: 'cheapest_ota',
  checkedAt: new Date().toISOString(),
};

const austrianPrefill: PublicBookingOffer = {
  provider: 'austrian.com',
  domain: 'austrian.com',
  url: 'https://www.austrian.com/us/en/flightbooking?origin1=TLV&destination1=VIE&departuredate1=2026-12-19&adults=1',
  urlType: 'exact_booking_deeplink',
  matchConfidence: 0,
  priceLabel: 'airline_direct_prefill',
  checkedAt: new Date().toISOString(),
};

assert.equal(isPartnerCheckoutOffer(partner), true);
assert.equal(isPartnerCheckoutOffer(skyDeeplink), true);
assert.equal(isPartnerCheckoutOffer(austrianPrefill), false);

const dual: BookingResolveResponse = {
  found: true,
  status: 'verified',
  offer: austrianPrefill,
  cheapestOta: skyDeeplink,
  airlineDirect: austrianPrefill,
};
assert.equal(pickPrimaryBookingUrl(dual), skyDeeplink.url);

const airlineOnly: BookingResolveResponse = {
  found: true,
  status: 'verified',
  offer: austrianPrefill,
  airlineDirect: austrianPrefill,
};
assert.equal(pickPrimaryBookingUrl(airlineOnly), austrianPrefill.url);

const partnerOnly: BookingResolveResponse = {
  found: true,
  status: 'verified',
  offer: partner,
  cheapestOta: partner,
};
assert.equal(pickPrimaryBookingUrl(partnerOnly), partner.url);

const skyResults: BookingResolveResponse = {
  found: true,
  status: 'verified',
  offer: {
    ...skyDeeplink,
    url: 'https://www.skyscanner.net/transport/flights/tlv/vie/261219/',
    priceLabel: 'search_prefill',
  },
};
assert.equal(pickPrimaryBookingUrl(skyResults), null);

console.log('bookingPrimaryUrl.test.ts: ok');
