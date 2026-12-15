'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  parseMcpOffers,
  mapCabinClass,
  buildSearchArgs,
  extractToolPayload,
  parseSseOrJson,
  parseDurationHours,
  isTransientMcpError,
  formatMcpError,
  VENDOR,
} = require('./worldAirfares');

const fixturePath = path.join(__dirname, 'fixtures', 'world-airfares-tlv-vie.json');
const rtFixturePath = path.join(__dirname, 'fixtures', 'world-airfares-tlv-vie-rt.json');

test('mapCabinClass maps Fly-Fix cabins to World Airfares MCP codes', () => {
  assert.equal(mapCabinClass('ECONOMY'), 'Economy');
  assert.equal(mapCabinClass('premium_economy'), 'PremiumEconomy');
  assert.equal(mapCabinClass('BUSINESS'), 'Business');
  assert.equal(mapCabinClass('FIRST'), 'First');
});

test('buildSearchArgs builds OneWay and RoundTrip legs', () => {
  const ow = buildSearchArgs({
    origin: 'tlv',
    destination: 'vie',
    departureDate: '2027-01-20',
    adults: 1,
    cabinClass: 'ECONOMY',
  });
  assert.equal(ow.tripType, 'OneWay');
  assert.equal(ow.legs.length, 1);
  assert.equal(ow.legs[0].origin, 'TLV');
  assert.equal(ow.legs[0].destination, 'VIE');
  assert.equal(ow.legs[0].departureDate, '2027-01-20');
  assert.equal(ow.cabinClass, 'Economy');

  const rt = buildSearchArgs({
    origin: 'TLV',
    destination: 'VIE',
    departureDate: '2027-01-20',
    returnDate: '2027-01-27',
    adults: 2,
    children: 1,
    cabinClass: 'BUSINESS',
  });
  assert.equal(rt.tripType, 'RoundTrip');
  assert.equal(rt.legs.length, 2);
  assert.equal(rt.legs[1].origin, 'VIE');
  assert.equal(rt.legs[1].destination, 'TLV');
  assert.equal(rt.legs[1].departureDate, '2027-01-27');
  assert.equal(rt.cabinClass, 'Business');
  assert.equal(rt.passengers.adults, 2);
  assert.equal(rt.passengers.children, 1);
});

test('parseDurationHours parses WA duration strings', () => {
  assert.equal(parseDurationHours('3h 55m'), 3 + 55 / 60);
  assert.equal(parseDurationHours('9h 40m'), 9 + 40 / 60);
  assert.equal(parseDurationHours('03 hours 55 minutes'), 3 + 55 / 60);
});

test('parseSseOrJson reads streamable HTTP data lines', () => {
  const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n';
  assert.deepEqual(parseSseOrJson(sse), { jsonrpc: '2.0', id: 1, result: { ok: true } });
});

test('extractToolPayload prefers structuredContent and skips prose text parts', () => {
  const inner = { currency: 'GBP', offers: [], totalResults: 0, searchId: 'search_x' };
  const wrapped = {
    content: [
      { type: 'text', text: 'Found 10 flights from TLV → VIE.' },
      { type: 'text', text: JSON.stringify(inner) },
    ],
    structuredContent: inner,
  };
  assert.deepEqual(extractToolPayload(wrapped), inner);
});

test('parseMcpOffers maps live-shaped fixture to World Airfares booking URLs', () => {
  const payload = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const req = {
    origin: 'TLV',
    destination: 'VIE',
    departureDate: '2027-01-20',
    currency: 'GBP',
  };
  const offers = parseMcpOffers(payload, req);
  assert.ok(offers.length >= 2);
  assert.equal(offers[0].vendorName, VENDOR);
  assert.equal(offers[0].currency, 'GBP');
  assert.ok(offers[0].price > 0);
  assert.match(offers[0].bookingUrl, /^https:\/\/mcp\.worldairfares\.com\/r\//);
  assert.ok(Array.isArray(offers[0].segments));
  assert.equal(offers[0].segments[0].leg, 'outbound');
  assert.equal(offers[0].segments[0].fromCode, 'TLV');
  assert.equal(offers[0].segments[0].toCode, 'VIE');
  assert.ok(offers[0].segments[0].airlineCode);
  assert.ok(offers[0].segments[0].departureTime);
  assert.ok(offers[0].price <= offers[1].price);
});

test('parseMcpOffers maps round-trip inbound segments', () => {
  const payload = JSON.parse(fs.readFileSync(rtFixturePath, 'utf8'));
  const req = {
    origin: 'TLV',
    destination: 'VIE',
    departureDate: '2027-01-20',
    returnDate: '2027-01-27',
    currency: 'GBP',
  };
  const offers = parseMcpOffers(payload, req);
  assert.ok(offers.length >= 1);
  const legs = offers[0].segments.map((s) => s.leg);
  assert.ok(legs.includes('outbound'));
  assert.ok(legs.includes('inbound'));
  const inbound = offers[0].segments.find((s) => s.leg === 'inbound');
  assert.equal(inbound.fromCode, 'VIE');
  assert.equal(inbound.toCode, 'TLV');
});

test('parseMcpOffers drops round-trips missing inbound when returnDate set', () => {
  const payload = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const req = {
    origin: 'TLV',
    destination: 'VIE',
    departureDate: '2027-01-20',
    returnDate: '2027-01-27',
    currency: 'GBP',
  };
  const offers = parseMcpOffers(payload, req);
  assert.equal(offers.length, 0);
});

test('isTransientMcpError / formatMcpError map AbortSignal timeouts cleanly', () => {
  const abort = new Error('The operation was aborted due to timeout');
  abort.name = 'TimeoutError';
  assert.equal(isTransientMcpError(abort), true);
  assert.equal(formatMcpError(abort), 'timed out');
  assert.equal(isTransientMcpError(new Error('mcp http 500: boom')), false);
  assert.match(formatMcpError(new Error('mcp http 500: boom')), /mcp http 500/);
});
