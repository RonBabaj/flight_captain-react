/**
 * Split-itinerary helpers and share URL builder.
 */

import type { CreateSearchSessionRequest, FlightLeg, FlightOption } from '../types';
import { resolveCarrierCode } from '../data/airlines';

export function isoDatePrefix(iso?: string | null): string {
  if (!iso) return '';
  const m = String(iso).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
}

function firstSeg(leg?: FlightLeg) {
  return leg?.segments?.[0];
}

function lastSeg(leg?: FlightLeg) {
  const segs = leg?.segments;
  return segs?.length ? segs[segs.length - 1] : undefined;
}

/** True when two legs form a classic A→B / B→A round trip (single ticket UX). */
export function isClassicRoundTripLegs(legs: FlightLeg[]): boolean {
  if (legs.length !== 2) return false;
  const outOrig = (firstSeg(legs[0])?.from?.code || '').toUpperCase();
  const outDest = (lastSeg(legs[0])?.to?.code || '').toUpperCase();
  const inOrig = (firstSeg(legs[1])?.from?.code || '').toUpperCase();
  const inDest = (lastSeg(legs[1])?.to?.code || '').toUpperCase();
  return !!(outOrig && outDest && inOrig && inDest && outDest === inOrig && inDest === outOrig);
}

export function isSplitBookingItinerary(
  option?: { legs?: FlightLeg[] } | null,
  searchParams?: Partial<CreateSearchSessionRequest> | null,
): boolean {
  const legs = option?.legs ?? [];

  const extra = (searchParams?.extraLegs ?? []).filter(
    (l) => (l.origin || '').trim() && (l.destination || '').trim(),
  );
  if (extra.length > 0) return true;

  if (legs.length > 2) return true;

  // Leg topology wins over stale URL/store open-jaw params.
  if (isClassicRoundTripLegs(legs)) return false;

  if (legs.length === 2) {
    const outDest = (lastSeg(legs[0])?.to?.code || '').toUpperCase();
    const inOrig = (firstSeg(legs[1])?.from?.code || '').toUpperCase();
    if (outDest && inOrig && outDest !== inOrig) return true;
  }

  const dest = (searchParams?.destination || '').trim().toUpperCase();
  const retOrig = (searchParams?.returnOrigin || '').trim().toUpperCase();
  if (retOrig && dest && retOrig !== dest) return true;

  return false;
}

export interface BookingHop {
  origin: string;
  destination: string;
  date: string;
  legIndex: number;
  /** Set when this hop is one segment of a multi-airline connecting leg. */
  segmentIndex?: number;
  carrier?: string;
}

function segmentCarrierCode(seg?: FlightLeg['segments'][0]): string {
  // Scraped OTAs often leave code empty and only send "Condor" / "Austrian" as name.
  return resolveCarrierCode(seg?.marketingCarrier?.code, seg?.marketingCarrier?.name);
}

/** True when connecting segments use different marketing carriers (separate tickets). */
export function legNeedsSegmentSplit(leg?: FlightLeg): boolean {
  const segs = leg?.segments ?? [];
  if (segs.length <= 1) return false;
  const carriers = segs.map((s) => segmentCarrierCode(s)).filter(Boolean);
  if (carriers.length <= 1) return false;
  const first = carriers[0];
  return carriers.some((c) => c !== first);
}

export function bookingHopsFromOption(option: FlightOption | null | undefined): BookingHop[] {
  if (!option) return [];
  const hops: BookingHop[] = [];
  (option.legs ?? []).forEach((leg, legIndex) => {
    if (legNeedsSegmentSplit(leg)) {
      (leg.segments ?? []).forEach((seg, segmentIndex) => {
        const origin = (seg.from?.code || '').toUpperCase();
        const destination = (seg.to?.code || '').toUpperCase();
        const date = isoDatePrefix(seg.departureTime);
        const carrier = segmentCarrierCode(seg);
        if (origin && destination && date) {
          hops.push({ origin, destination, date, legIndex, segmentIndex, carrier });
        }
      });
      return;
    }
    const first = firstSeg(leg);
    const last = lastSeg(leg);
    const origin = (first?.from?.code || '').toUpperCase();
    const destination = (last?.to?.code || '').toUpperCase();
    const date = isoDatePrefix(first?.departureTime);
    if (origin && destination && date) {
      const carrier = segmentCarrierCode(first) || undefined;
      hops.push({ origin, destination, date, legIndex, carrier });
    }
  });
  return hops;
}

function legCarrierCode(leg?: FlightLeg): string {
  const codes = (leg?.segments ?? []).map((s) => segmentCarrierCode(s)).filter(Boolean);
  if (!codes.length) return '';
  return codes.every((c) => c === codes[0]) ? codes[0] : '*';
}

/** True when marketing carriers differ anywhere on the itinerary (separate tickets). */
export function itineraryHasMultipleMarketingCarriers(
  option?: { legs?: FlightLeg[] } | null,
): boolean {
  const codes = new Set<string>();
  for (const leg of option?.legs ?? []) {
    for (const seg of leg.segments ?? []) {
      const c = segmentCarrierCode(seg);
      if (c) codes.add(c);
    }
  }
  return codes.size > 1;
}

/** Separate Book buttons when the return is not the same city and the same airline. */
export function needsPerHopBooking(
  option?: { legs?: FlightLeg[] } | null,
  searchParams?: Partial<CreateSearchSessionRequest> | null,
): boolean {
  if (isSplitBookingItinerary(option, searchParams)) return true;
  const legs = option?.legs ?? [];
  if (legs.length >= 2) {
    const carriers = legs.map((leg) => legCarrierCode(leg)).filter(Boolean);
    if (carriers.some((c) => c === '*')) return true;
    if (carriers.length >= 2 && carriers.some((c) => c !== carriers[0])) return true;
  }
  const legCount = legs.length;
  if (legCount === 0 || !option) return false;
  const hops = bookingHopsFromOption(option);
  return hops.length > legCount;
}

/**
 * Per-ticket booking: partner + airline direct for each hop (leg or connection segment),
 * not a single route-level handoff for the whole itinerary.
 */
export function needsPerTicketBooking(
  option?: { legs?: FlightLeg[] } | null,
  searchParams?: Partial<CreateSearchSessionRequest> | null,
): boolean {
  if (!option) return false;
  // Split / open-jaw / multi-carrier / self-transfer → book hops separately.
  // Same-carrier classic RT (e.g. OS TLV↔VIE) must stay a single itinerary handoff —
  // hops.length > 1 alone used to force "book each flight separately" into dead
  // one-way airline prefills even when Skyscanner sold one ticket.
  if (needsPerHopBooking(option, searchParams)) return true;
  return itineraryHasMultipleMarketingCarriers(option);
}

/** Build a shareable URL for a specific flight including search params for session recovery. */
export function buildShareUrlWithOptionId(
  optionId: string,
  flightId?: string,
  searchParams?: Partial<CreateSearchSessionRequest> & { sessionId?: string },
): string {
  try {
    const g = typeof globalThis !== 'undefined' ? (globalThis as { window?: { location?: { href?: string; origin?: string; pathname?: string } } }) : undefined;
    const href = g?.window?.location?.href;
    if (!href) return '';
    const u = new URL(href);
    const setOrClear = (key: string, value: string | undefined | null) => {
      if (value) u.searchParams.set(key, value);
      else u.searchParams.delete(key);
    };
    setOrClear('optionId', optionId);
    setOrClear('flightId', flightId);
    if (searchParams) {
      setOrClear('sessionId', searchParams.sessionId);
      setOrClear('origin', searchParams.origin);
      setOrClear('destination', searchParams.destination);
      setOrClear('departureDate', searchParams.departureDate);
      setOrClear('returnDate', searchParams.returnDate);
      setOrClear('returnOrigin', searchParams.returnOrigin);
      setOrClear('returnDestination', searchParams.returnDestination);
      setOrClear('adults', searchParams.adults != null ? String(searchParams.adults) : undefined);
      setOrClear('children', searchParams.children != null ? String(searchParams.children) : undefined);
      setOrClear('currency', searchParams.currency);
      setOrClear('cabinClass', searchParams.cabinClass);
      setOrClear(
        'extra',
        searchParams.extraLegs?.length
          ? searchParams.extraLegs
              .map((l) => `${(l.origin || '').toUpperCase()}:${(l.destination || '').toUpperCase()}:${l.date || ''}`)
              .join('|')
          : undefined,
      );
    }
    return u.toString();
  } catch {
    return '';
  }
}

/** Strip open-jaw fields unless this is a dynamic-destinations / open-jaw search. */
export function sanitizeStandardSearchPayload(
  payload: CreateSearchSessionRequest,
): CreateSearchSessionRequest {
  const dest = (payload.destination || '').trim().toUpperCase();
  const retOrig = (payload.returnOrigin || '').trim().toUpperCase();
  const hasExtra = (payload.extraLegs ?? []).some(
    (l) => (l.origin || '').trim() && (l.destination || '').trim(),
  );
  const isOpenJaw = !!(retOrig && dest && retOrig !== dest);
  if (!isOpenJaw && !hasExtra) {
    const { returnOrigin, returnDestination, extraLegs, ...rest } = payload;
    return rest as CreateSearchSessionRequest;
  }
  return payload;
}

/** Classic one-way / round-trip payload with open-jaw and extra-leg fields removed. */
export function classicSearchPayload(
  base: CreateSearchSessionRequest,
  overrides: Partial<CreateSearchSessionRequest> = {},
): CreateSearchSessionRequest {
  const { returnOrigin, returnDestination, extraLegs, ...rest } = base;
  return { ...rest, ...overrides };
}
