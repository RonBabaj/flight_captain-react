import React, { useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  Modal,
  TouchableOpacity,
  Pressable,
  StyleSheet,
  ScrollView,
  Linking,
  Alert,
  Share,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../../theme/ThemeContext';
import { useLocale } from '../../../context/LocaleContext';
import { AppIcon } from '../../../components/AppIcon';
import { resolveBookingOffer } from '../../../api';
import {
  isPartnerCheckoutOffer,
  isSafeBookingUrl,
  pickPrimaryBookingUrl,
} from '../../../api/booking';
import type { BookingResolveResponse } from '../../../api/booking';
import {
  sessionBookingResolveFromOption,
  sessionCheckoutUrlFromOption,
} from '../../../utils/sessionBookingHandoff';
import { BookingOptionsFooter, Button, SelfTransferNotice } from '../../../ui';
import { resolveAirlineLabel, resolveCarrierCode } from '../../../data/airlines';
import { getAirportNameByCode } from '../../../data/airports';
import { openUrlInNewTab } from '../../../utils/openUrl';
import { getDisplayPrice, getCurrencySymbol } from '../../../utils/exchangeRates';
import {
  displayAirlineLabel,
  distinctMarketingCarriers,
  formatSegmentCarrierLine,
  hasMultipleAirlines,
  labelForCarrierCode,
} from '../../../utils/displayAirlines';
import { AirlineLogo, AirlineLogoRow } from '../../../components/AirlineLogo';
import {
  bookingHopsFromOption,
  buildShareUrlWithOptionId,
  isSplitBookingItinerary,
  itineraryHasMultipleMarketingCarriers,
  needsPerTicketBooking,
} from '../../../utils/skyscanner';
import { formatFlightTime, flightTimeToMs, formatFlightWeekdayDate, formatFlightShortDate } from '../../../utils/flightTimeDisplay';
import { formatDuration, formatLegStopsLabel } from '../../../utils/legSummary';
import { offerSourceTranslationKey } from '../../../utils/offerSourceLabel';
import {
  bookingResolveErrorMessage,
  bookingResolveFetchErrorMessage,
} from '../../../utils/bookingResolveMessage';
import type { CreateSearchSessionRequest, FlightOption, FlightSegment } from '../../../types';

// ─── Helpers ────────────────────────────────────────────────────────────────


function layoverBetween(segments: FlightSegment[], idx: number): number {
  if (idx <= 0 || idx >= segments.length) return 0;
  const finalDest = segments[segments.length - 1].to?.code || '';
  const connectAirport = segments[idx - 1].to?.code || '';
  if (connectAirport && connectAirport === finalDest) return 0;
  const prevArr = flightTimeToMs(segments[idx - 1].arrivalTime);
  const dep = flightTimeToMs(segments[idx].departureTime);
  if (!Number.isFinite(prevArr) || !Number.isFinite(dep) || dep <= prevArr) return 0;
  return Math.round((dep - prevArr) / 60000);
}

function cabinLabel(raw: string | undefined, t: (k: string) => string): string {
  if (!raw) return '';
  switch (raw) {
    case 'PREMIUM_ECONOMY': return t('cabin_premium_economy');
    case 'BUSINESS': return t('cabin_business');
    case 'FIRST': return t('cabin_first');
    default: return t('cabin_economy');
  }
}

/** Prefer explicit minutes; OTA scrapes often omit them — derive from clock times. */
function segmentDurationMinutes(seg: FlightSegment): number {
  if ((seg.durationMinutes || 0) > 0) return seg.durationMinutes;
  const depMs = flightTimeToMs(seg.departureTime);
  const arrMs = flightTimeToMs(seg.arrivalTime);
  if (Number.isFinite(depMs) && Number.isFinite(arrMs) && arrMs > depMs) {
    return Math.round((arrMs - depMs) / 60000);
  }
  // Overnight arrivals (e.g. 20:15 → 00:40) — add a day when arr clocks before dep.
  if (Number.isFinite(depMs) && Number.isFinite(arrMs) && arrMs < depMs) {
    return Math.round((arrMs + 24 * 60 * 60 * 1000 - depMs) / 60000);
  }
  return 0;
}

function legDuration(segments: FlightSegment[]): number {
  if (!segments?.length) return 0;
  const depMs = flightTimeToMs(segments[0].departureTime);
  const arrMs = flightTimeToMs(segments[segments.length - 1].arrivalTime);
  if (Number.isFinite(depMs) && Number.isFinite(arrMs) && arrMs > depMs) {
    return Math.round((arrMs - depMs) / 60000);
  }
  if (Number.isFinite(depMs) && Number.isFinite(arrMs) && arrMs < depMs) {
    return Math.round((arrMs + 24 * 60 * 60 * 1000 - depMs) / 60000);
  }
  return segments.reduce((sum, s) => sum + segmentDurationMinutes(s), 0);
}

/** "4h 45m · Direct" for one leg, matching the line under each leg title. */
function legDurationLine(
  segments: FlightSegment[] | undefined,
  selfTransfer: boolean | undefined,
  t: (k: string) => string,
): string {
  const segs = segments ?? [];
  const stops = Math.max(0, segs.length - 1);
  return `${formatDuration(legDuration(segs))} · ${formatLegStopsLabel(stops, t, { selfTransfer: !!selfTransfer })}`;
}

// ─── Component ──────────────────────────────────────────────────────────────

interface FlightDetailsModalProps {
  visible: boolean;
  onClose: () => void;
  sessionId: string;
  option: FlightOption | null;
  passengerCount?: number;
  searchParams?: Partial<CreateSearchSessionRequest> | null;
}

export function FlightDetailsModal({
  visible,
  onClose,
  sessionId,
  option,
  passengerCount,
  searchParams,
}: FlightDetailsModalProps) {
  const { theme } = useTheme();
  const { t, isRTL, language, currency: displayCurrency, timeDisplay, locale } = useLocale();
  const [legResolves, setLegResolves] = useState<Record<string, BookingResolveResponse>>({});
  const [resolveLoadingKeys, setResolveLoadingKeys] = useState<Record<string, true>>({});
  const [copied, setCopied] = useState(false);
  const { width, height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const isNarrow = width < 600;
  const useFullScreen = isNarrow;

  const splitBooking = option ? isSplitBookingItinerary(option, searchParams) : false;
  const perTicketBooking = option ? needsPerTicketBooking(option, searchParams) : false;
  const hops = useMemo(() => (option ? bookingHopsFromOption(option) : []), [option]);
  // GF2 round-trip fares rarely expose one combined booking_token — checkout is per direction.
  const gf2MultiLegBooking =
    (option?.source || '').toLowerCase() === 'googleflights2' && (option?.legs?.length ?? 0) > 1;
  const showPerTicketSection =
    (perTicketBooking || gf2MultiLegBooking) &&
    hops.length > 0 &&
    (hops.length > 1 || splitBooking);

  const resolveStorageKey = (legIndex?: number, segmentIndex?: number) => {
    if (segmentIndex != null && segmentIndex >= 0) {
      return `${legIndex ?? 0}:seg:${segmentIndex}`;
    }
    if (legIndex != null && legIndex >= 0) return String(legIndex);
    return 'full';
  };

  const hopStorageKey = (hop: (typeof hops)[0]) =>
    resolveStorageKey(hop.legIndex, hop.segmentIndex);

  useEffect(() => {
    setResolveLoadingKeys({});
    // Kiwi/Skyscanner booking-stage handoff already on the card (transport_deeplink /
    // partner checkout). Prefer that over airline search prefills.
    const seeded = sessionBookingResolveFromOption(option);
    if (showPerTicketSection) {
      // True multi-carrier / split tickets: wait for per-hop resolve.
      // Same-carrier multi-leg (e.g. GF2 RT forced into hop UI): seed every hop from
      // the session booking-stage URL so Continue opens partner checkout immediately.
      const uniformCarrier =
        !!option &&
        !itineraryHasMultipleMarketingCarriers(option) &&
        !isSplitBookingItinerary(option, searchParams);
      if (seeded && uniformCarrier && hops.length > 0) {
        const next: Record<string, BookingResolveResponse> = {};
        for (const hop of hops) {
          next[hopStorageKey(hop)] = seeded;
        }
        setLegResolves(next);
      } else {
        setLegResolves({});
      }
      return;
    }
    setLegResolves(seeded ? { full: seeded } : {});
    if (!seeded || !option || !sessionId) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await resolveBookingOffer(sessionId, option.id, undefined, false);
        if (!cancelled && res?.found) {
          setLegResolves((prev) => ({ ...prev, full: res }));
        }
      } catch {
        // Keep seeded session handoff.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [option?.id, sessionId, showPerTicketSection, hops, searchParams]);

  const setHopLoading = (key: string, loading: boolean) => {
    setResolveLoadingKeys((prev) => {
      const next = { ...prev };
      if (loading) next[key] = true;
      else delete next[key];
      return next;
    });
  };

  const resolveHop = async (
    legIndex?: number,
    segmentIndex?: number,
    forceRefresh = false,
  ): Promise<BookingResolveResponse | undefined> => {
    if (!option || !sessionId) return undefined;
    const key = resolveStorageKey(legIndex, segmentIndex);
    setHopLoading(key, true);
    try {
      const res = await resolveBookingOffer(
        sessionId,
        option.id,
        legIndex != null && legIndex >= 0 ? legIndex : undefined,
        forceRefresh,
        segmentIndex != null && segmentIndex >= 0 ? segmentIndex : undefined,
      );
      setLegResolves((prev) => ({ ...prev, [key]: res }));
      return res;
    } catch (e) {
      const failed: BookingResolveResponse = {
        found: false,
        status: 'search_unavailable',
        message: bookingResolveFetchErrorMessage(e, t),
      };
      setLegResolves((prev) => ({ ...prev, [key]: failed }));
      return failed;
    } finally {
      setHopLoading(key, false);
    }
  };

  const hopsNeedingResolve = (forceRefresh: boolean) => {
    if (!perTicketBooking || hops.length <= 1) {
      return [];
    }
    return hops.filter((hop) => {
      const key = hopStorageKey(hop);
      if (resolveLoadingKeys[key]) return false;
      if (forceRefresh) return true;
      return !legResolves[key]?.found;
    });
  };

  const resolveAllUnresolvedHops = async (forceRefresh = false) => {
    const pending = hopsNeedingResolve(forceRefresh);
    if (pending.length === 0) return;
    await Promise.all(pending.map((hop) => resolveHop(hop.legIndex, hop.segmentIndex, forceRefresh)));
  };

  // Do not auto-resolve on open — user clicks Book / Find booking for all legs.

  const handleShare = async () => {
    if (!option) return;
    const fingerprint = (option as any).canonicalFingerprint as string | undefined;
    const href = buildShareUrlWithOptionId(option.id, fingerprint, {
      ...(searchParams ?? {}),
      sessionId,
    } as Parameters<typeof buildShareUrlWithOptionId>[2]);
    if (!href) return;

    // Build a short title: "TLV → VIE · Oct 7" if we have enough segment info
    const first = option.legs?.[0]?.segments?.[0];
    const fromCode = first?.from?.code || '';
    const toCode = option.legs?.[0]?.segments?.slice(-1)?.[0]?.to?.code || '';
    const depDate = first?.departureTime
      ? formatFlightShortDate(first.departureTime, first.from?.code, timeDisplay, 'en-US')
      : '';
    const titleParts = [fromCode && toCode ? `${fromCode} → ${toCode}` : '', depDate].filter(Boolean);
    const title = titleParts.length ? titleParts.join(' · ') : t('flight_details');

    try {
      // Native share sheet (mobile + modern browsers via Web Share API).
      // Pass only url — not text:title — so Telegram/WhatsApp don't glue the title
      // onto the URL ("Jan 7https://fly-fix.com/...") and break the deep link.
      const g = typeof globalThis !== 'undefined' ? (globalThis as { navigator?: { share?: (d: object) => Promise<void>; canShare?: (d: object) => boolean } }) : undefined;
      if (g?.navigator?.share) {
        await g.navigator.share({ title, url: href });
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
        return;
      }
      // React Native Share fallback (works on iOS/Android) — message is URL-only.
      const result = await Share.share({ message: href, url: href, title });
      if (result.action === Share.sharedAction) {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }
    } catch {
      // Last resort: clipboard copy
      try {
        const nav = typeof globalThis !== 'undefined' ? (globalThis as { navigator?: { clipboard?: { writeText?: (s: string) => Promise<void> } } }) : undefined;
        await nav?.navigator?.clipboard?.writeText?.(href);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } catch {
        // ignore
      }
    }
  };

  const refreshResolve = (legIndex?: number, segmentIndex?: number) => {
    if (!option || !sessionId) return;
    const key = resolveStorageKey(legIndex, segmentIndex);
    void (async () => {
      try {
        const res = await resolveBookingOffer(
          sessionId,
          option.id,
          legIndex != null && legIndex >= 0 ? legIndex : undefined,
          true,
          segmentIndex != null && segmentIndex >= 0 ? segmentIndex : undefined,
        );
        setLegResolves((prev) => ({ ...prev, [key]: res }));
      } catch {
        // Keep showing the last good link if refresh fails.
      }
    })();
  };

  const handleBookPress = async (
    legIndex?: number,
    segmentIndex?: number,
    directUrl?: string,
    forceRefresh = false,
  ) => {
    if (!option || !sessionId) return;

    if (directUrl && isSafeBookingUrl(directUrl)) {
      await openUrlInNewTab(directUrl);
      refreshResolve(legIndex, segmentIndex);
      return;
    }

    // Full-itinerary Book: open the scrape/session handoff on the card immediately.
    if (
      !forceRefresh &&
      (legIndex == null || legIndex < 0) &&
      (segmentIndex == null || segmentIndex < 0) &&
      !(perTicketBooking && hops.length > 1)
    ) {
      const sessionUrl = sessionCheckoutUrlFromOption(option);
      if (sessionUrl) {
        const seeded = sessionBookingResolveFromOption(option);
        if (seeded) {
          setLegResolves((prev) => ({ ...prev, full: seeded }));
        }
        await openUrlInNewTab(sessionUrl);
        refreshResolve(undefined, undefined);
        return;
      }
    }

    if (forceRefresh) {
      const res = await resolveHop(legIndex, segmentIndex, true);
      if (!res?.found) {
        Alert.alert('Error', bookingResolveErrorMessage(res, t));
      }
      return;
    }

    if (perTicketBooking && hops.length > 1) {
      const pending = hopsNeedingResolve(false);
      const includesTrigger = pending.some(
        (hop) =>
          hop.legIndex === legIndex &&
          (hop.segmentIndex ?? -1) === (segmentIndex ?? -1),
      );
      const targets =
        includesTrigger && pending.length > 0
          ? pending
          : [{ legIndex, segmentIndex }];
      const results = await Promise.all(
        targets.map((hop) => resolveHop(hop.legIndex, hop.segmentIndex, false)),
      );
      if (results.length === 1 && !results[0]?.found) {
        Alert.alert('Error', bookingResolveErrorMessage(results[0], t));
      }
      return;
    }

    const res = await resolveHop(legIndex, segmentIndex, false);
    if (!res?.found) {
      Alert.alert('Error', bookingResolveErrorMessage(res, t));
    } else {
      const url = pickPrimaryBookingUrl(res);
      if (url) await openUrlInNewTab(url);
    }
  };

  const renderBookingAction = (storageKey: string, legIndex?: number, segmentIndex?: number, carrierCode?: string) => {
    const resolved = legResolves[storageKey];
    const loading = !!resolveLoadingKeys[storageKey];
    const error = resolved && !resolved.found;

    const errorMessage = error ? bookingResolveErrorMessage(resolved, t) : null;

    return (
      <BookingOptionsFooter
        resolved={resolved}
        loading={loading}
        errorMessage={errorMessage}
        onResolve={() => handleBookPress(legIndex, segmentIndex, undefined, true)}
        onOpenUrl={(url) => handleBookPress(legIndex, segmentIndex, url)}
        carrierCode={carrierCode}
        compact={isNarrow}
        showDisclaimer={false}
      />
    );
  };

  const unresolvedHopCount =
    showPerTicketSection && hops.length > 1
      ? hops.filter((hop) => !legResolves[hopStorageKey(hop)]?.found).length
      : 0;
  const parallelLoadingCount = Object.keys(resolveLoadingKeys).length;
  const readyBookingLinkCount = useMemo(() => {
    if (!showPerTicketSection || hops.length <= 1) return 0;
    // Partner/booking-stage only — do not treat airline prefills as ready checkout links.
    return hops.filter((hop) => {
      const res = legResolves[hopStorageKey(hop)];
      return isPartnerCheckoutOffer(res?.cheapestOta) || isPartnerCheckoutOffer(res?.offer);
    }).length;
  }, [showPerTicketSection, hops, legResolves]);

  const openAllResolvedBookingLinks = async () => {
    if (!showPerTicketSection || hops.length <= 1) return;
    const opens = hops
      .map((hop) => pickPrimaryBookingUrl(legResolves[hopStorageKey(hop)]))
      .filter((url): url is string => !!url);
    if (opens.length === 0) return;
    await Promise.all(opens.map((url) => openUrlInNewTab(url)));
  };

  /** Per-hop Book cards live in the scroll body so itinerary stays visible above them. */
  const renderPerHopBookingSection = () => {
    if (!showPerTicketSection) return null;
    return (
      <View style={[s.perHopSection, { borderTopColor: theme.cardBorder }]}>
        <Text style={[s.splitHint, { color: theme.textMuted }]}>
          {splitBooking
            ? t('split_booking_hint')
            : option && itineraryHasMultipleMarketingCarriers(option)
              ? t('multi_ticket_hint')
              : t('gf2_multi_leg_hint')}
        </Text>
        <View style={s.legBookingList}>
          {hops.map((hop, index) => {
            const key = hopStorageKey(hop);
            return (
              <View
                key={key}
                style={[
                  s.legBookingCard,
                  isNarrow && s.legBookingCardCompact,
                  { borderColor: theme.cardBorder, backgroundColor: theme.controlBg },
                ]}
              >
                {hops.length > 1 ? (
                  <Text style={[s.legStep, { color: theme.textMuted }]}>
                    {t('booking_leg_step')
                      .replace('{current}', String(index + 1))
                      .replace('{total}', String(hops.length))}
                  </Text>
                ) : null}
                <Text style={[s.legRoute, { color: theme.text }]}>
                  {hop.origin} → {hop.destination}
                </Text>
                <Text style={[s.legDate, { color: theme.textMuted }]}>
                  {hop.date}
                  {hop.carrier ? ` · ${resolveAirlineLabel(hop.carrier)}` : ''}
                </Text>
                {renderBookingAction(key, hop.legIndex, hop.segmentIndex, hop.carrier)}
              </View>
            );
          })}
        </View>
      </View>
    );
  };

  /** Slim sticky footer — never stacks 4 Book cards here (that hid the itinerary). */
  const renderBookingFooter = () => {
    return (
      <View
        style={[
          s.footer,
          isNarrow && s.footerCompact,
          { borderTopColor: theme.cardBorder, backgroundColor: theme.cardBg },
        ]}
      >
        {showPerTicketSection ? (
          <>
            {hops.length > 1 && unresolvedHopCount > 1 ? (
              <Button
                label={t('book_all_legs')}
                onPress={() => void resolveAllUnresolvedHops(false)}
                variant="secondary"
                size="sm"
                disabled={parallelLoadingCount > 0}
              />
            ) : null}
            {hops.length > 1 && readyBookingLinkCount > 0 ? (
              <Button
                label={t('open_all_booking_links')}
                onPress={() => void openAllResolvedBookingLinks()}
                variant="primary"
                size="sm"
                disabled={parallelLoadingCount > 0}
              />
            ) : null}
            {parallelLoadingCount > 1 ? (
              <Text style={[s.splitHint, s.splitHintFooter, { color: theme.textMuted }]}>
                {t('booking_searching_all_legs')}
              </Text>
            ) : null}
          </>
        ) : (
          <>
            {!useFullScreen ? (
              <Text style={[s.bookThisHint, { color: theme.textMuted }]}>{t('book_this_flight_hint')}</Text>
            ) : null}
            {renderBookingAction(
              'full',
              undefined,
              undefined,
              option?.legs?.[0]?.segments?.[0]?.marketingCarrier?.code,
            )}
          </>
        )}
        <Text style={[s.disclaimer, { color: theme.textMuted }]}>{t('booking_disclaimer')}</Text>
      </View>
    );
  };

  if (!option) return null;

  const carrierCode =
    option.primaryDisplayCarrier
    || option.validatingAirlines?.[0]
    || option.legs?.[0]?.segments?.find((s) => s.marketingCarrier?.code)?.marketingCarrier?.code
    || '';
  const airlineName = displayAirlineLabel(option) || labelForCarrierCode(option, carrierCode);
  const multiAirline = hasMultipleAirlines(option);
  const sourceKey = option.source ? offerSourceTranslationKey(option.source) : null;
  const sourceLabel = sourceKey ? t(sourceKey) : option.source || '';
  const vendorLabel = (option.vendorName || '').trim();
  const vendorEchoesSource =
    !vendorLabel ||
    vendorLabel.toLowerCase() === sourceLabel.trim().toLowerCase() ||
    vendorLabel.toLowerCase() === (option.source || '').trim().toLowerCase();

  const passengers = passengerCount && passengerCount > 0 ? passengerCount : 1;
  // API price is per passenger. Total = pricePerPassenger * passengerCount.
  const pricePerPassenger = option.price.amount;
  const totalPriceRaw = pricePerPassenger * passengers;
  const { amount: totalAmount, currency: priceCurrency } = getDisplayPrice(totalPriceRaw, option.price.currency, displayCurrency);
  const { amount: perPassengerAmount } = getDisplayPrice(pricePerPassenger, option.price.currency, displayCurrency);
  const priceSymbol = getCurrencySymbol(priceCurrency);

  if (__DEV__) {
    // eslint-disable-next-line no-console
    console.log('[PRICE_CALC]', {
      apiPrice: option.price.amount,
      passengers,
      pricePerPassenger: pricePerPassenger,
      totalPrice: totalPriceRaw,
    });
  }

  const fare = option.fare;
  const breakdownParts: string[] = [];
  if (fare?.adultsTotal && fare.adultsCount) {
    const { amount: aAmt } = getDisplayPrice(fare.adultsTotal, fare.currency, displayCurrency);
    breakdownParts.push(
      `${fare.adultsCount} ${fare.adultsCount === 1 ? t('adult') : t('adults')}: ${priceSymbol} ${aAmt.toFixed(0)}`,
    );
  }
  if (fare?.childrenTotal && fare.childrenCount) {
    const { amount: cAmt } = getDisplayPrice(fare.childrenTotal, fare.currency, displayCurrency);
    breakdownParts.push(
      `${fare.childrenCount} ${fare.childrenCount === 1 ? t('child') : t('children')}: ${priceSymbol} ${cAmt.toFixed(0)}`,
    );
  }
  if (fare?.infantsTotal && fare.infantsCount) {
    const { amount: iAmt } = getDisplayPrice(fare.infantsTotal, fare.currency, displayCurrency);
    breakdownParts.push(
      `${fare.infantsCount} ${fare.infantsCount === 1 ? t('infant') : t('infants')}: ${priceSymbol} ${iAmt.toFixed(0)}`,
    );
  }

  const totalStops = option.legs.reduce(
    (acc, leg) => acc + Math.max(0, (leg.segments?.length ?? 1) - 1),
    0,
  );
  const stopsLabel = formatLegStopsLabel(totalStops, t, { selfTransfer: !!option.selfTransfer });
  const titledLegs = option.legs.filter((leg) => (leg.segments?.length ?? 0) > 0);

  const totalDur =
    (option.outboundSummary?.durationMinutes ?? 0) > 0
      ? option.outboundSummary!.durationMinutes
      : option.durationMinutes > 0
        ? option.durationMinutes
        : option.legs.reduce((sum, leg) => sum + legDuration(leg.segments), 0);

  const hasBaggage = option.baggageClass === 'BAG_OK' || option.baggageClass === 'BAG_INCLUDED';
  const baggageStr = option.baggageClass === 'BAG_INCLUDED'
    ? `${t('checked_bag')}: ${t('included')}`
    : option.baggageClass === 'BAG_OK'
      ? `${t('checked_bag')}: ${t('not_included')}`
      : '';

  const firstSegCabin = option.legs?.[0]?.segments?.[0]?.cabinClass;
  const cabinStr = cabinLabel(firstSegCabin, t);

  // Centered desktop modal needs a definite height (not only maxHeight) so the
  // flex:1 ScrollView can shrink and scroll above the sticky footer on web.
  const centeredCardHeight = Math.round(windowHeight * 0.88);
  const containerStyle = useFullScreen
    ? [
        s.card,
        s.cardFullScreen,
        {
          backgroundColor: theme.cardBg,
          borderColor: theme.cardBorder,
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
          maxHeight: windowHeight,
          height: windowHeight,
        },
      ]
    : [
        s.card,
        s.cardCentered,
        {
          backgroundColor: theme.cardBg,
          borderColor: theme.cardBorder,
          height: centeredCardHeight,
          maxHeight: centeredCardHeight,
        },
      ];

  return (
    <Modal visible={visible} transparent animationType={useFullScreen ? 'slide' : 'fade'} onRequestClose={onClose}>
      <View style={[s.overlay, useFullScreen && s.overlayFullScreen]}>
        {!useFullScreen ? <Pressable style={StyleSheet.absoluteFill} onPress={onClose} /> : null}

        <View style={containerStyle}>
          {/* ── Header ── */}
          <View style={[s.header, { borderBottomColor: theme.cardBorder }]}>
            <Text style={[s.headerTitle, { color: theme.text }]}>{t('flight_details')}</Text>
            <View style={s.headerActions}>
              <TouchableOpacity
                onPress={handleShare}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={copied ? t('link_copied') : t('share')}
                style={s.shareBtn}
              >
                {copied ? (
                  <Text style={[s.sharedText, { color: theme.primary }]}>{t('link_copied')}</Text>
                ) : (
                  <AppIcon name="share-outline" size={22} color={theme.primary} fallbackText={t('share')} />
                )}
              </TouchableOpacity>
              <TouchableOpacity onPress={onClose} hitSlop={8}>
                <AppIcon name="close" size={24} color={theme.primary} fallbackText={t('close')} />
              </TouchableOpacity>
            </View>
          </View>

          <ScrollView
            style={s.scrollBody}
            contentContainerStyle={[
              s.scrollContent,
              { paddingBottom: useFullScreen ? Math.max(insets.bottom, 16) + 32 : 28 },
            ]}
            showsVerticalScrollIndicator
            keyboardShouldPersistTaps="handled"
            nestedScrollEnabled
            bounces
          >
            {/* ── Summary: stacked so price / via / airlines / legs don't collide ── */}
            <View style={s.summaryBlock}>
              <View style={[s.summaryTop, isRTL && { flexDirection: 'row-reverse' }]}>
                <View style={s.summaryPriceCol}>
                  <Text style={[s.price, { color: theme.price, fontFamily: theme.fontDisplay }]}>
                    {priceSymbol} {totalAmount.toFixed(0)}
                  </Text>
                  {passengers > 1 && (
                    <Text style={[s.summaryMuted, { color: theme.textMuted }]}>
                      {priceSymbol} {perPassengerAmount.toFixed(0)} {t('per_passenger')}
                    </Text>
                  )}
                </View>
                {airlineName ? (
                  <AirlineLogoRow codes={distinctMarketingCarriers(option)} size={32} />
                ) : null}
              </View>

              {option.priceIsEstimate && (
                <View style={s.priceEstimateBlock}>
                  <View style={[s.estBadge, { backgroundColor: theme.controlBg }]}>
                    <Text style={[s.estBadgeText, { color: theme.textMuted }]}>{t('estimated_total')}</Text>
                  </View>
                  {option.originalPrice?.amount != null && option.originalPrice.currency ? (
                    <Text style={[s.summaryMuted, { color: theme.textMuted }]}>
                      {t('provider_price')}: {(() => {
                        const { amount: conv, currency: cur2 } = getDisplayPrice(
                          option.originalPrice.amount * passengers,
                          option.originalPrice.currency,
                          displayCurrency,
                        );
                        return `${getCurrencySymbol(cur2)} ${conv.toFixed(0)}`;
                      })()}
                    </Text>
                  ) : null}
                  <Text style={[s.priceEstimateNote, { color: theme.textMuted }]}>
                    {t('price_estimate_note')}
                  </Text>
                </View>
              )}

              {option.selfTransfer ? (
                <SelfTransferNotice message={option.selfTransferWarning} />
              ) : null}

              {airlineName && option.source ? (
                <Text style={[s.summaryMuted, { color: theme.textMuted }]}>
                  {t('via_vendor').replace('{vendor}', sourceLabel)}
                  {vendorLabel && !multiAirline && !vendorEchoesSource ? ` · ${vendorLabel}` : ''}
                </Text>
              ) : option.source ? (
                <Text style={[s.summaryMuted, { color: theme.textMuted }]}>
                  {sourceLabel}
                  {vendorLabel && !multiAirline && !vendorEchoesSource ? ` · ${vendorLabel}` : ''}
                </Text>
              ) : option.vendorName && !multiAirline ? (
                <Text style={[s.summaryMuted, { color: theme.textMuted }]}>
                  {t('via_vendor').replace('{vendor}', option.vendorName)}
                </Text>
              ) : null}

              {breakdownParts.length > 0 && (
                <Text style={[s.summaryMuted, { color: theme.textMuted }]}>
                  {breakdownParts.join('   ')}
                </Text>
              )}

              {airlineName ? (
                <Text
                  style={[
                    s.summaryText,
                    { color: theme.text, textAlign: isRTL ? 'right' : 'left' },
                  ]}
                >
                  {airlineName}
                </Text>
              ) : null}

              <View style={s.summaryLegs}>
                {titledLegs.length > 1 ? (
                  titledLegs.map((leg, i) => {
                    const last = titledLegs.length - 1;
                    const legName =
                      i === 0
                        ? t('outbound')
                        : i === last
                          ? t('return_leg')
                          : `${t('dd_extra_section')} ${i + 1}`;
                    return (
                      <Text
                        key={i}
                        style={[
                          s.summaryLegLine,
                          { color: theme.textMuted, textAlign: isRTL ? 'right' : 'left' },
                        ]}
                      >
                        {legName} · {legDurationLine(leg.segments, option.selfTransfer, t)}
                      </Text>
                    );
                  })
                ) : (
                  <Text
                    style={[
                      s.summaryLegLine,
                      { color: theme.textMuted, textAlign: isRTL ? 'right' : 'left' },
                    ]}
                  >
                    {formatDuration(totalDur)} · {stopsLabel}
                  </Text>
                )}
              </View>

              {(cabinStr || hasBaggage) && (
                <View style={s.badges}>
                  {cabinStr ? (
                    <View style={[s.badge, { borderColor: theme.cardBorder }]}>
                      <Text style={[s.badgeText, { color: theme.textMuted }]}>{cabinStr}</Text>
                    </View>
                  ) : null}
                  {hasBaggage ? (
                    <View style={[s.badge, { borderColor: theme.cardBorder }]}>
                      <Text style={[s.badgeText, { color: theme.textMuted }]}>{baggageStr}</Text>
                    </View>
                  ) : null}
                </View>
              )}
            </View>

            {/* ── Legs ── */}
            {option.legs.map((leg, legIdx) => {
              const segs = leg.segments ?? [];
              if (!segs.length) return null;
              const lastIdx = option.legs.length - 1;
              const legLabel =
                option.legs.length > 1
                  ? legIdx === 0
                    ? t('outbound')
                    : legIdx === lastIdx
                      ? t('return_leg')
                      : `${t('dd_extra_section')} ${legIdx + 1}`
                  : t('flight_leg');
              const dateStr = formatFlightWeekdayDate(
                segs[0].departureTime,
                segs[0].from?.code,
                timeDisplay,
                'en-US',
              );
              const dur = legDuration(segs);
              const legStopsLabel = formatLegStopsLabel(Math.max(0, segs.length - 1), t, {
                selfTransfer: !!option.selfTransfer,
              });

              return (
                <View key={legIdx} style={[s.legBlock, { borderTopColor: theme.cardBorder }]}>
                  {/* Leg header */}
                  <View style={s.legHeader}>
                    <Text style={[s.legTitle, { color: theme.text }]}>
                      {legLabel}
                    </Text>
                    <Text style={[s.legMeta, { color: theme.textMuted }]}>
                      {dateStr ? `${dateStr} · ` : ''}{formatDuration(dur)} · {legStopsLabel}
                    </Text>
                  </View>

                  {/* Segments */}
                  {segs.map((seg, segIdx) => {
                    const lo = layoverBetween(segs, segIdx);
                    const carrier =
                      resolveCarrierCode(seg.marketingCarrier?.code, seg.marketingCarrier?.name) ||
                      seg.marketingCarrier?.code ||
                      '';
                    const carrierName =
                      labelForCarrierCode(option, carrier) ||
                      (seg.marketingCarrier?.name || '').trim();
                    const segCabin = cabinLabel(seg.cabinClass, t);

                    return (
                      <View key={segIdx}>
                        {/* Layover divider */}
                        {segIdx > 0 && lo > 0 && (
                          <View style={[s.layoverRow, { backgroundColor: theme.controlBg }]}>
                            <Text style={[s.layoverText, { color: theme.textMuted }]}>
                              {t('layover_in')} {getAirportNameByCode(segs[segIdx - 1].to?.code, language)} · {formatDuration(lo)}
                            </Text>
                          </View>
                        )}

                        {/* Segment card */}
                        <View style={s.segRow}>
                          {/* Departure */}
                          <View style={s.segEndpoint}>
                            <Text style={[s.segTime, { color: theme.text }]}>
                              {formatFlightTime(seg.departureTime, seg.from?.code, timeDisplay, locale)}
                            </Text>
                            <Text style={[s.segAirport, { color: theme.textMuted }]}>
                              {getAirportNameByCode(seg.from?.code, language)}
                            </Text>
                          </View>

                          {/* Middle: line + duration (derive from times when scrape omits minutes) */}
                          <View style={s.segMiddle}>
                            <View style={[s.segLine, { backgroundColor: theme.cardBorder }]} />
                            <Text style={[s.segDuration, { color: theme.textMuted }]}>
                              {formatDuration(segmentDurationMinutes(seg))}
                            </Text>
                            <View style={[s.segLine, { backgroundColor: theme.cardBorder }]} />
                          </View>

                          {/* Arrival */}
                          <View style={[s.segEndpoint, s.segEndpointRight]}>
                            <Text style={[s.segTime, { color: theme.text }]}>
                              {formatFlightTime(seg.arrivalTime, seg.to?.code, timeDisplay, locale)}
                            </Text>
                            <Text style={[s.segAirport, { color: theme.textMuted }]}>
                              {getAirportNameByCode(seg.to?.code, language)}
                            </Text>
                          </View>
                        </View>

                        {/* Segment details line */}
                        <View style={[s.segDetails, isRTL && { flexDirection: 'row-reverse' }]}>
                          <AirlineLogo code={carrier} name={carrierName} size={24} />
                          <Text style={[s.segDetailText, { color: theme.textMuted, flex: 1 }]}>
                            {formatSegmentCarrierLine(carrierName, carrier, seg.flightNumber, segCabin)}
                          </Text>
                        </View>
                      </View>
                    );
                  })}
                </View>
              );
            })}
            {/* ── Available sellers ── */}
            {option.sellerOptions && option.sellerOptions.length > 0 && (
              <View style={[s.sellersBlockInline, { borderTopColor: theme.cardBorder }]}>
                <Text style={[s.sellersTitle, { color: theme.text }]}>{t('available_sellers')}</Text>
                {option.sellerOptions.map((seller, idx) => (
                  <View key={idx} style={[s.sellerRow, { borderColor: theme.cardBorder }]}>
                    <View style={s.sellerInfo}>
                      <Text style={[s.sellerCarrier, { color: theme.text }]}>
                        {seller.carrierCode ? resolveAirlineLabel(seller.carrierCode) : seller.provider || seller.vendorName || '—'}
                      </Text>
                      <Text style={[s.sellerMeta, { color: theme.textMuted }]}>
                        {getCurrencySymbol(seller.price.currency)} {seller.price.amount.toFixed(0)}
                        {seller.vendorName ? ` · ${seller.vendorName}` : ''}
                      </Text>
                    </View>
                    {seller.bookingUrl ? (
                      <TouchableOpacity
                        style={[s.sellerBookBtn, { backgroundColor: theme.buttonBg, borderRadius: theme.radiusMd }]}
                        onPress={() => Linking.openURL(seller.bookingUrl!)}
                        activeOpacity={0.8}
                      >
                        <Text style={[s.sellerBookText, { color: theme.buttonText, fontFamily: theme.fontBody }]}>{t('book_now')}</Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                ))}
              </View>
            )}
            {/* Multi-leg Book cards after itinerary so times/routes stay on screen first. */}
            {renderPerHopBookingSection()}
          </ScrollView>
          {/* Slim sticky strip only — full hop list scrolls above. */}
          {renderBookingFooter()}
        </View>
      </View>
    </Modal>
  );
}

// ─── Styles ─────────────────────────────────────────────────────────────────

const s = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  overlayFullScreen: {
    justifyContent: 'flex-start',
    alignItems: 'stretch',
    padding: 0,
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  card: {
    borderWidth: 1,
    overflow: 'hidden',
    flexDirection: 'column',
    minHeight: 0,
  },
  cardFullScreen: {
    flex: 1,
    width: '100%',
    borderWidth: 0,
    borderRadius: 0,
    minHeight: 0,
  },
  cardCentered: {
    borderRadius: 20,
    width: '100%',
    maxWidth: 520,
    minHeight: 0,
    flexShrink: 1,
  },

  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingTop: 4,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitle: { fontSize: 20, fontWeight: '700', flexShrink: 1, marginRight: 8 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  headerClose: { fontSize: 22, fontWeight: '400', lineHeight: 24 },
  shareBtn: { padding: 4 },
  sharedText: { fontSize: 13, fontWeight: '600' },

  // minHeight: 0 is required for nested flex scroll on RN Web — without it the
  // body grows under the sticky footer and clips hop cards / booking CTAs.
  scrollBody: { flex: 1, minHeight: 0, minWidth: 0 },
  scrollContent: { padding: 20, paddingBottom: 24, flexGrow: 1 },
  perHopSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    marginTop: 8,
    paddingTop: 16,
  },

  summaryBlock: {
    gap: 10,
    marginBottom: 8,
  },
  summaryTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 16,
  },
  summaryPriceCol: { flexShrink: 1, gap: 4 },
  price: { fontSize: 26, fontWeight: '700', fontVariant: ['tabular-nums'] as const },
  priceEstimateBlock: { gap: 6, maxWidth: 280 },
  estBadge: { alignSelf: 'flex-start', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6 },
  estBadgeText: { fontSize: 12, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5 },
  priceEstimateNote: { fontSize: 12, lineHeight: 16 },
  summaryText: { fontSize: 15, fontWeight: '600', lineHeight: 22 },
  summaryMuted: { fontSize: 14, lineHeight: 20 },
  summaryLegs: { gap: 6, marginTop: 2 },
  summaryLegLine: { fontSize: 14, lineHeight: 20 },

  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4, marginBottom: 8 },
  badge: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4 },
  badgeText: { fontSize: 12 },

  legBlock: { borderTopWidth: 1, paddingTop: 16, marginTop: 8 },
  legHeader: { marginBottom: 12 },
  legTitle: { fontSize: 16, fontWeight: '700' },
  legMeta: { fontSize: 13, marginTop: 2 },

  layoverRow: {
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
    marginVertical: 6,
    alignItems: 'center',
  },
  layoverText: { fontSize: 13 },

  segRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 4,
  },
  segEndpoint: { alignItems: 'center', width: 56 },
  segEndpointRight: { alignItems: 'center' },
  segTime: { fontSize: 18, fontWeight: '700' },
  segAirport: { fontSize: 12, marginTop: 2 },
  segMiddle: { flex: 1, flexDirection: 'row', alignItems: 'center', marginHorizontal: 8 },
  segLine: { flex: 1, height: 1 },
  segDuration: { fontSize: 12, marginHorizontal: 6 },
  segDetails: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8 },
  segDetailText: { fontSize: 12, textAlign: 'center' },

  sellersBlockInline: {
    borderTopWidth: 1,
    paddingTop: 16,
    marginTop: 8,
  },
  sellersTitle: {
    fontSize: 14,
    fontWeight: '700',
    marginBottom: 10,
    textTransform: 'uppercase',
    letterSpacing: 0.3,
  },
  sellerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 12,
    marginBottom: 8,
    gap: 8,
  },
  sellerInfo: { flex: 1, minWidth: 0 },
  sellerCarrier: { fontSize: 14, fontWeight: '600' },
  sellerMeta: { fontSize: 12, marginTop: 2 },
  sellerBookBtn: {
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 8,
  },
  sellerBookText: { fontSize: 14, fontWeight: '600' },

  footer: {
    padding: 20,
    borderTopWidth: 1,
    flexShrink: 0,
    flexGrow: 0,
    zIndex: 2,
  },
  footerCompact: {
    paddingHorizontal: 12,
    paddingVertical: 14,
  },
  splitHintFooter: {
    marginBottom: 0,
    marginTop: 4,
  },
  bookBtn: {
    paddingVertical: 14,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 48,
    marginTop: 10,
  },
  bookBtnCompact: {
    minHeight: 44,
    paddingVertical: 12,
  },
  bookBtnSpaced: { marginTop: 8 },
  dualBookingRow: { width: '100%', marginTop: 4 },
  bookBtnText: { color: '#fff', fontSize: 16, fontWeight: '600' },
  secondaryBtn: {
    marginTop: 8,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
  },
  secondaryBtnText: { fontSize: 15, fontWeight: '600' },
  bookThisHint: { fontSize: 13, lineHeight: 18, marginBottom: 10, textAlign: 'center' },
  resolveHint: { fontSize: 12, marginBottom: 6, textAlign: 'center' },
  legMatchedLine: { fontSize: 12, marginBottom: 4, textAlign: 'center' },
  verifyPanel: {
    marginTop: 12,
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
  },
  verifyTitle: { fontSize: 14, fontWeight: '700', marginBottom: 4 },
  verifyPrice: { fontSize: 16, fontWeight: '700', marginBottom: 2 },
  verifyMeta: { fontSize: 13, marginBottom: 4 },
  verifyError: { fontSize: 12, marginTop: 8, marginBottom: 4, textAlign: 'center', lineHeight: 17 },
  legBookingList: { gap: 10 },
  legBookingRow: { gap: 10, paddingBottom: 4 },
  legBookingCard: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    width: '100%',
  },
  legBookingCardCompact: {
    padding: 10,
  },
  legBookingCardHorizontal: {
    width: 300,
    maxWidth: '100%',
    flexShrink: 0,
  },
  legStep: {
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.3,
    textTransform: 'uppercase',
    marginBottom: 4,
  },
  legRoute: { fontSize: 15, fontWeight: '700' },
  legDate: { fontSize: 13, marginTop: 2, marginBottom: 4 },
  splitHint: { fontSize: 12, lineHeight: 17, marginBottom: 12, textAlign: 'center' },
  disclaimer: { marginTop: 14, fontSize: 12, textAlign: 'center', lineHeight: 17 },
});
