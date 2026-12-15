'use strict';

const { offerTemplate, segment } = require('../normalize');

const DEFAULT_MCP_URL = 'https://mcp.worldairfares.com';
const PROTOCOL_VERSION = '2024-11-05';
const VENDOR = 'World Airfares';
/** Default per-RPC timeout. VPS→MCP init alone can be 10–15s+ under load; full search+pages often 20–40s. */
const DEFAULT_MCP_TIMEOUT_MS = 90_000;
const MAX_TRANSIENT_RETRIES = 1;

let lastCallAt = 0;
let paceChain = Promise.resolve();

function isTransientMcpError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  const name = String(err?.name || '').toLowerCase();
  return (
    name === 'timeouterror' ||
    name === 'aborterror' ||
    msg.includes('aborted due to timeout') ||
    msg.includes('the operation was aborted') ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('fetch failed') ||
    msg.includes('econnreset') ||
    msg.includes('econnrefused') ||
    msg.includes('etimedout') ||
    msg.includes('socket hang up')
  );
}

function formatMcpError(err) {
  if (isTransientMcpError(err)) return 'timed out';
  const raw = String(err?.message || err || 'unknown error').trim();
  return raw.slice(0, 160);
}

/**
 * Soft pacing between MCP calls (undocumented rate limits).
 * Serializes callers so concurrent searches do not stampede the endpoint.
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

function mcpEndpoint(config) {
  const raw = String(
    config?.worldAirfaresMcpUrl || process.env.WORLD_AIRFARES_MCP_URL || DEFAULT_MCP_URL,
  ).trim();
  return raw.replace(/\/+$/, '');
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
    'User-Agent': 'Fly-Fix/1.0 (world-airfares-mcp)',
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const resp = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs || DEFAULT_MCP_TIMEOUT_MS),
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
  if (Array.isArray(rpcResult.offers) || rpcResult.searchId || rpcResult.totalResults != null) {
    return rpcResult;
  }
  const structured = rpcResult.structuredContent;
  if (structured && typeof structured === 'object') {
    if (Array.isArray(structured.offers) || structured.searchId || structured.totalResults != null) {
      return structured;
    }
  }
  const content = rpcResult.content;
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    if (part && part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
      const text = part.text.trim();
      if (!(text.startsWith('{') || text.startsWith('['))) continue;
      try {
        return JSON.parse(text);
      } catch {
        /* keep looking — WA often prefixes a prose line before the JSON part */
      }
    }
  }
  return null;
}

function mapCabinClass(cabin) {
  const c = String(cabin || 'ECONOMY').toUpperCase();
  if (c.startsWith('PREMIUM') || c === 'W' || c === 'PREMIUM_ECONOMY') return 'PremiumEconomy';
  if (c.startsWith('BUSINESS') || c === 'C') return 'Business';
  if (c.startsWith('FIRST') || c === 'F') return 'First';
  return 'Economy';
}

function parseDurationHours(raw) {
  if (typeof raw === 'number' && raw > 0) {
    return raw < 100 ? raw : raw / 60;
  }
  const s = String(raw || '').trim();
  if (!s) return undefined;
  const hm = s.match(/(\d+)\s*h(?:ours?)?\s*(\d+)?\s*m?/i);
  if (hm) {
    return Number(hm[1]) + (hm[2] ? Number(hm[2]) / 60 : 0);
  }
  const mins = s.match(/^(\d+)\s*m(?:in(?:utes?)?)?$/i);
  if (mins) return Number(mins[1]) / 60;
  return undefined;
}

function stopCountFromLeg(leg) {
  if (!leg || typeof leg !== 'object') return 0;
  if (typeof leg.stopCount === 'number' && leg.stopCount >= 0) return leg.stopCount;
  const stops = String(leg.stops || '').toLowerCase();
  if (!stops || stops === 'direct' || stops === 'nonstop' || stops === 'non-stop') return 0;
  const m = stops.match(/(\d+)/);
  return m ? Number(m[1]) : 0;
}

function legLabel(index, tripType) {
  if (String(tripType || '').toLowerCase() === 'roundtrip' || String(tripType) === 'RoundTrip') {
    return index === 0 ? 'outbound' : 'inbound';
  }
  return index === 0 ? 'outbound' : `leg${index}`;
}

function offerLegsToSegments(offer, tripType) {
  const legs = Array.isArray(offer?.legs) ? offer.legs : [];
  const airline = String(offer?.airlineCode || '').toUpperCase();
  const out = [];
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    if (!leg || typeof leg !== 'object') continue;
    const from = String(leg.origin || '').toUpperCase();
    const to = String(leg.destination || '').toUpperCase();
    if (!from || !to) continue;
    out.push(
      segment({
        leg: legLabel(i, tripType),
        from,
        to,
        departureTime: leg.departureDateTime,
        arrivalTime: leg.arrivalDateTime,
        airline,
        flightNumber: '',
        durationHours: parseDurationHours(leg.duration),
      }),
    );
  }
  return out;
}

/** Map World Airfares search_flights / get_more_results payload → offerTemplate rows. */
function parseMcpOffers(payload, req, maxOffers = 40) {
  const offersIn = Array.isArray(payload?.offers) ? payload.offers : [];
  const currencyFallback = String(payload?.currency || req.currency || 'GBP').toUpperCase();
  const tripType = req.returnDate ? 'RoundTrip' : 'OneWay';
  const out = [];
  const seen = new Set();
  for (const offer of offersIn) {
    if (!offer || typeof offer !== 'object') continue;
    const priceObj = offer.price && typeof offer.price === 'object' ? offer.price : null;
    const price = Number(priceObj?.amount ?? offer.price);
    if (!(price > 0)) continue;
    const currency = String(priceObj?.currency || offer.currency || currencyFallback).toUpperCase();
    const bookingUrl = String(offer.bookingUrl || '').trim();
    if (!bookingUrl) continue;
    const segs = offerLegsToSegments(offer, tripType);
    if (!segs.length) continue;
    if (req.returnDate && !segs.some((s) => s.leg === 'inbound')) continue;
    const idKey = String(offer.itineraryId || bookingUrl);
    if (seen.has(idKey)) continue;
    seen.add(idKey);
    const stopsHint = Math.max(
      0,
      ...(Array.isArray(offer.legs) ? offer.legs.map(stopCountFromLeg) : []),
      Math.max(0, segs.filter((s) => s.leg === 'outbound').length - 1),
    );
    const durationHours =
      parseDurationHours(offer.duration) ||
      segs.reduce((sum, s) => sum + (Number(s.durationHours) || 0), 0) ||
      undefined;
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
        vendor: VENDOR,
        segments: segs,
      }),
    );
    if (out.length >= maxOffers) break;
  }
  return out.sort((a, b) => a.price - b.price);
}

function buildSearchArgs(req) {
  const origin = String(req.origin || '').toUpperCase();
  const destination = String(req.destination || '').toUpperCase();
  const departureDate = String(req.departureDate || '').slice(0, 10);
  const passengers = {
    adults: Math.max(1, Number(req.adults) || 1),
    children: Math.max(0, Number(req.children) || 0),
    infants: Math.max(0, Number(req.infants) || 0),
  };
  const cabinClass = mapCabinClass(req.cabinClass);
  if (req.returnDate) {
    return {
      tripType: 'RoundTrip',
      legs: [
        { origin, destination, departureDate },
        {
          origin: destination,
          destination: origin,
          departureDate: String(req.returnDate).slice(0, 10),
        },
      ],
      passengers,
      cabinClass,
    };
  }
  return {
    tripType: 'OneWay',
    legs: [{ origin, destination, departureDate }],
    passengers,
    cabinClass,
  };
}

async function collectOffers(url, sessionId, args, { timeoutMs, minIntervalMs, maxOffers }) {
  const callSearch = await mcpRpc(
    url,
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'search_flights', arguments: args },
    },
    { sessionId, timeoutMs },
  );
  const first = extractToolPayload(callSearch.json?.result);
  if (!first) {
    throw new Error('mcp: missing search_flights payload');
  }
  if (first.error) {
    throw new Error(`mcp search: ${String(first.error).slice(0, 160)}`);
  }

  const searchId = String(first.searchId || '').trim();
  const pages = [{ payload: first }];
  let page = Number(first.currentPage) || 1;
  let hasMore = !!first.hasMoreResults;
  const totalPages = Math.max(Number(first.totalPages) || 1, 1);

  while (hasMore && page < totalPages) {
    const soFar = pages.reduce((n, p) => n + (p.payload.offers?.length || 0), 0);
    if (soFar >= maxOffers) break;
    page += 1;
    await new Promise((r) => setTimeout(r, Math.max(minIntervalMs, 200)));
    const moreCall = await mcpRpc(
      url,
      {
        jsonrpc: '2.0',
        id: page + 10,
        method: 'tools/call',
        params: {
          name: 'get_more_results',
          arguments: { searchId, page },
        },
      },
      { sessionId, timeoutMs },
    );
    const more = extractToolPayload(moreCall.json?.result);
    if (!more || !Array.isArray(more.offers) || !more.offers.length) break;
    pages.push({ payload: more });
    hasMore = !!more.hasMoreResults;
    if ((Number(more.currentPage) || page) >= totalPages) break;
  }

  const merged = {
    ...first,
    offers: pages.flatMap((p) => p.payload.offers || []),
  };
  return merged;
}

/**
 * Official World Airfares public MCP (https://mcp.worldairfares.com) — keyless search_flights.
 * Returns the same { offers, error } shape as scrapeKiwi / scrapeKiwiMcp.
 */
async function runMcpSearch(url, args, { timeoutMs, minIntervalMs, maxOffers, req }) {
  // Do not hard-cap initialize below the search timeout — VPS Docker→MCP RTT
  // for initialize alone has been observed at ~12s and occasionally >15s.
  const initTimeoutMs = Math.max(timeoutMs, 30_000);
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
    { timeoutMs: initTimeoutMs },
  );
  let sessionId = init.sessionId || '';
  await mcpRpc(
    url,
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { sessionId, timeoutMs: Math.min(timeoutMs, 15_000) },
  ).catch(() => null);

  const payload = await collectOffers(url, sessionId, args, {
    timeoutMs,
    minIntervalMs,
    maxOffers,
  });
  return parseMcpOffers(payload, req, maxOffers);
}

async function scrapeWorldAirfares(req, config = {}) {
  if (config.dryRun) {
    return { offers: [], error: 'dry run' };
  }
  if (config.useWorldAirfaresMcp === false) {
    return { offers: [], error: 'world airfares mcp disabled', via: 'mcp' };
  }
  const url = mcpEndpoint(config);
  const timeoutMs = Math.max(
    Number(config.worldAirfaresMcpTimeoutMs) || DEFAULT_MCP_TIMEOUT_MS,
    30_000,
  );
  const minIntervalMs = Math.max(Number(config.worldAirfaresMcpMinIntervalMs) || 750, 0);
  const maxOffers = Math.min(Number(config.maxOffersPerSite) || 40, 60);
  const args = buildSearchArgs(req);

  try {
    const offers = await withMcpPace(minIntervalMs, async () => {
      let lastErr;
      for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
        try {
          if (attempt > 0) {
            // Brief backoff before re-init; still inside pace lock so we do not stampede.
            await new Promise((r) => setTimeout(r, 750 + attempt * 500));
            console.warn(
              `[flight-scraper] worldairfares mcp retry attempt=${attempt} after=${String(
                lastErr?.message || lastErr,
              ).slice(0, 80)}`,
            );
          }
          return await runMcpSearch(url, args, {
            timeoutMs,
            minIntervalMs,
            maxOffers,
            req,
          });
        } catch (err) {
          lastErr = err;
          if (!isTransientMcpError(err) || attempt >= MAX_TRANSIENT_RETRIES) {
            throw err;
          }
        }
      }
      throw lastErr;
    });
    return {
      offers,
      error: offers.length ? undefined : 'world airfares mcp returned no offers',
      via: 'mcp',
    };
  } catch (err) {
    return { offers: [], error: `world airfares mcp: ${formatMcpError(err)}`, via: 'mcp' };
  }
}

module.exports = {
  scrapeWorldAirfares,
  parseMcpOffers,
  mapCabinClass,
  buildSearchArgs,
  extractToolPayload,
  parseSseOrJson,
  parseDurationHours,
  isTransientMcpError,
  formatMcpError,
  VENDOR,
  DEFAULT_MCP_TIMEOUT_MS,
  // test helpers
  _resetPaceForTests() {
    lastCallAt = 0;
    paceChain = Promise.resolve();
  },
};
