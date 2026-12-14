'use strict';

const { offerTemplate, segment } = require('../normalize');

const DEFAULT_MCP_URL = 'https://mcp.kiwi.com/';
const PROTOCOL_VERSION = '2024-11-05';

let lastCallAt = 0;
let paceChain = Promise.resolve();

/**
 * Soft pacing between MCP calls (undocumented rate limits).
 * Serializes callers so concurrent Kiwi searches do not stampede the endpoint.
 */
function withMcpPace(minIntervalMs, fn) {
  const waitMs = Math.max(0, Number(minIntervalMs) || 0);
  const run = paceChain.then(async () => {
    const gap = waitMs - (Date.now() - lastCallAt);
    if (gap > 0) {
      await new Promise((r) => setTimeout(r, gap));
    }
    lastCallAt = Date.now();
    return fn();
  });
  paceChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function formatMcpDate(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(iso || '');
  return `${m[3]}/${m[2]}/${m[1]}`;
}

function mapCabinClass(cabin) {
  const c = String(cabin || 'ECONOMY').toUpperCase();
  if (c.startsWith('PREMIUM') || c === 'W' || c === 'PREMIUM_ECONOMY') return 'W';
  if (c.startsWith('BUSINESS') || c === 'C') return 'C';
  if (c.startsWith('FIRST') || c === 'F') return 'F';
  return 'M';
}

function mcpEndpoint(config) {
  const raw = String(config?.kiwiMcpUrl || process.env.KIWI_MCP_URL || DEFAULT_MCP_URL).trim();
  return raw.endsWith('/') ? raw : `${raw}/`;
}

function parseSseOrJson(bodyText) {
  const text = String(bodyText || '').trim();
  if (!text) return null;
  if (text.startsWith('{') || text.startsWith('[')) {
    return JSON.parse(text);
  }
  const dataLines = [];
  for (const block of text.split(/\n\n+/)) {
    for (const line of block.split('\n')) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
  }
  if (!dataLines.length) {
    throw new Error('mcp: empty SSE payload');
  }
  return JSON.parse(dataLines.join('\n'));
}

async function mcpRpc(url, payload, { sessionId, timeoutMs } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': 'Fly-Fix/1.0 (kiwi-mcp)',
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const resp = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs || 45_000),
  });
  const nextSession =
    resp.headers.get('mcp-session-id') || resp.headers.get('Mcp-Session-Id') || sessionId || '';
  const bodyText = await resp.text();
  if (resp.status === 202 && !bodyText.trim()) {
    return { sessionId: nextSession, json: null };
  }
  if (!resp.ok) {
    throw new Error(`mcp http ${resp.status}: ${bodyText.slice(0, 180)}`);
  }
  if (!bodyText.trim()) {
    return { sessionId: nextSession, json: null };
  }
  const json = parseSseOrJson(bodyText);
  if (json && json.error) {
    const msg = json.error.message || JSON.stringify(json.error);
    throw new Error(`mcp rpc: ${msg}`);
  }
  return { sessionId: nextSession, json };
}

function extractToolPayload(rpcResult) {
  if (!rpcResult || typeof rpcResult !== 'object') return null;
  if (Array.isArray(rpcResult.itineraries) || rpcResult.resultsCount != null) {
    return rpcResult;
  }
  const content = rpcResult.content;
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    if (part && part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
      try {
        return JSON.parse(part.text);
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

function sectorToSegments(sector, leg) {
  if (!sector || typeof sector !== 'object') return [];
  const segs = Array.isArray(sector.segments) ? sector.segments : [];
  const out = [];
  for (const s of segs) {
    if (!s || typeof s !== 'object') continue;
    const from = String(s.from || '').toUpperCase();
    const to = String(s.to || '').toUpperCase();
    if (!from || !to) continue;
    const carrier = String(s.carrier || '').toUpperCase();
    // Keep the full designator (e.g. BZ316). Digits-only ("316") can be
    // misread by Go splitFlightDesignator as a fake IATA+number ("31"+"6").
    const flightNumber = String(s.flightNumber || '').trim();
    const durationHours =
      typeof s.durationSeconds === 'number' && s.durationSeconds > 0
        ? s.durationSeconds / 3600
        : undefined;
    out.push(
      segment({
        leg,
        from,
        to,
        departureTime: s.departureTime,
        arrivalTime: s.arrivalTime,
        airline: carrier,
        flightNumber,
        durationHours,
      }),
    );
  }
  return out;
}

/** Map a Kiwi MCP search-flight payload → offerTemplate rows for Go ParseOtaOffers. */
function parseMcpItineraries(payload, req, maxOffers = 40) {
  const itineraries = Array.isArray(payload?.itineraries) ? payload.itineraries : [];
  const currency = String(payload?.currency || req.currency || 'USD').toUpperCase();
  const out = [];
  for (const it of itineraries) {
    if (!it || typeof it !== 'object') continue;
    const price = Number(it.price);
    if (!(price > 0)) continue;
    const bookingUrl = String(it.bookingUrl || '').trim();
    if (!bookingUrl) continue;
    const segs = [
      ...sectorToSegments(it.outbound, 'outbound'),
      ...sectorToSegments(it.inbound, 'inbound'),
    ];
    if (!segs.length) continue;
    if (req.returnDate && !segs.some((s) => s.leg === 'inbound')) continue;
    const durationHours =
      typeof it.totalDurationSeconds === 'number' && it.totalDurationSeconds > 0
        ? it.totalDurationSeconds / 3600
        : undefined;
    const stopsHint = Math.max(
      Number(it.outbound?.stops) || 0,
      Number(it.inbound?.stops) || 0,
      Math.max(0, segs.filter((s) => s.leg === 'outbound').length - 1),
    );
    out.push(
      offerTemplate({
        origin: req.origin,
        destination: req.destination,
        price,
        currency,
        bookingUrl,
        durationHours,
        selfTransfer: stopsHint > 0,
        stopsHint: stopsHint > 0 ? stopsHint : undefined,
        vendor: 'Kiwi.com',
        segments: segs,
      }),
    );
    if (out.length >= maxOffers) break;
  }
  return out.sort((a, b) => a.price - b.price);
}

function buildSearchArgs(req) {
  const args = {
    flyFrom: String(req.origin || '').toUpperCase(),
    flyTo: String(req.destination || '').toUpperCase(),
    departureDate: formatMcpDate(req.departureDate),
    adults: Math.max(1, Number(req.adults) || 1),
    children: Math.max(0, Number(req.children) || 0),
    infants: Math.max(0, Number(req.infants) || 0),
    cabinClass: mapCabinClass(req.cabinClass),
    currency: String(req.currency || 'USD').toUpperCase(),
    locale: 'en',
    sort: 'price',
  };
  if (req.returnDate) {
    args.returnDate = formatMcpDate(req.returnDate);
  }
  return args;
}

/**
 * Official Kiwi.com public MCP (https://mcp.kiwi.com) — keyless search-flight.
 * Returns the same { offers, error } shape as scrapeKiwi / scrapeKiwiTequila.
 */
async function scrapeKiwiMcp(req, config = {}) {
  if (config.dryRun) {
    return { offers: [], error: 'dry run' };
  }
  const url = mcpEndpoint(config);
  const timeoutMs = Math.max(Number(config.kiwiMcpTimeoutMs) || 45_000, 10_000);
  const minIntervalMs = Math.max(Number(config.kiwiMcpMinIntervalMs) || 750, 0);
  const maxOffers = Math.min(Number(config.maxOffersPerSite) || 40, 60);
  const args = buildSearchArgs(req);

  try {
    const offers = await withMcpPace(minIntervalMs, async () => {
      const init = await mcpRpc(
        url,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'fly-fix', version: '1.0.0' },
          },
        },
        { timeoutMs: Math.min(timeoutMs, 15_000) },
      );
      let sessionId = init.sessionId || '';
      await mcpRpc(
        url,
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { sessionId, timeoutMs: 10_000 },
      ).catch(() => null);

      const call = await mcpRpc(
        url,
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'search-flight', arguments: args },
        },
        { sessionId, timeoutMs },
      );
      const payload = extractToolPayload(call.json?.result);
      if (!payload) {
        throw new Error('mcp: missing search-flight payload');
      }
      if (payload.error) {
        throw new Error(`mcp search: ${String(payload.error).slice(0, 160)}`);
      }
      return parseMcpItineraries(payload, req, maxOffers);
    });
    return {
      offers,
      error: offers.length ? undefined : 'kiwi mcp returned no itineraries',
      via: 'mcp',
    };
  } catch (err) {
    return { offers: [], error: `kiwi mcp: ${err.message || err}`, via: 'mcp' };
  }
}

module.exports = {
  scrapeKiwiMcp,
  parseMcpItineraries,
  formatMcpDate,
  mapCabinClass,
  buildSearchArgs,
  extractToolPayload,
  parseSseOrJson,
  // test helpers
  _resetPaceForTests() {
    lastCallAt = 0;
    paceChain = Promise.resolve();
  },
};
