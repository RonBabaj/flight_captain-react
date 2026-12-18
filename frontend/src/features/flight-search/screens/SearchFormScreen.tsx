import React, { useState, useEffect } from 'react';
import { StyleSheet, ScrollView, View, KeyboardAvoidingView, Platform } from 'react-native';
import type { CreateSearchSessionRequest } from '../../../types';
import { ANYWHERE_CODE } from '../../../types';
import { searchActions, useSearchStore } from '../../../store';
import { useTheme } from '../../../theme/ThemeContext';
import { useLocale } from '../../../context/LocaleContext';
import { SearchFormContent } from '../components/SearchFormContent';
import { SearchLoadingOverlay } from '../../../components/SearchLoadingOverlay';
import { getCachedSearch, setCachedSearch } from '../../../utils/searchCache';
import { clearSharedLinkCache } from '../../../utils/sharedLinkCache';
import { useSearchParams, updateSearchUrl, parseSearchParamsFromUrl } from '../../../hooks/useSearchParams';
import { clampExploreSearchDates } from '../../../utils/bookableDates';
import { flushActiveAutocomplete } from '../../../utils/placeSearch';
import { classicSearchPayload } from '../../../utils/skyscanner';
import { useBreakpoint, useContentGutter } from '../../../hooks/useResponsive';
import { layout } from '../../../theme/tokens';
import { screenError } from '../../../utils/screenError';
import { goToSearchResults } from '../../../navigation/goToSearchResults';
import { useAuth } from '../../../context/AuthContext';
import { fetchAccountProfile, fetchSavedFilters } from '../../../api/account';
import type { SearchFilters } from '../../../store/searchStore';

const defaultParams: CreateSearchSessionRequest = {
  origin: '',
  destination: '',
  departureDate: '',
  returnDate: '',
  cabinClass: 'ECONOMY',
  cabinPreference: 'ECONOMY',
  includeCheckedBag: false,
  adults: 1,
  children: 0,
  infants: 0,
  currency: 'USD',
  locale: 'en-US',
};

export function SearchFormScreen({ navigation }: { navigation: any }) {
  const { theme } = useTheme();
  const { currency, locale, t } = useLocale();
  const { isSignedIn, token } = useAuth();
  const { paramsFromUrl, updateUrl } = useSearchParams();
  const breakpoint = useBreakpoint();
  const gutter = useContentGutter();
  const [tripType, setTripType] = useState<'one-way' | 'round-trip'>('round-trip');
  const [params, setParams] = useState<CreateSearchSessionRequest>(() => {
    const cached = getCachedSearch();
    const fromUrl = paramsFromUrl;
    const merged = { ...defaultParams, ...cached, ...fromUrl };
    const cabin = merged.cabinClass;
    const cabinClass =
      cabin === 'ECONOMY' || cabin === 'PREMIUM_ECONOMY' || cabin === 'BUSINESS' || cabin === 'FIRST'
        ? cabin
        : 'ECONOMY';
    return {
      ...merged,
      cabinClass,
      cabinPreference: cabinClass,
      adults: merged.adults ?? 1,
      children: merged.children ?? 0,
      infants: merged.infants ?? 0,
    };
  });

  useEffect(() => {
    let cancelled = false;
    if (!isSignedIn || !token) return;
    const fromUrl = paramsFromUrl;
    const cached = getCachedSearch();
    (async () => {
      try {
        const [saved, profile] = await Promise.all([
          fetchSavedFilters(token),
          fetchAccountProfile(token).catch(() => null),
        ]);
        if (cancelled) return;
        setParams((prev) => {
          const next = { ...prev };
          // URL / last-search cache win when they already set passenger/cabin fields.
          if (fromUrl.adults == null && cached?.adults == null) next.adults = saved.adults ?? next.adults;
          if (fromUrl.children == null && cached?.children == null) next.children = saved.children ?? next.children;
          if (fromUrl.infants == null && cached?.infants == null) next.infants = saved.infants ?? next.infants;
          if (!fromUrl.cabinClass && !cached?.cabinClass) {
            const cabin = saved.cabinClass || next.cabinClass || 'ECONOMY';
            next.cabinClass = cabin;
            next.cabinPreference = cabin;
          }
          if (!next.origin?.trim() && !fromUrl.origin && !cached?.origin && profile?.homeAirport) {
            next.origin = profile.homeAirport;
          }
          return next;
        });
        const raw = (saved.filters ?? {}) as Partial<SearchFilters>;
        const filterPatch: Partial<SearchFilters> = {};
        if (raw.maxStops !== undefined) filterPatch.maxStops = raw.maxStops ?? null;
        if (Array.isArray(raw.airlines)) filterPatch.airlines = raw.airlines;
        if (raw.departureAfter) filterPatch.departureAfter = raw.departureAfter;
        if (raw.departureBefore) filterPatch.departureBefore = raw.departureBefore;
        if (raw.maxDurationMinutes != null) filterPatch.maxDurationMinutes = raw.maxDurationMinutes;
        if (Object.keys(filterPatch).length > 0) {
          searchActions.setFilters(filterPatch);
        }
      } catch {
        // ignore — form keeps hardcoded defaults
      }
    })();
    return () => {
      cancelled = true;
    };
    // Intentionally once per signed-in session token; URL is read at effect start.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSignedIn, token]);

  useEffect(() => {
    const sid = paramsFromUrl.sessionId;
    if (!sid || typeof window === 'undefined') return;
    // Shared-link recovery only: cold open on SearchForm with a sessionId in the URL
    // and nothing in the store. Pass the real sessionId — navigating with '' used to
    // make mergeDeepLinkParams drop the URL id and hang Chrome shared links forever.
    const st = useSearchStore.getState();
    if (st.sessionId || st.status === 'PENDING' || st.params) return;
    navigation.navigate('Results', { sessionId: sid });
  }, [paramsFromUrl.sessionId, navigation]);

  // Do not merge URL on every render — that overwrote destination when switching Anywhere → real airport
  // while the URL still had destination=ANYWHERE. Re-apply from URL only on browser history navigation.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      const url = parseSearchParamsFromUrl();
      if (url.origin || url.destination || url.departureDate) {
        setParams((prev) => ({ ...prev, ...url }));
        setTripType(url.returnDate ? 'round-trip' : 'one-way');
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const storeStatus = useSearchStore((s) => s.status);
  const storeSessionId = useSearchStore((s) => s.sessionId);

  // Web sometimes keeps SearchForm focused after beginSearch; escape to Results.
  useEffect(() => {
    if (storeStatus !== 'PENDING' || storeSessionId) return;
    const p = useSearchStore.getState().params;
    if (!p?.origin?.trim() || !p?.destination?.trim() || !p?.departureDate?.trim()) return;
    const state = navigation.getState?.();
    const current = state?.routes?.[state.index ?? 0];
    if (current?.name !== 'SearchForm') return;
    const urlState = { ...p, sessionId: undefined, optionId: undefined, flightId: undefined };
    goToSearchResults(navigation, { sessionId: '', searchNonce: Date.now() }, urlState);
  }, [storeStatus, storeSessionId, navigation]);

  const update = <K extends keyof CreateSearchSessionRequest>(
    key: K,
    value: CreateSearchSessionRequest[K]
  ) => {
    setParams((prev) => {
      const next = { ...prev, [key]: value };
      if (key === 'destination' && typeof value === 'string') {
        const v = value.trim().toUpperCase();
        if (v && v !== ANYWHERE_CODE) {
          updateSearchUrl({
            origin: next.origin,
            destination: v,
            departureDate: next.departureDate,
            returnDate: next.returnDate,
            adults: next.adults,
            children: next.children,
            currency: next.currency,
            cabinClass: next.cabinClass,
          });
        }
      }
      return next;
    });
  };

  const handleSearch = async () => {
    await flushActiveAutocomplete();

    if (!params.origin.trim() || !params.destination.trim()) {
      setError(t('please_fill_origin_destination'));
      return;
    }

    const destUpper = params.destination.trim().toUpperCase();

    // Country / city → unified search with multi-airport fan-out (COUNTRY:JM → KIN, MBJ, …).
    // "Anywhere" alone uses Explore (cheapest destinations worldwide).
    if (destUpper === ANYWHERE_CODE) {
      const dr = clampExploreSearchDates(
        params.departureDate || undefined,
        params.returnDate || undefined,
        tripType === 'round-trip',
      );
      navigation.navigate('Explore', {
        origin: params.origin.trim().toUpperCase(),
        departureDate: dr.departureDate,
        returnDate: tripType === 'one-way' ? undefined : dr.returnDate || undefined,
        adults: params.adults ?? 1,
        currency: currency || 'USD',
        searchNonce: Date.now(),
      });
      return;
    }

    if (!params.departureDate) {
      setError(t('please_fill_origin_destination'));
      return;
    }
    if (tripType === 'round-trip' && !params.returnDate) {
      setError(t('please_choose_return'));
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const cabin: CreateSearchSessionRequest['cabinClass'] =
        params.cabinClass === 'ECONOMY' || params.cabinClass === 'PREMIUM_ECONOMY' ||
        params.cabinClass === 'BUSINESS' || params.cabinClass === 'FIRST'
          ? params.cabinClass
          : 'ECONOMY';
      const payload: CreateSearchSessionRequest = classicSearchPayload(params, {
        origin: params.origin.trim().toUpperCase(),
        destination: params.destination.trim().toUpperCase(),
        returnDate: tripType === 'one-way' ? undefined : params.returnDate || undefined,
        cabinClass: cabin,
        cabinPreference: cabin as CreateSearchSessionRequest['cabinPreference'],
        includeCheckedBag: false,
        currency: currency || 'USD',
        locale: locale || 'en-US',
      });
      setCachedSearch(payload);
      // Optimistic navigation: create the session after the Results screen mounts.
      // beginSearch bumps generation + clears prior results so a late poll cannot
      // paint the previous route under the new summary header.
      clearSharedLinkCache();
      searchActions.beginSearch(payload);
      const urlState = {
        ...payload,
        sessionId: undefined,
        optionId: undefined,
        flightId: undefined,
      };
      updateUrl(urlState);
      goToSearchResults(navigation, { sessionId: '', searchNonce: Date.now() }, urlState);
    } catch (e) {
      setError(screenError(e, t('search_failed')));
    } finally {
      setLoading(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: theme.screenBg }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        style={{ flex: 1 }}
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={[
          styles.content,
          {
            paddingHorizontal: gutter,
            maxWidth: breakpoint === 'desktop' ? 560 : 520,
          },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        <SearchFormContent
          params={params}
          update={update}
          tripType={tripType}
          setTripType={setTripType}
          onSearch={handleSearch}
          loading={loading}
          error={error}
        />
      </ScrollView>
      <SearchLoadingOverlay
        visible={loading}
        origin={params.origin || undefined}
        destination={params.destination || undefined}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 20, paddingBottom: 48, maxWidth: 640, alignSelf: 'center', width: '100%' },
});
