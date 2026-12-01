'use strict';

/** IATA → IANA (subset aligned with backend/search/airport_tz.go). */
const AIRPORT_TZ = {
  TLV: 'Asia/Jerusalem',
  HFA: 'Asia/Jerusalem',
  VIE: 'Europe/Vienna',
  SZG: 'Europe/Vienna',
  FRA: 'Europe/Berlin',
  MUC: 'Europe/Berlin',
  BER: 'Europe/Berlin',
  ZRH: 'Europe/Zurich',
  GVA: 'Europe/Zurich',
  CDG: 'Europe/Paris',
  ORY: 'Europe/Paris',
  AMS: 'Europe/Amsterdam',
  FCO: 'Europe/Rome',
  MXP: 'Europe/Rome',
  MAD: 'Europe/Madrid',
  BCN: 'Europe/Madrid',
  LHR: 'Europe/London',
  LGW: 'Europe/London',
  STN: 'Europe/London',
  IST: 'Europe/Istanbul',
  ATH: 'Europe/Athens',
  BUD: 'Europe/Budapest',
  PRG: 'Europe/Prague',
  WAW: 'Europe/Warsaw',
  CPH: 'Europe/Copenhagen',
  DXB: 'Asia/Dubai',
  JFK: 'America/New_York',
  EWR: 'America/New_York',
  LAX: 'America/Los_Angeles',
  SFO: 'America/Los_Angeles',
  ORD: 'America/Chicago',
};

function tzForAirport(code) {
  const c = String(code || '')
    .trim()
    .toUpperCase();
  return AIRPORT_TZ[c] || 'UTC';
}

/** Offset (ms) such that local = utc + offset for this instant in `timeZone`. */
function tzOffsetMs(utcDate, timeZone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = dtf.formatToParts(utcDate);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const asUTC = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(map.hour),
    Number(map.minute),
    Number(map.second),
  );
  return asUTC - utcDate.getTime();
}

/**
 * Build an ISO-8601 UTC timestamp from a YMD date + local HH:MM at an airport.
 * Overnight: when arrival clock is earlier than departure, bump the calendar day.
 */
function localHmToIso(dateYmd, hm, { afterHm, airport } = {}) {
  const ymd = String(dateYmd || '').slice(0, 10);
  const m = String(hm || '')
    .trim()
    .match(/^(\d{1,2}):(\d{2})$/);
  if (!ymd || !m) return '';
  const hour = Number(m[1]);
  const min = Number(m[2]);
  if (hour > 23 || min > 59) return '';

  const [y, mo, d] = ymd.split('-').map(Number);
  if (!y || !mo || !d) return '';

  let day = d;
  if (afterHm) {
    const am = String(afterHm)
      .trim()
      .match(/^(\d{1,2}):(\d{2})$/);
    if (am) {
      const afterMin = Number(am[1]) * 60 + Number(am[2]);
      const thisMin = hour * 60 + min;
      if (thisMin < afterMin) day += 1;
    }
  }

  const tz = tzForAirport(airport);
  // Treat wall clock as if UTC, then subtract the zone offset at that instant.
  const utcGuess = new Date(Date.UTC(y, mo - 1, day, hour, min, 0));
  if (Number.isNaN(utcGuess.getTime())) return '';
  const offset = tzOffsetMs(utcGuess, tz);
  const real = new Date(utcGuess.getTime() - offset);
  return real.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** All HH:MM tokens from free text (order preserved). */
function parseAllHm(text) {
  return String(text || '').match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g) || [];
}

/** Parse first two HH:MM tokens from free text (dep / arr). */
function parseDepArrHm(text) {
  const matches = parseAllHm(text);
  if (matches.length < 2) return null;
  return { depHm: matches[0], arrHm: matches[1] };
}

/**
 * Outbound (+ optional return) clock pairs from card text.
 * Prefer FR/EN "outbound / return" a11y sections when present — connecting outbound
 * can list 4+ clocks before return, so a flat first-four scrape mis-labels inbound.
 */
function parseRoundTripHm(text) {
  const raw = String(text || '').replace(/\u00a0/g, ' ');
  const aller =
    raw.match(/vol aller[\s\S]*?(?=vol retour|$)/i)?.[0] ||
    raw.match(/\boutbound[\s\S]*?(?=\breturn\b|$)/i)?.[0] ||
    '';
  const retour =
    raw.match(/vol retour[\s\S]*/i)?.[0] ||
    raw.match(/\breturn\b[\s\S]*/i)?.[0] ||
    '';
  if (aller && retour) {
    const outM = parseAllHm(aller);
    const inM = parseAllHm(retour);
    if (outM.length >= 2 && inM.length >= 2) {
      return {
        outbound: { depHm: outM[0], arrHm: outM[1] },
        inbound: { depHm: inM[0], arrHm: inM[1] },
      };
    }
  }
  // French a11y often: "Départ … à HH:MM … Arrivée à HH:MM" twice (aller then retour).
  const depArrPairs = [
    ...raw.matchAll(
      /d[eé]part[^.\n]{0,80}?\b([01]?\d|2[0-3]):([0-5]\d)\b[\s\S]{0,120}?arriv[eée][^.\n]{0,40}?\b([01]?\d|2[0-3]):([0-5]\d)\b/gi,
    ),
  ];
  if (depArrPairs.length >= 2) {
    const o = depArrPairs[0];
    const i = depArrPairs[1];
    return {
      outbound: { depHm: `${o[1]}:${o[2]}`, arrHm: `${o[3]}:${o[4]}` },
      inbound: { depHm: `${i[1]}:${i[2]}`, arrHm: `${i[3]}:${i[4]}` },
    };
  }
  const matches = parseAllHm(raw);
  if (matches.length < 2) return null;
  const out = { outbound: { depHm: matches[0], arrHm: matches[1] } };
  if (matches.length >= 4) {
    out.inbound = { depHm: matches[2], arrHm: matches[3] };
  }
  return out;
}

module.exports = {
  localHmToIso,
  parseDepArrHm,
  parseAllHm,
  parseRoundTripHm,
  tzForAirport,
  AIRPORT_TZ,
};
