import React, { useCallback, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  Platform,
  type NativeSyntheticEvent,
  type NativeScrollEvent,
  type LayoutChangeEvent,
} from 'react-native';
import type { Theme } from '../theme/ThemeContext';
import type { FlightOption, FlightSegment } from '../types';
import { AirlineLogo } from './AirlineLogo';
import { formatFlightDesignator, labelForCarrierCode } from '../utils/displayAirlines';

/** Per-segment marketing (and operating when different) carriers for connecting legs. */
export function SegmentCarrierStrip({
  segments,
  option,
  theme,
  isRTL,
  t,
}: {
  segments: FlightSegment[];
  option: FlightOption;
  theme: Theme;
  isRTL?: boolean;
  t: (key: string) => string;
}) {
  if (!segments.length) return null;
  const needsStrip =
    segments.length > 1 ||
    segments.some(
      (s) =>
        s.operatingCarrier?.code &&
        s.operatingCarrier.code.toUpperCase() !== (s.marketingCarrier?.code || '').toUpperCase(),
    );
  if (!needsStrip) return null;

  // Few chips: wrap so TicketStub overflow:hidden cannot clip a third designator.
  // Longer itineraries: horizontal scroll with scrollbar + edge fade affordance.
  // Chip order always follows the itinerary (first hop first) — do not reverse for RTL.
  if (segments.length <= 2) {
    return (
      <View
        style={[s.wrapRow, isRTL && s.rowAlignEnd]}
        accessibilityRole="summary"
      >
        {segments.map((seg, index) => (
          <CarrierChip
            key={`${seg.marketingCarrier?.code || ''}-${seg.flightNumber}-${index}`}
            seg={seg}
            option={option}
            theme={theme}
            t={t}
          />
        ))}
      </View>
    );
  }

  return (
    <ScrollableCarrierStrip segments={segments} option={option} theme={theme} isRTL={isRTL} t={t} />
  );
}

function CarrierChip({
  seg,
  option,
  theme,
  t,
}: {
  seg: FlightSegment;
  option: FlightOption;
  theme: Theme;
  t: (key: string) => string;
}) {
  const mkt = (seg.marketingCarrier?.code || '').toUpperCase();
  const op = (seg.operatingCarrier?.code || '').toUpperCase();
  const showOp = !!(op && op !== mkt);
  const designator = formatFlightDesignator(mkt, seg.flightNumber);
  const mktName = labelForCarrierCode(option, mkt) || seg.marketingCarrier?.name;
  return (
    <View style={[s.chip, { backgroundColor: theme.screenBg, borderColor: theme.cardBorder }]}>
      <AirlineLogo code={mkt} name={mktName} size={26} />
      <View style={s.chipText}>
        <Text style={[s.flight, { color: theme.text, fontFamily: theme.fontBody }]} numberOfLines={1}>
          {designator || mkt}
        </Text>
        {showOp ? (
          <Text style={[s.operated, { color: theme.textMuted, fontFamily: theme.fontBody }]} numberOfLines={1}>
            {t('operated_by')} {labelForCarrierCode(option, op) || op}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function ScrollableCarrierStrip({
  segments,
  option,
  theme,
  isRTL,
  t,
}: {
  segments: FlightSegment[];
  option: FlightOption;
  theme: Theme;
  isRTL?: boolean;
  t: (key: string) => string;
}) {
  const [viewportW, setViewportW] = useState(0);
  const [contentW, setContentW] = useState(0);
  const [offsetX, setOffsetX] = useState(0);
  const canScroll = contentW > viewportW + 2;
  const atStart = offsetX <= 2;
  const atEnd = offsetX + viewportW >= contentW - 2;
  const showStartFade = canScroll && !atStart;
  const showEndFade = canScroll && !atEnd;
  const fadeColor = theme.cardBg;

  const onScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    setOffsetX(e.nativeEvent.contentOffset.x);
  }, []);

  const onLayout = useCallback((e: LayoutChangeEvent) => {
    setViewportW(e.nativeEvent.layout.width);
  }, []);

  return (
    <View
      style={[s.scrollWrap, isRTL && s.rowAlignEnd]}
      onLayout={onLayout}
      // Keep hop order LTR even inside Hebrew pages (same rule as JourneyRouteBar).
      {...(Platform.OS === 'web' ? ({ dir: 'ltr' } as object) : null)}
    >
      <ScrollView
        horizontal
        nestedScrollEnabled
        showsHorizontalScrollIndicator
        style={s.scroll}
        contentContainerStyle={s.scrollRow}
        onScroll={onScroll}
        scrollEventThrottle={16}
        onContentSizeChange={(w) => setContentW(w)}
      >
        {segments.map((seg, index) => (
          <CarrierChip
            key={`${seg.marketingCarrier?.code || ''}-${seg.flightNumber}-${index}`}
            seg={seg}
            option={option}
            theme={theme}
            t={t}
          />
        ))}
      </ScrollView>
      {showStartFade ? (
        <View
          pointerEvents="none"
          style={[
            s.fade,
            s.fadeLeft,
            Platform.OS === 'web'
              ? ({
                  backgroundImage: `linear-gradient(to right, ${fadeColor}, transparent)`,
                } as object)
              : { backgroundColor: fadeColor, opacity: 0.9 },
          ]}
        />
      ) : null}
      {showEndFade ? (
        <View
          pointerEvents="none"
          style={[
            s.fade,
            s.fadeRight,
            Platform.OS === 'web'
              ? ({
                  backgroundImage: `linear-gradient(to left, ${fadeColor}, transparent)`,
                } as object)
              : { backgroundColor: fadeColor, opacity: 0.9 },
          ]}
        />
      ) : null}
    </View>
  );
}

const s = StyleSheet.create({
  wrapRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 6,
    alignSelf: 'stretch',
    maxWidth: '100%',
  },
  rowAlignEnd: {
    justifyContent: 'flex-end',
    alignSelf: 'stretch',
  },
  scrollWrap: {
    marginTop: 6,
    alignSelf: 'stretch',
    maxWidth: '100%',
    position: 'relative',
  },
  scroll: {
    alignSelf: 'stretch',
    maxWidth: '100%',
  },
  scrollRow: {
    flexDirection: 'row',
    gap: 8,
    paddingRight: 12,
    alignItems: 'center',
  },
  fade: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 28,
    zIndex: 1,
  },
  fadeLeft: { left: 0 },
  fadeRight: { right: 0 },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 220,
    flexShrink: 0,
  },
  chipText: { flexShrink: 1, minWidth: 0 },
  flight: { fontSize: 12, fontWeight: '600' },
  operated: { fontSize: 10, marginTop: 1 },
});
