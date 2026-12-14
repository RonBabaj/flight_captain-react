'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  parseMcpItineraries,
  formatMcpDate,
  mapCabinClass,
  buildSearchArgs,
  extractToolPayload,
  parseSseOrJson,
} = require('./kiwiMcp');

const fixturePath = path.join(__dirname, 'fixtures', 'kiwi-mcp-tlv-vie.json');
const rtFixturePath = path.join(__dirname, 'fixtures', 'kiwi-mcp-tlv-vie-rt.json');

test('formatMcpDate converts ISO to dd/mm/yyyy', () => {
  assert.equal(formatMcpDate('2027-01-20'), '20/01/2027');
  assert.equal(formatMcpDate('2027-12-05'), '05/12/2027');
});

test('mapCabinClass maps Fly-Fix cabins to Kiwi MCP codes', () => {
  assert.equal(mapCabinClass('ECONOMY'), 'M');
  assert.equal(mapCabinClass('premium_economy'), 'W');
  assert.equal(mapCabinClass('BUSINESS'), 'C');
  assert.equal(mapCabinClass('FIRST'), 'F');
});

test('buildSearchArgs includes returnDate when present', () => {
  const args = buildSearchArgs({
    origin: 'tlv',
    destination: 'vie',
    departureDate: '2027-01-20',
    returnDate: '2027-01-27',
    adults: 1,
    currency: 'EUR',
    cabinClass: 'ECONOMY',
  });
  assert.equal(args.flyFrom, 'TLV');
  assert.equal(args.flyTo, 'VIE');
  assert.equal(args.departureDate, '20/01/2027');
  assert.equal(args.returnDate, '27/01/2027');
  assert.equal(args.cabinClass, 'M');
  assert.equal(args.currency, 'EUR');
});

test('parseSseOrJson reads streamable HTTP data lines', () => {
  const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n';
  assert.deepEqual(parseSseOrJson(sse), { jsonrpc: '2.0', id: 1, result: { ok: true } });
});

test('extractToolPayload unwraps MCP content text JSON', () => {
  const inner = { currency: 'EUR', itineraries: [], resultsCount: 0 };
  const wrapped = {
    content: [{ type: 'text', text: JSON.stringify(inner) }],
  };
  assert.deepEqual(extractToolPayload(wrapped), inner);
});

test('parseMcpItineraries maps live-shaped fixture to offers with Kiwi booking URLs', () => {
  const payload = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const req = {
    origin: 'TLV',
    destination: 'VIE',
    departureDate: '2027-01-20',
    currency: 'EUR',
  };
  const offers = parseMcpItineraries(payload, req);
  assert.ok(offers.length >= 2);
  assert.equal(offers[0].vendorName, 'Kiwi.com');
  assert.equal(offers[0].currency, 'EUR');
  assert.ok(offers[0].price > 0);
  assert.match(offers[0].bookingUrl, /^https:\/\/kiwi\.com\/u\//);
  assert.ok(offers[0].bookingUrl.includes('affilid') === false); // short link; affilid on redirect
  assert.ok(Array.isArray(offers[0].segments));
  assert.equal(offers[0].segments[0].leg, 'outbound');
  assert.equal(offers[0].segments[0].fromCode, 'TLV');
  assert.equal(offers[0].segments[0].toCode, 'VIE');
  assert.equal(offers[0].segments[0].airlineCode, 'BZ');
  assert.match(String(offers[0].segments[0].flightNumber || ''), /BZ316/i);
  assert.ok(offers[0].segments[0].departureTime);
  // Sorted by price ascending
  assert.ok(offers[0].price <= offers[1].price);
});

test('parseMcpItineraries maps round-trip inbound segments', () => {
  const payload = JSON.parse(fs.readFileSync(rtFixturePath, 'utf8'));
  const req = {
    origin: 'TLV',
    destination: 'VIE',
    departureDate: '2027-01-20',
    returnDate: '2027-01-27',
    currency: 'EUR',
  };
  const offers = parseMcpItineraries(payload, req);
  assert.equal(offers.length, 1);
  const legs = offers[0].segments.map((s) => s.leg);
  assert.deepEqual(legs, ['outbound', 'inbound']);
  assert.equal(offers[0].segments[1].fromCode, 'VIE');
  assert.equal(offers[0].segments[1].toCode, 'TLV');
});

test('parseMcpItineraries drops round-trips missing inbound when returnDate set', () => {
  const payload = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const req = {
    origin: 'TLV',
    destination: 'VIE',
    departureDate: '2027-01-20',
    returnDate: '2027-01-27',
    currency: 'EUR',
  };
  const offers = parseMcpItineraries(payload, req);
  assert.equal(offers.length, 0);
});
