import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  Animated,
  ScrollView,
  Modal,
  Pressable,
  Linking,
  Alert,
} from 'react-native';
import { AppIcon } from '../../../components/AppIcon';
import { useNavigation } from '@react-navigation/native';
import type { FlightOption, MonetaryAmount, SearchProgress, SearchSessionResultsResponse } from '../../../types';
import type { CreateSearchSessionRequest, ExtraSearchLeg } from '../../../types';
import { isSearchNearComplete } from '../../../types';
import { ANYWHERE_CODE } from '../../../types';
import { useTheme } from '../../../theme/ThemeContext';
import { useLocale } from '../../../context/LocaleContext';
import { useSearchStore, searchActions, isCurrentSearchGeneration } from '../../../store';
import {
  getSearchSessionResults,
  createSearchSessionWithRetry,
  searchParamsMatch,
  invalidateSearchSessionResultsCache,
} from '../../../api';
import { setCachedSearch } from '../../../utils/searchCache';
import { screenError } from '../../../utils/screenError';
import { useBreakpoint, useContentGutter, useIsDesktop } from '../../../hooks/useResponsive';
import { layout as layoutTokens } from '../../../theme/tokens';
import { motion, useReducedMotion } from '../../../theme/motion';
import { useSearchParams, parseSearchParamsFromUrl } from '../../../hooks/useSearchParams';
import { useRuntimeConfig } from '../../../context/RuntimeConfigContext';
import { mergeDeepLinkParams, logDeepLinkDiagnostics } from '../../../utils/deepLinkParams';
import { clearSharedLinkCache, readSharedLinkCache } from '../../../utils/sharedLinkCache';
import { SortBar } from '../components/SortBar';
import { FiltersPanel } from '../components/FiltersPanel';
import { FlightDetailsModal } from '../components/FlightDetailsModal';
import { FlightResultCard } from '../components/FlightResultCard';
import { SearchFormContent } from '../components/SearchFormContent';
import { DynamicDestinationsFormContent } from '../../dynamic-destinations/components/DynamicDestinationsFormContent';
import {
  DestinationMoodBanner,
  DestinationMoodStrip,
  collectTripDestinationCodes,
} from '../../../components/DestinationMoodBanner';
import {
  addExtraDestinationLeg,
  isDynamicDestinationsSearch,
  patchDynamicDestinationsParams,
  patchExtraLeg,
  removeExtraDestinationLeg,
  validateDynamicDestinationsSearch,
} from '../../../utils/dynamicDestinations';
import { clampExploreSearchDates } from '../../../utils/bookableDates';
import { classicSearchPayload } from '../../../utils/skyscanner';
import { matchesStopsFilter } from '../../../utils/itineraryStops';
import { distinctMarketingCarriers } from '../../../utils/displayAirlines';
import { flushActiveAutocomplete } from '../../../utils/placeSearch';
import { buildResultsSearchSummary } from '../../../utils/searchSummaryDisplay';
import { openHubMainLeg, openHubPositioningLeg } from '../../../utils/positioningHubLinks';
import {
  findCheapestOptionForParams,
  POSITIONING_HUB_AIRPORTS,
} from '../../../utils/positioningSearch';
import { SearchProgressBanner } from '../../../components/search/SearchProgressBanner';
import { SearchSourcesBanner } from '../../../components/search/SearchSourcesBanner';
import { SearchSummaryBar } from '../../../components/search/SearchSummaryBar';
import { ResultsSkeletonList } from '../components/ResultsSkeleton';
import { StaggeredEntrance } from '../../../ui/StaggeredEntrance';
import { SearchStatusBanner } from '../../../ui/SearchStatusBanner';
import { EditSearchModal } from '../../../components/search/EditSearchModal';
import { HubRouteSummaryModal } from '../../../components/search/HubRouteSummaryModal';
import { CheaperCitiesSection } from '../components/CheaperCitiesSection';
import { goToSearchResults } from '../../../navigation/goToSearchResults';
import { useAuth } from '../../../context/AuthContext';
import {
  deleteSavedFlight,
  fetchSavedFilters,
  fetchSavedFlights,
  flightFingerprint,
  putSavedFilters,
  saveFlight,
} from '../../../api/account';
import type { SearchFilters } from '../../../store/searchStore';


/** Snapshot generation for async work that must not clobber a newer search. */
function currentGeneration(): number {
  return useSearchStore.getState().searchGeneration;
}

type PositioningOption = {
  hubAirport: string;
  positioningPrice: MonetaryAmount;
  hubFlightPrice: MonetaryAmount;
  totalPrice: MonetaryAmount;
  savings: MonetaryAmount;
  positioningSessionId: string;
  positioningOptionId: string;
  hubSessionId: string;
  hubOptionId: string;
};

const defaultFormParams: CreateSearchSessionRequest = {
  origin: '',
  destination: '',
  departureDate: '',
  returnDate: '',
  returnOrigin: '',
  returnDestination: '',
  extraLegs: [],
  cabinClass: 'ECONOMY',
  cabinPreference: 'ECONOMY',
  includeCheckedBag: false,
  adults: 1,
  children: 0,
  infants: 0,
  currency: 'USD',
  locale: 'en-US',
};

/** Cheapest-first: deprioritize Kiwi virtual interlining so GF2/Skyscanner connections surface first. */
const SELF_TRANSFER_PRICE_PENALTY_USD = 45;

/** Weighted score for "Best": lower is better (price + stops penalty + duration penalty). */
function bestScore(opt: FlightOption, maxPrice: number, maxDuration: number): number {
  const priceNorm = maxPrice > 0 ? opt.price.amount / maxPrice : 0;
  const stops = opt.legs.reduce((acc, leg) => acc + Math.max(0, leg.segments.length - 1), 0);
  const stopsPenalty = stops * 0.15; // 0, 0.15, 0.3, ...
  const durationNorm = maxDuration > 0 ? opt.durationMinutes / maxDuration : 0;
  const durationPenalty = durationNorm * 0.2;
  return priceNorm + stopsPenalty + durationPenalty;
}

function sortResults(
  results: FlightOption[],
  sortField: 'price' | 'duration' | 'best',
  sortOrder: 'asc' | 'desc'
): FlightOption[] {
  return [...results].sort((a, b) => {
    if (sortField === 'price') {
      const adj = (o: FlightOption) =>
        o.price.amount + (o.selfTransfer ? SELF_TRANSFER_PRICE_PENALTY_USD : 0);
      const diff = adj(a) - adj(b);
      return sortOrder === 'asc' ? diff : -diff;
    }
    if (sortField === 'duration') {
      const diff = a.durationMinutes - b.durationMinutes;
      return sortOrder === 'asc' ? diff : -diff;
    }
    // best: weighted score (price + stops + duration); lower is better
    const maxPrice = Math.max(...results.map((r) => r.price.amount), 1);
    const maxDuration = Math.max(...results.map((r) => r.durationMinutes), 1);
    const scoreA = bestScore(a, maxPrice, maxDuration);
    const scoreB = bestScore(b, maxPrice, maxDuration);
    return scoreA - scoreB;
  });
}

export function ResultsScreen({ route }: { route: { params: Record<string, unknown> } }) {
  const { theme } = useTheme();
  const { currency, locale, t, isRTL, language } = useLocale();
  const { isSignedIn, token } = useAuth();
  const runtimeConfig = useRuntimeConfig();
  const { updateUrl, paramsFromUrl } = useSearchParams();
  const navigation = useNavigation<any>();
  const breakpoint = useBreakpoint();
  const isDesktop = useIsDesktop();
  const gutter = useContentGutter();
  const resultsGutter =
    breakpoint === 'desktop' ? layoutTokens.resultsGutterDesktop : breakpoint === 'tablet' ? 20 : gutter;
  const reducedMotion = useReducedMotion();
  const {
    params: storeParams,
    sessionId: storeSessionId,
    results,
    status,
    error: storeError,
    sortField,
    sortOrder,
    filters,
    providerStats,
  } = useSearchStore();
  const [savedFingerprints, setSavedFingerprints] = useState<Set<string>>(() => new Set());
  const [saveFlightBusyId, setSaveFlightBusyId] = useState<string | null>(null);
  const [saveFiltersBusy, setSaveFiltersBusy] = useState(false);
  const [saveFiltersDone, setSaveFiltersDone] = useState(false);
  const appliedSavedFiltersRef = useRef(false);
  const isDynamicDestinations = useMemo(() => {
    if (isDynamicDestinationsSearch(storeParams)) return true;
    let nav: { getState?: () => { routeNames?: string[] } | undefined; getParent?: () => unknown } | undefined =
      navigation;
    while (nav) {
      const routeNames = nav.getState?.()?.routeNames;
      if (Array.isArray(routeNames) && routeNames.includes('DynamicDestinationsForm')) {
        return true;
      }
      nav = nav.getParent?.() as typeof nav;
    }
    return false;
  }, [navigation, storeParams]);

  // Portable deep links: merge live URL + React Navigation route params. On iOS
  // WebKit the address bar can lose query params after history sync while
  // route.params still holds sessionId/optionId from the original shared URL.
  const deepLinkParams = mergeDeepLinkParams(route.params);
  // Prefer deep-link merge (URL + route + sessionStorage stash). Do not re-spread
  // paramsFromUrl on top — an emptied address bar would wipe a recovered sessionId.
  const mergedSearchParams = deepLinkParams;

  const routeSessionId = typeof deepLinkParams.sessionId === 'string' ? deepLinkParams.sessionId.trim() : '';
  const urlSessionId = typeof mergedSearchParams.sessionId === 'string' ? mergedSearchParams.sessionId.trim() : '';
  /**
   * beginSearch leaves PENDING + sessionId=null. While that is active, ignore any
   * sessionId still sitting in the URL/route/stash (Dynamic Destinations used to leave
   * the previous id in the query string; React Navigation can also re-inject it).
   * Shared deep links never arrive in PENDING — they open with a null store status
   * and should still hydrate from the link sessionId.
   */
  const freshInAppSearch = status === 'PENDING' && !storeSessionId;
  const hasSharedSessionInLink = !freshInAppSearch && !!(routeSessionId || urlSessionId);

  const sessionId = freshInAppSearch
    ? ''
    : (storeSessionId || routeSessionId || urlSessionId || '');
  const searchNonce = (route.params as any)?.searchNonce ?? 0;
  const prevSessionIdRef = useRef<string | null>(null);
  const [detailsOption, setDetailsOption] = useState<FlightOption | null>(null);
  const pendingOptionIdRef = useRef<string | undefined>(
    typeof mergedSearchParams.optionId === 'string' ? mergedSearchParams.optionId : undefined
  );
  // flightId is the canonical fingerprint — survives session re-creation for shared links
  const pendingFlightIdRef = useRef<string | undefined>(
    typeof mergedSearchParams.flightId === 'string' ? mergedSearchParams.flightId : undefined
  );
  // Skip paramsMatch cache guard while hydrating a shared link — partial/stale URL
  // search fields must not block loading the server-side session snapshot.
  const sharedLinkHydrationRef = useRef(hasSharedSessionInLink && !storeSessionId);
  // Keep the ref in sync when sessionId appears a frame late (Chrome address-bar strip).
  if (hasSharedSessionInLink && !storeSessionId) {
    sharedLinkHydrationRef.current = true;
  }
  const deepLinkLoggedRef = useRef(false);
  const creatingSessionRef = useRef(false);
  const emptyRetryRef = useRef(false);
  const [bootstrappingSession, setBootstrappingSession] = useState(false);
  /** True only while backend searchProgress.phase === 'finalizing' (results imminent). */
  const [searchNearComplete, setSearchNearComplete] = useState(false);
  /** Live provider completion for the incremental loading bar. */
  const [searchProgress, setSearchProgress] = useState<SearchProgress | null>(null);
  const searchProgressRef = useRef<SearchProgress | null>(null);
  const [showFiltersModal, setShowFiltersModal] = useState(false);
  const [showEditSearchModal, setShowEditSearchModal] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!isSignedIn || !token) {
      setSavedFingerprints(new Set());
      return;
    }
    (async () => {
      try {
        const list = await fetchSavedFlights(token);
        if (cancelled) return;
        setSavedFingerprints(new Set(list.map((f) => f.fingerprint).filter(Boolean)));
      } catch {
        // ignore — save buttons still work
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isSignedIn, token]);

  useEffect(() => {
    let cancelled = false;
    if (!isSignedIn || !token || appliedSavedFiltersRef.current) return;
    const filtersAreDefault =
      filters.maxStops == null &&
      (!filters.airlines || filters.airlines.length === 0) &&
      !filters.departureAfter &&
      !filters.departureBefore &&
      filters.maxDurationMinutes == null;
    if (!filtersAreDefault) {
      appliedSavedFiltersRef.current = true;
      return;
    }
    (async () => {
      try {
        const saved = await fetchSavedFilters(token);
        if (cancelled) return;
        const next: Partial<SearchFilters> = {};
        const raw = (saved.filters ?? {}) as Partial<SearchFilters>;
        if (raw.maxStops !== undefined) next.maxStops = raw.maxStops ?? null;
        if (Array.isArray(raw.airlines)) next.airlines = raw.airlines;
        if (raw.departureAfter) next.departureAfter = raw.departureAfter;
        if (raw.departureBefore) next.departureBefore = raw.departureBefore;
        if (raw.maxDurationMinutes != null) next.maxDurationMinutes = raw.maxDurationMinutes;
        if (Object.keys(next).length > 0) {
          searchActions.setFilters(next);
        }
      } catch {
        // ignore
      } finally {
        appliedSavedFiltersRef.current = true;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isSignedIn, token, filters.maxStops, filters.airlines, filters.departureAfter, filters.departureBefore, filters.maxDurationMinutes]);

  const handleSaveFilters = useCallback(async () => {
    if (!isSignedIn || !token) {
      navigation.navigate('Login');
      return;
    }
    setSaveFiltersBusy(true);
    setSaveFiltersDone(false);
    try {
      await putSavedFilters(token, {
        adults: storeParams?.adults ?? 1,
        children: storeParams?.children ?? 0,
        infants: storeParams?.infants ?? 0,
        cabinClass: storeParams?.cabinClass ?? 'ECONOMY',
        filters: {
          maxStops: filters.maxStops,
          airlines: filters.airlines,
          departureAfter: filters.departureAfter,
          departureBefore: filters.departureBefore,
          maxDurationMinutes: filters.maxDurationMinutes,
        },
      });
      setSaveFiltersDone(true);
      setTimeout(() => setSaveFiltersDone(false), 2000);
    } catch {
      // keep quiet; user can retry
    } finally {
      setSaveFiltersBusy(false);
    }
  }, [isSignedIn, token, storeParams, filters, navigation]);

  const handleToggleSaveFlight = useCallback(
    async (option: FlightOption) => {
      if (!isSignedIn || !token) {
        navigation.navigate('Login');
        return;
      }
      const fp = flightFingerprint(option);
      if (!fp) return;
      setSaveFlightBusyId(option.id);
      try {
        if (savedFingerprints.has(fp)) {
          await deleteSavedFlight(token, { fingerprint: fp });
          setSavedFingerprints((prev) => {
            const next = new Set(prev);
            next.delete(fp);
            return next;
          });
        } else {
          const origin =
            storeParams?.origin ||
            option.legs?.[0]?.segments?.[0]?.from?.code ||
            '';
          const destination =
            storeParams?.destination ||
            option.legs?.[0]?.segments?.slice(-1)?.[0]?.to?.code ||
            '';
          await saveFlight(token, {
            fingerprint: fp,
            origin,
            destination,
            departureDate: storeParams?.departureDate,
            returnDate: storeParams?.returnDate || undefined,
            summary: origin && destination ? `${origin} → ${destination}` : undefined,
            priceAmount: option.price?.amount,
            priceCurrency: option.price?.currency,
            snapshot: option,
          });
          setSavedFingerprints((prev) => new Set(prev).add(fp));
        }
      } catch {
        // ignore
      } finally {
        setSaveFlightBusyId(null);
      }
    },
    [isSignedIn, token, savedFingerprints, storeParams, navigation],
  );

  const filtersPanelSaveProps = isSignedIn
    ? {
        onSaveFilters: handleSaveFilters,
        saveFiltersBusy,
        saveFiltersDone,
        saveFiltersLabel: saveFiltersDone ? t('account_save_filters_done') : t('account_save_filters'),
      }
    : {
        onSaveFilters: handleSaveFilters,
        saveFiltersLabel: t('account_save_filters_sign_in'),
      };

  // Start visible — opacity 0 on first paint caused a blank (white) Results screen during PENDING.
  const fadeAnim = useRef(new Animated.Value(1)).current;
  const [resultsHasMore, setResultsHasMore] = useState(false);
  const [resultsTotal, setResultsTotal] = useState<number | undefined>(undefined);
  const [loadingMoreResults, setLoadingMoreResults] = useState(false);
  const resultsNextOffsetRef = useRef(0);
  const RESULTS_PAGE_SIZE = 50;

  const syncResultsPagination = useCallback((res: SearchSessionResultsResponse) => {
    const total = res.totalResults ?? res.results?.length ?? 0;
    const loaded = (res.offset ?? 0) + (res.results?.length ?? 0);
    setResultsTotal(total > 0 ? total : undefined);
    setResultsHasMore(!!res.hasMore || loaded < total);
    resultsNextOffsetRef.current = loaded;
  }, []);

  useEffect(() => {
    setResultsHasMore(false);
    setResultsTotal(undefined);
    resultsNextOffsetRef.current = 0;
    setLoadingMoreResults(false);
  }, [sessionId, searchNonce]);

  // Only clear the empty-retry latch for a brand-new user search (searchNonce bump
  // from Edit Search / form), not when beginSearch briefly sets PENDING without a
  // sessionId — that reset previously allowed COMPLETE-empty → restart forever.
  const prevSearchNonceRef = useRef(searchNonce);
  useEffect(() => {
    if (searchNonce !== prevSearchNonceRef.current) {
      prevSearchNonceRef.current = searchNonce;
      emptyRetryRef.current = false;
    }
  }, [searchNonce]);

  const restartFreshSearch = useCallback(
    (params: Partial<CreateSearchSessionRequest>, staleSessionId?: string) => {
      const origin = (params.origin ?? '').trim();
      const destination = (params.destination ?? '').trim();
      const departureDate = (params.departureDate ?? '').trim();
      if (!origin || !destination || !departureDate || emptyRetryRef.current) return false;

      emptyRetryRef.current = true;
      const sid = staleSessionId ?? sessionId;
      if (sid) invalidateSearchSessionResultsCache(sid);

      const merged = {
        ...defaultFormParams,
        ...params,
        origin: origin.toUpperCase(),
        destination: destination.toUpperCase(),
        departureDate,
        returnDate: params.returnDate ? String(params.returnDate) : undefined,
      } as CreateSearchSessionRequest;

      const retryPayload = isDynamicDestinationsSearch(merged)
        ? {
            ...merged,
            returnOrigin: (merged.returnOrigin || '').trim().toUpperCase(),
            returnDestination: (merged.returnDestination || merged.origin).trim().toUpperCase(),
            extraLegs: merged.extraLegs ?? [],
          }
        : classicSearchPayload(merged, {
            origin: merged.origin,
            destination: merged.destination,
            departureDate: merged.departureDate,
            returnDate: merged.returnDate,
          });

      searchActions.beginSearch(retryPayload);
      clearSharedLinkCache();
      updateUrl({ ...retryPayload, sessionId: undefined, optionId: undefined, flightId: undefined });
      creatingSessionRef.current = false;
      navigation.setParams({ sessionId: '', optionId: '', searchNonce: Date.now() });
      return true;
    },
    [sessionId, updateUrl, navigation],
  );

  // iOS WebKit can deliver sessionId one frame late. If bootstrap already called
  // beginSearch (PENDING, no sessionId), the poll guard would block forever —
  // infinite "Comparing prices…" skeletons. Mark hydration and clear bootstrap residue.
  useEffect(() => {
    if (!sessionId || storeSessionId) return;
    sharedLinkHydrationRef.current = true;
    const st = useSearchStore.getState();
    if (st.status === 'PENDING' && !st.sessionId) {
      creatingSessionRef.current = false;
      setBootstrappingSession(false);
      useSearchStore.setState({ status: null, error: null });
    }
  }, [sessionId, storeSessionId]);

  // Keep pending flight refs aligned when iOS WebKit delivers params via route.params
  // after remount, or when pageshow refreshes the URL query string.
  useEffect(() => {
    if (mergedSearchParams.optionId) pendingOptionIdRef.current = mergedSearchParams.optionId;
    if (mergedSearchParams.flightId) pendingFlightIdRef.current = mergedSearchParams.flightId;
  }, [mergedSearchParams.optionId, mergedSearchParams.flightId]);

  useEffect(() => {
    if (deepLinkLoggedRef.current) return;
    if (!routeSessionId && !urlSessionId) return;
    deepLinkLoggedRef.current = true;
    logDeepLinkDiagnostics('mount', {
      routeParams: route.params,
      merged: mergedSearchParams,
      resolvedSessionId: sessionId,
      storeSessionId,
      storeStatus: status,
      resultsCount: results.length,
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openDetails = useCallback((option: FlightOption) => {
    pendingOptionIdRef.current = option.id;
    pendingFlightIdRef.current = (option as any).canonicalFingerprint || undefined;
    setDetailsOption(option);
  }, []);

  const closeDetails = useCallback(() => {
    pendingOptionIdRef.current = undefined;
    pendingFlightIdRef.current = undefined;
    setDetailsOption(null);
  }, []);


  const [formParams, setFormParams] = useState<CreateSearchSessionRequest>(() =>
    storeParams ? { ...defaultFormParams, ...storeParams } : defaultFormParams
  );
  const [tripType, setTripType] = useState<'one-way' | 'round-trip'>(
    storeParams?.returnDate ? 'round-trip' : 'one-way'
  );
  const [sidebarSearchLoading, setSidebarSearchLoading] = useState(false);
  const [sidebarSearchError, setSidebarSearchError] = useState<string | null>(null);
  const [positioningOptions, setPositioningOptions] = useState<PositioningOption[]>([]);
  const [positioningLoading, setPositioningLoading] = useState(false);
  const optimizerSessionRef = useRef<string | null>(null);
  const resultsListRef = useRef<FlatList<FlightOption>>(null);
  const [positioningDetails, setPositioningDetails] = useState<PositioningOption | null>(null);
  const [cheaperCitiesFolded, setCheaperCitiesFolded] = useState(true);

  // Only reset the edit form when the search session changes. Syncing on every storeParams field
  // (or spreading ...storeParams over local state) overwrote in-progress edits: e.g. user replaces
  // Anywhere with LHR, then store still had ANYWHERE until submit — a re-run could revert the field.
  useEffect(() => {
    if (storeParams) {
      setFormParams({ ...defaultFormParams, ...storeParams });
      setTripType(storeParams.returnDate ? 'round-trip' : 'one-way');
    }
  }, [sessionId]);

  const updateFormParams = <K extends keyof CreateSearchSessionRequest>(
    key: K,
    value: CreateSearchSessionRequest[K]
  ) => setFormParams((prev) => ({ ...prev, [key]: value }));

  const updateDynamicFormParams = <K extends keyof CreateSearchSessionRequest>(
    key: K,
    value: CreateSearchSessionRequest[K],
  ) => setFormParams((prev) => patchDynamicDestinationsParams(prev, key, value));

  const updateDynamicExtra = (index: number, patch: Partial<ExtraSearchLeg>) => {
    setFormParams((prev) => patchExtraLeg(prev, index, patch));
  };

  const addDynamicExtra = () => {
    setFormParams((prev) => addExtraDestinationLeg(prev));
  };

  const removeDynamicExtra = (index: number) => {
    setFormParams((prev) => removeExtraDestinationLeg(prev, index));
  };

  const runEditedSearch = async (payload: CreateSearchSessionRequest) => {
    setSidebarSearchError(null);
    setShowEditSearchModal(false);
    setSidebarSearchLoading(true);
    creatingSessionRef.current = true;
    try {
      setCachedSearch(payload);
      const generation = searchActions.beginSearch(payload);
      updateUrl({ ...payload, sessionId: undefined, optionId: undefined, flightId: undefined });
      const session = await createSearchSessionWithRetry(payload);
      if (!isCurrentSearchGeneration(generation)) return;
      const res = await getSearchSessionResults(session.id, payload);
      if (!isCurrentSearchGeneration(generation)) return;
      const applied = searchActions.applySessionResults({
        generation,
        sessionId: session.id,
        session: res.session ?? session,
        status: res.session?.status ?? session.status,
        results: res.results ?? [],
        providerStats: res.providerStats,
        version: res.version ?? 1,
      });
      if (!applied) return;
      syncResultsPagination(res);
      updateUrl({ ...payload, sessionId: session.id });
      navigation.navigate('Results', { sessionId: session.id });
    } catch (e) {
      setSidebarSearchError(screenError(e, t('search_failed')));
    } finally {
      creatingSessionRef.current = false;
      setSidebarSearchLoading(false);
    }
  };

  const handleDynamicDestinationsSearch = async () => {
    const validated = validateDynamicDestinationsSearch(
      formParams,
      t,
      currency || 'USD',
      locale || 'en-US',
    );
    if (!validated.ok) {
      setSidebarSearchError(validated.error);
      return;
    }
    await runEditedSearch(validated.payload);
  };

  const handleSidebarSearch = async () => {
    await flushActiveAutocomplete();

    if (isDynamicDestinations) {
      await handleDynamicDestinationsSearch();
      return;
    }
    const p = formParams;
    if (!p.origin.trim() || !p.destination.trim() || !p.departureDate) {
      setSidebarSearchError(t('fill_origin_destination_dates'));
      return;
    }
    const destUpper = p.destination.trim().toUpperCase();
    // Match SearchForm: Anywhere opens Explore; country uses unified multi-airport search.
    if (destUpper === ANYWHERE_CODE) {
      setSidebarSearchError(null);
      setShowEditSearchModal(false);
      const dr = clampExploreSearchDates(
        p.departureDate || undefined,
        p.returnDate || undefined,
        tripType === 'round-trip',
      );
      navigation.navigate('Explore', {
        origin: p.origin.trim().toUpperCase(),
        departureDate: dr.departureDate,
        returnDate: tripType === 'one-way' ? undefined : dr.returnDate || undefined,
        adults: p.adults ?? 1,
        currency: currency || 'USD',
        searchNonce: Date.now(),
      });
      return;
    }
    if (tripType === 'round-trip' && !p.returnDate) {
      setSidebarSearchError(t('choose_return_date'));
      return;
    }
    const cabin: CreateSearchSessionRequest['cabinClass'] =
      p.cabinClass === 'ECONOMY' || p.cabinClass === 'PREMIUM_ECONOMY' ||
      p.cabinClass === 'BUSINESS' || p.cabinClass === 'FIRST'
        ? p.cabinClass
        : 'ECONOMY';
    const payload: CreateSearchSessionRequest = classicSearchPayload(p, {
      origin: p.origin.trim().toUpperCase(),
      destination: p.destination.trim().toUpperCase(),
      returnDate: tripType === 'one-way' ? undefined : p.returnDate || undefined,
      cabinClass: cabin,
      cabinPreference: cabin as CreateSearchSessionRequest['cabinPreference'],
      includeCheckedBag: false,
      currency: currency || 'USD',
      locale: locale || 'en-US',
    });
    await runEditedSearch(payload);
  };

  useEffect(() => {
    if (prevSessionIdRef.current && prevSessionIdRef.current !== sessionId) {
      pendingOptionIdRef.current = undefined;
      setDetailsOption(null);
    }
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
    }
  }, [sessionId]);

  // ─── Shared-link expiry ─────────────────────────────────────────────────────
  // Sessions are now durable on the backend (disk store, ~7-day retention), so a
  // shared sessionId normally resolves on any device. When it is genuinely gone
  // (past retention), the poll's 404 handler flips this flag and we render a
  // dedicated "shared link expired" state with a button to re-run the search from
  // the params baked into the URL. NOTE: on a deep link, React Navigation parses
  // the query string into route.params, so routeSessionId is ALWAYS set — never
  // use it to distinguish in-app navigation from a shared link.
  const [sharedLinkExpired, setSharedLinkExpired] = useState(false);

  // ─── Optimistic session bootstrap ──────────────────────────────────────────
  // If we navigated here with `sessionId=""`, we create the session after the
  // Results screen is mounted (so the user sees the UI immediately).
  const statusRef = useRef(status);
  const storeParamsRef = useRef(storeParams);
  useEffect(() => {
    statusRef.current = status;
  }, [status]);
  useEffect(() => {
    storeParamsRef.current = storeParams;
  }, [storeParams]);
  const paramsFromUrlRef = useRef(paramsFromUrl);
  useEffect(() => {
    paramsFromUrlRef.current = paramsFromUrl;
  }, [paramsFromUrl]);

  useEffect(() => {
    if (sessionId) return;

    // Shared links carry sessionId + search params. Never POST a new search when the
    // URL/route already names a session — that was the iPhone Chrome bug: bootstrap
    // fired on frame 1 (sessionId not resolved yet) and replaced the shared session.
    const linkParams = mergeDeepLinkParams(route.params as Record<string, unknown>);
    const storeNow = useSearchStore.getState();
    const pendingFreshSearch = storeNow.status === 'PENDING' && !storeNow.sessionId;
    if (
      !pendingFreshSearch &&
      (linkParams.sessionId?.trim() || parseSearchParamsFromUrl().sessionId?.trim())
    ) {
      return;
    }

    // Prefer in-memory store params over the URL. After "Edit search", storeParams
    // already reflect the new route while the URL can still hold the previous
    // destination — merging URL last would re-search the old route (BKK vs BER).
    // NOTE: params are read through refs, NOT effect deps. When this effect calls
    // beginSearch below it replaces storeParams — with storeParams in the deps
    // list, that re-triggered the effect, whose cleanup set cancelled=true and
    // silently discarded the in-flight create. The UI then hung on the loading
    // screen forever (hit by param-only shared links and the expired-link re-run).
    const { sessionId: _urlSession, optionId: _urlOption, flightId: _urlFlightId, ...urlSearch } = paramsFromUrlRef.current ?? {};
    const { sessionId: _routeSession, optionId: _routeOption, flightId: _routeFlight, ...routeSearch } =
      mergeDeepLinkParams(route.params as Record<string, unknown>);
    const base = {
      ...defaultFormParams,
      ...urlSearch,
      ...routeSearch,
      ...(storeParamsRef.current ?? {}),
    } as Partial<CreateSearchSessionRequest>;

    const origin = (base.origin ?? '').trim();
    const destination = (base.destination ?? '').trim();
    const departureDate = (base.departureDate ?? '').trim();
    if (!origin || !destination || !departureDate) {
      // beginSearch already flipped us to PENDING — without params we would spin
      // "Comparing prices…" forever. Surface a retryable failure instead.
      if (pendingFreshSearch) {
        searchActions.setError(t('please_fill_origin_destination'));
        searchActions.setSession(null, null, 'FAILED');
      }
      return;
    }

    if (isDynamicDestinationsSearch(base) && !(base.returnDate ?? '').trim()) {
      searchActions.setError(t('choose_return_date'));
      searchActions.setSession(null, null, 'FAILED');
      return;
    }

    let cancelled = false;
    // Clear any gate left by a previous Strict Mode / remount cycle so we never
    // bail out permanently while status stays PENDING (infinite skeletons).
    creatingSessionRef.current = true;
    setBootstrappingSession(true);
    setSearchNearComplete(false);
    setSearchProgress(null);
    searchProgressRef.current = null;

    const generation =
      useSearchStore.getState().status === 'PENDING' && !useSearchStore.getState().sessionId
        ? currentGeneration()
        : searchActions.beginSearch({
            ...defaultFormParams,
            ...base,
            origin: origin.toUpperCase(),
            destination: destination.toUpperCase(),
            departureDate,
            returnDate: base.returnDate ? String(base.returnDate) : undefined,
            cabinClass: String(base.cabinClass ?? 'ECONOMY'),
            cabinPreference: (base.cabinPreference ?? base.cabinClass ?? 'ECONOMY') as any,
            includeCheckedBag: base.includeCheckedBag ?? false,
            adults: base.adults ?? 1,
            children: base.children ?? 0,
            infants: base.infants ?? 0,
            currency: (base.currency ?? currency ?? 'USD') as any,
            locale: (base.locale ?? locale ?? 'en-US') as any,
          });

    // Ensure UI goes into loading mode even before we have a sessionId.
    searchActions.setError(null);

    (async () => {
      try {
        const cabin = base.cabinClass ?? 'ECONOMY';
        const mergedBase = {
          ...defaultFormParams,
          ...base,
          origin: origin.toUpperCase(),
          destination: destination.toUpperCase(),
          departureDate,
          returnDate: base.returnDate ? String(base.returnDate) : undefined,
          cabinClass: String(cabin),
          cabinPreference: (base.cabinPreference ?? cabin) as any,
          includeCheckedBag: base.includeCheckedBag ?? false,
          adults: base.adults ?? 1,
          children: base.children ?? 0,
          infants: base.infants ?? 0,
          currency: (base.currency ?? currency ?? 'USD') as any,
          locale: (base.locale ?? locale ?? 'en-US') as any,
        } as CreateSearchSessionRequest;

        // Keep open-jaw / extra-leg fields for Dynamic Destinations. classicSearchPayload
        // strips them and turned DD bootstraps into plain TLV↔VIE round-trips.
        const payload: CreateSearchSessionRequest = isDynamicDestinationsSearch(mergedBase)
          ? {
              ...mergedBase,
              returnOrigin: (mergedBase.returnOrigin || '').trim().toUpperCase(),
              returnDestination: (mergedBase.returnDestination || mergedBase.origin)
                .trim()
                .toUpperCase(),
              extraLegs: mergedBase.extraLegs ?? [],
            }
          : classicSearchPayload(mergedBase);

        const session = await createSearchSessionWithRetry(payload);
        if (cancelled || !isCurrentSearchGeneration(generation)) return;

        // Create now returns PENDING while GF2 + OTAs run together. Attach the
        // session id and let the poll effect hydrate the single COMPLETE snapshot
        // — a one-shot GET here would paint empty and race the real results.
        searchActions.setSession(
          session.id,
          {
            id: session.id,
            status: session.status,
            createdAt: session.createdAt,
            params: payload,
          } as any,
          session.status ?? 'PENDING',
        );
        updateUrl({ ...payload, sessionId: session.id, optionId: undefined, flightId: undefined });
        navigation.replace('Results', { sessionId: session.id });

        if (session.status === 'COMPLETE') {
          const res = await getSearchSessionResults(session.id, payload);
          if (cancelled || !isCurrentSearchGeneration(generation)) return;
          searchActions.applySessionResults({
            generation,
            sessionId: session.id,
            session: res.session ?? (session as any),
            status: res.session?.status ?? session.status,
            results: res.results ?? [],
            providerStats: res.providerStats,
            version: res.version ?? 1,
          });
          syncResultsPagination(res);
        }
      } catch (e) {
        if (!cancelled && isCurrentSearchGeneration(generation)) {
          searchActions.setError(screenError(e, t('search_failed')));
          searchActions.setSession(null, null, 'FAILED');
        }
      } finally {
        // Always clear — if we skip this when cancelled (e.g. replace() changed sessionId
        // mid-flight), the top LoadingBanner stays forever while results are already visible.
        creatingSessionRef.current = false;
        setBootstrappingSession(false);
      }
    })();

    return () => {
      cancelled = true;
      // Let a remounted effect start a new create immediately (React Strict Mode /
      // searchNonce bump). Leaving this true blocked the remount and left PENDING
      // with empty results — "Comparing prices…" forever.
      creatingSessionRef.current = false;
    };
    // Deliberately narrow deps: params/navigation/currency/locale are read via
    // refs or captured at execution time. Re-running on those (esp. storeParams,
    // which this effect itself mutates via beginSearch) self-cancelled the create.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, searchNonce]);

  // Safety net: if bootstrap was cancelled/raced and never restarted, PENDING with
  // no sessionId hangs on skeletons forever. After a short wait, re-bump searchNonce
  // once; if still stuck, fail so the user can retry.
  //
  // IMPORTANT: POST /api/search/sessions often takes 20–90s (provider search runs
  // inside create). A 25s fail timer raced real searches and painted a false
  // "Search failed" on mobile — never fail while create is in flight.
  useEffect(() => {
    if (sessionId || status !== 'PENDING' || storeSessionId) return;
    let cancelled = false;
    const retryTimer = setTimeout(() => {
      if (cancelled) return;
      const st = useSearchStore.getState();
      if (st.status !== 'PENDING' || st.sessionId || creatingSessionRef.current) return;
      navigation.setParams({ sessionId: '', searchNonce: Date.now() });
    }, 8000);
    const failTimer = setTimeout(() => {
      if (cancelled) return;
      const st = useSearchStore.getState();
      if (st.status !== 'PENDING' || st.sessionId) return;
      // createSearchSessionWithRetry may still be awaiting the ~90s backend timeout.
      if (creatingSessionRef.current) return;
      searchActions.setError(t('search_failed'));
      searchActions.setSession(null, null, 'FAILED');
      setBootstrappingSession(false);
      creatingSessionRef.current = false;
    }, 120000);
    // Absolute ceiling so a hung create cannot spin forever.
    const hardFailTimer = setTimeout(() => {
      if (cancelled) return;
      const st = useSearchStore.getState();
      if (st.status !== 'PENDING' || st.sessionId) return;
      searchActions.setError(t('search_failed'));
      searchActions.setSession(null, null, 'FAILED');
      setBootstrappingSession(false);
      creatingSessionRef.current = false;
    }, 210000);
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      clearTimeout(failTimer);
      clearTimeout(hardFailTimer);
    };
  }, [sessionId, status, storeSessionId, searchNonce, navigation, t]);

  useEffect(() => {
    if (!sessionId) return;

    let cancelled = false;
    let consecutiveNotFound = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    const MAX_NOT_FOUND = 3;
    /** Unified search stays PENDING until GF2 + OTAs finish together. */
    const PENDING_POLL_BUDGET_MS = 12 * 60 * 1000;
    const pollStartedAt = Date.now();
    const polledSessionId = sessionId;
    const generation = currentGeneration();
    setSearchNearComplete(false);
    setSearchProgress(null);
    searchProgressRef.current = null;

    // Shared links may have a localStorage snapshot from before airport-time migration
    // (…Z wall clocks → 07:30 instead of 06:30). Drop it so we GET the migrated session.
    if (sharedLinkHydrationRef.current) {
      invalidateSearchSessionResultsCache(polledSessionId);
    }

    const failPollBudget = () => {
      // Silent stop left status=PENDING + results=[] → infinite loading spinner.
      if (!isCurrentSearchGeneration(generation)) return;
      const st = statusRef.current;
      if (st === 'COMPLETE' || st === 'FAILED') return;
      const storeSid = useSearchStore.getState().sessionId;
      if (storeSid != null && storeSid !== polledSessionId) return;
      searchActions.setError(t('search_failed_expired'));
      searchActions.setSession(polledSessionId, useSearchStore.getState().results, 'FAILED');
      setSearchNearComplete(false);
      setSearchProgress(null);
      searchProgressRef.current = null;
    };

    const shouldStopPolling = () => {
      if (cancelled) return true;
      if (!isCurrentSearchGeneration(generation)) return true;
      const st = statusRef.current;
      if (st === 'FAILED') return true;
      // Stop once the server finished — including COMPLETE with 0 results.
      // Auto-retrying empty COMPLETE caused infinite PENDING loading loops.
      if (st === 'COMPLETE' || st === 'FAILED') {
        return true;
      }
      if (
        (st === 'PENDING' || st === 'PARTIAL') &&
        Date.now() - pollStartedAt > PENDING_POLL_BUDGET_MS
      ) {
        failPollBudget();
        return true;
      }
      return false;
    };

    const scheduleNext = (delayMs?: number) => {
      if (cancelled || shouldStopPolling()) return;
      if (timer) clearTimeout(timer);
      const base = runtimeConfig.pollIntervalMs;
      // Back off while PENDING so we do not hammer GET for minutes of OTA scrape.
      // Recursive setTimeout (+ visibility resume) stays more reliable than setInterval on iOS.
      const elapsed = Date.now() - pollStartedAt;
      let backedOff = base;
      if (elapsed > 90_000) backedOff = Math.min(Math.max(base * 3, 5000), 8000);
      else if (elapsed > 30_000) backedOff = Math.min(Math.max(base * 2, 3000), 5000);
      // Speed up near the end so we catch finalizing → Almost done before COMPLETE.
      const prog = searchProgressRef.current;
      if (prog && prog.providersTotal > 0) {
        if (prog.phase === 'finalizing') {
          backedOff = Math.min(backedOff, 400);
        } else if (prog.providersDone >= prog.providersTotal - 1) {
          backedOff = Math.min(backedOff, 800);
        }
      }
      timer = setTimeout(() => {
        void poll();
      }, delayMs ?? backedOff);
    };

    const poll = async () => {
      if (cancelled || inFlight) return;
      if (!isCurrentSearchGeneration(generation)) return;
      const storeState = useSearchStore.getState();
      const storeSid = storeState.sessionId;
      const hydratingShared = sharedLinkHydrationRef.current;
      // Store may have moved on (new search) before React re-ran this effect.
      if (storeSid != null && storeSid !== polledSessionId) return;
      // Block only when a *new* in-app search (PENDING) is in flight — not when
      // bootstrap briefly poisoned the store before sessionId resolved on iOS.
      if (storeSid == null && storeState.status === 'PENDING' && !hydratingShared) return;

      if (shouldStopPolling()) return;

      inFlight = true;
      try {
        const matchParams =
          sharedLinkHydrationRef.current || !storeParamsRef.current
            ? undefined
            : storeParamsRef.current;
        const res = await getSearchSessionResults(polledSessionId, matchParams);
        if (cancelled || !isCurrentSearchGeneration(generation)) return;
        const latest = useSearchStore.getState();
        if (latest.sessionId != null && latest.sessionId !== polledSessionId) return;
        if (latest.sessionId == null && latest.status === 'PENDING' && !sharedLinkHydrationRef.current) return;

        if (
          storeParamsRef.current &&
          res.session?.params &&
          !searchParamsMatch(res.session.params, storeParamsRef.current)
        ) {
          logDeepLinkDiagnostics('poll-stale-session', {
            routeParams: route.params as Record<string, unknown>,
            resolvedSessionId: polledSessionId,
            storeSessionId: useSearchStore.getState().sessionId,
            storeStatus: statusRef.current,
            resultsCount: useSearchStore.getState().results.length,
            apiStatus: 'stale',
          });
          restartFreshSearch(storeParamsRef.current, polledSessionId);
          return;
        }

        // Do NOT auto-restart on empty COMPLETE. Unified search already waited for
        // every provider; retrying created infinite PENDING loading when GF2+OTAs
        // legitimately returned zero (captcha / bad route).
        consecutiveNotFound = 0;
        const nextVersion = res.version ?? 0;
        const progress = res.searchProgress ?? null;
        searchProgressRef.current = progress;
        setSearchProgress(progress);
        setSearchNearComplete(isSearchNearComplete(progress));
        if (res.session.status === 'COMPLETE' || res.session.status === 'FAILED') {
          setSearchNearComplete(false);
          setSearchProgress(null);
          searchProgressRef.current = null;
        }
        const applied = searchActions.applySessionResults({
          generation,
          sessionId: polledSessionId,
          session: res.session,
          status: res.session.status,
          results: res.results ?? [],
          providerStats: res.providerStats,
          version: nextVersion,
        });
        if (applied) {
          syncResultsPagination(res);
          sharedLinkHydrationRef.current = false;
          logDeepLinkDiagnostics('poll-ok', {
            routeParams: route.params as Record<string, unknown>,
            resolvedSessionId: polledSessionId,
            storeSessionId: useSearchStore.getState().sessionId,
            storeStatus: res.session?.status,
            resultsCount: res.results?.length ?? 0,
            apiStatus: 200,
          });
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const notFound = /\b404\b|not found|expired/i.test(msg);
        logDeepLinkDiagnostics(notFound ? 'poll-404' : 'poll-error', {
          routeParams: route.params as Record<string, unknown>,
          resolvedSessionId: polledSessionId,
          storeSessionId: useSearchStore.getState().sessionId,
          storeStatus: statusRef.current,
          resultsCount: useSearchStore.getState().results.length,
          apiStatus: notFound ? 404 : 'error',
          apiError: msg.slice(0, 200),
        });
        if (notFound) {
          consecutiveNotFound += 1;
          const stAfter = statusRef.current;
          const storeSidNow = useSearchStore.getState().sessionId;
          if (
            consecutiveNotFound >= MAX_NOT_FOUND &&
            stAfter !== 'COMPLETE' &&
            stAfter !== 'FAILED' &&
            isCurrentSearchGeneration(generation) &&
            // On a shared link opened on a fresh device the store sessionId is
            // still null (no poll ever succeeded) — that case must recover too.
            (storeSidNow === polledSessionId || storeSidNow == null)
          ) {
            // The session is gone even from the backend's durable store (past
            // retention, or an invalid id). Show a distinct expired-link state —
            // never the generic "No flights found".
            const urlP = parseSearchParamsFromUrl();
            const cached = readSharedLinkCache();
            const canReRun = !!(
              (urlP.origin || cached?.origin) &&
              (urlP.destination || cached?.destination) &&
              (urlP.departureDate || cached?.departureDate)
            );
            setSharedLinkExpired(canReRun);
            searchActions.setError(
              canReRun ? t('shared_link_expired_body') : t('link_expired_invalid')
            );
            searchActions.setSession(null, null, 'FAILED');
          }
        }
      } finally {
        inFlight = false;
        scheduleNext();
      }
    };

    // iOS Chrome freezes timers when the tab is backgrounded; resume polling on focus.
    const g = globalThis as {
      document?: { visibilityState?: string; addEventListener?: typeof addEventListener; removeEventListener?: typeof removeEventListener };
      window?: { addEventListener?: typeof addEventListener; removeEventListener?: typeof removeEventListener };
      addEventListener?: typeof addEventListener;
      removeEventListener?: typeof removeEventListener;
    };
    const doc = g.document;
    const win = g.window ?? g;

    const onVisibilityOrFocus = () => {
      if (cancelled) return;
      if (doc?.visibilityState === 'hidden') return;
      if (shouldStopPolling()) return;
      if (statusRef.current === 'PARTIAL' || statusRef.current === 'PENDING') {
        scheduleNext(0);
      }
    };

    doc?.addEventListener?.('visibilitychange', onVisibilityOrFocus);
    win.addEventListener?.('focus', onVisibilityOrFocus);
    win.addEventListener?.('pageshow', onVisibilityOrFocus);

    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      doc?.removeEventListener?.('visibilitychange', onVisibilityOrFocus);
      win.removeEventListener?.('focus', onVisibilityOrFocus);
      win.removeEventListener?.('pageshow', onVisibilityOrFocus);
    };
  }, [sessionId]);

  // Shared-link hang: sessionId present, store still null (never hydrated). Chrome
  // often strips the URL before the GET completes. Prefer re-running the search from
  // stashed params over a false "expired" screen.
  useEffect(() => {
    if (!sessionId || storeSessionId || status === 'COMPLETE' || status === 'FAILED') return;
    if (status === 'PENDING' || status === 'PARTIAL') return; // in-app search path
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      const st = useSearchStore.getState();
      if (st.sessionId || st.status === 'COMPLETE' || st.status === 'FAILED') return;
      if (st.results.length > 0) return;
      const cached = readSharedLinkCache();
      const params = st.params ?? cached;
      if (
        params &&
        (params.origin ?? '').trim() &&
        (params.destination ?? '').trim() &&
        (params.departureDate ?? '').trim()
      ) {
        restartFreshSearch(params, sessionId);
        return;
      }
      const canReRun = !!(
        (cached?.origin || storeParams?.origin) &&
        (cached?.destination || storeParams?.destination) &&
        (cached?.departureDate || storeParams?.departureDate)
      );
      setSharedLinkExpired(canReRun);
      searchActions.setError(canReRun ? t('shared_link_expired_body') : t('link_expired_invalid'));
      searchActions.setSession(null, null, 'FAILED');
    }, 12000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [sessionId, storeSessionId, status, storeParams, t, restartFreshSearch]);

  useEffect(() => {
    if (sessionId && storeParams) {
      const openOption = detailsOption || results.find((r) => r.id === pendingOptionIdRef.current);
      updateUrl({
        ...storeParams,
        sessionId,
        optionId: openOption?.id || pendingOptionIdRef.current,
        flightId: (openOption as any)?.canonicalFingerprint || pendingFlightIdRef.current,
      });
    }
  }, [sessionId, storeParams, updateUrl, detailsOption?.id, results]);

  // Auto-open the flight from a shared link. Prefer optionId match (same session), then
  // fall back to canonicalFingerprint match (re-created session after expiry).
  useEffect(() => {
    const wantId = pendingOptionIdRef.current;
    const wantFingerprint = pendingFlightIdRef.current;
    if (!wantId && !wantFingerprint) return;
    if (detailsOption) return;

    // Try exact optionId first. opt_N ids are positional within one session, so
    // when the link also carries a fingerprint, the id match must agree with it —
    // otherwise a re-created session's opt_0 would open a different flight than
    // the one that was shared.
    if (wantId) {
      const match = results.find((r) => r.id === wantId);
      const fingerprintOk =
        !wantFingerprint || (match as any)?.canonicalFingerprint === wantFingerprint;
      if (match && fingerprintOk) {
        setDetailsOption(match);
        pendingFlightIdRef.current = undefined;
        return;
      }
    }
    // Fall back to fingerprint match (session was re-created; option IDs differ)
    if (wantFingerprint) {
      const match = results.find(
        (r) => (r as any).canonicalFingerprint === wantFingerprint
      );
      if (match) {
        pendingOptionIdRef.current = match.id;
        setDetailsOption(match);
        pendingFlightIdRef.current = undefined;
        return;
      }
    }
    // If results are final and no match found, clear the pending refs
    if (status === 'COMPLETE' && results.length > 0) {
      pendingOptionIdRef.current = undefined;
      pendingFlightIdRef.current = undefined;
    }
  }, [results, status, detailsOption]);

  // Only reset positioning when sessionId actually changes (not on every mount). Prevents "Cheaper departure cities" disappearing on Chrome iOS when component re-mounts or effect re-runs with same sessionId.
  const positioningSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (positioningSessionIdRef.current !== sessionId) {
      positioningSessionIdRef.current = sessionId;
      setPositioningOptions([]);
      setPositioningLoading(false);
      optimizerSessionRef.current = null;
    }
  }, [sessionId]);

  // Positioning Flight Optimizer — runs once per session after results load.
  const runPositioningOptimizer = useCallback(async () => {
    if (!storeParams || !results.length) return;
    const { origin, destination, departureDate } = storeParams;
    if (!origin || !destination || !departureDate) return;
    if (optimizerSessionRef.current === sessionId) return;   // already ran for this session
    optimizerSessionRef.current = sessionId;

    const cur = storeParams.currency || 'USD';
    const directCheapest = results.reduce(
      (min, opt) => (opt.price.amount < min ? opt.price.amount : min),
      results[0].price.amount
    );

    setPositioningLoading(true);
    const found: PositioningOption[] = [];
    const startedAt = Date.now();
    // Hard cap so "Searching cheaper departure cities..." cannot run for many minutes.
    const positioningBudgetMs = runtimeConfig.positioningBudgetMs;
    const sessionStillActive = () => optimizerSessionRef.current === sessionId;

    try {
      let hubRunIndex = 0;
      for (const hub of POSITIONING_HUB_AIRPORTS) {
        if (!sessionStillActive()) break;
        if (Date.now() - startedAt > positioningBudgetMs) break;
        if (hub === origin.toUpperCase() || hub === destination.toUpperCase()) continue;
        // Spread hub scans so we do not burst the backend GF2 limiter right after the main search.
        if (hubRunIndex > 0) {
          await new Promise<void>((r) => setTimeout(r, 2000));
        }
        hubRunIndex += 1;
        try {
          const baseOpts: Partial<CreateSearchSessionRequest> = {
            adults: storeParams.adults ?? 1,
            children: storeParams.children ?? 0,
            infants: storeParams.infants ?? 0,
            cabinClass: storeParams.cabinClass ?? 'ECONOMY',
            cabinPreference: storeParams.cabinPreference ?? 'ECONOMY',
            includeCheckedBag: storeParams.includeCheckedBag ?? false,
            currency: cur,
            locale: storeParams.locale ?? 'en-US',
            returnDate: '',
          };

          // Sequential (not Promise.all): two fewer concurrent Search() calls per hub.
          const positioning = await findCheapestOptionForParams({
            ...(baseOpts as CreateSearchSessionRequest),
            origin: origin.toUpperCase(),
            destination: hub,
            departureDate,
          });
          if (!sessionStillActive()) break;
          if (Date.now() - startedAt > positioningBudgetMs) break;
          const hubFlight = await findCheapestOptionForParams({
            ...(baseOpts as CreateSearchSessionRequest),
            origin: hub,
            destination: destination.toUpperCase(),
            departureDate,
          });

          if (!positioning || !hubFlight) continue;

          const totalAmount = positioning.option.price.amount + hubFlight.option.price.amount;
          const savingsAmount = directCheapest - totalAmount;
          if (savingsAmount <= 80) continue;

          found.push({
            hubAirport: hub,
            positioningPrice: { amount: positioning.option.price.amount, currency: cur },
            hubFlightPrice: { amount: hubFlight.option.price.amount, currency: cur },
            totalPrice: { amount: totalAmount, currency: cur },
            savings: { amount: savingsAmount, currency: cur },
            positioningSessionId: positioning.sessionId,
            positioningOptionId: positioning.option.id,
            hubSessionId: hubFlight.sessionId,
            hubOptionId: hubFlight.option.id,
          });
        } catch {
          // skip hubs that fail
        }
      }

      found.sort((a, b) => b.savings.amount - a.savings.amount);
      if (sessionStillActive()) {
        setPositioningOptions(found);
      }
    } finally {
      if (sessionStillActive()) {
        setPositioningLoading(false);
      }
    }
  }, [sessionId, storeParams, results, runtimeConfig.positioningBudgetMs]);

  useEffect(() => {
    if (status === 'COMPLETE' && results.length > 0 && storeParams) {
      runPositioningOptimizer();
    }
  }, [status, results.length, storeParams, runPositioningOptimizer]);

  const filtered = useMemo(() => {
    let list = results;
    if (filters.maxStops != null) {
      list = list.filter((opt) => matchesStopsFilter(opt, filters.maxStops));
    }
    if (filters.airlines.length > 0) {
      const set = new Set(filters.airlines.map((c) => c.toUpperCase()));
      list = list.filter((opt) => {
        const carriers = distinctMarketingCarriers(opt);
        if (carriers.length === 0) return false;
        return carriers.some((code) => set.has(code));
      });
    }
    if (filters.maxDurationMinutes != null) {
      list = list.filter((opt) => opt.durationMinutes <= filters.maxDurationMinutes!);
    }
    return sortResults(list, sortField, sortOrder);
  }, [results, filters, sortField, sortOrder]);

  const toggleSort = (field: typeof sortField) => {
    if (field === 'best') {
      searchActions.setSort('best', 'desc');
      return;
    }
    const order = sortField === field && sortOrder === 'asc' ? 'desc' : 'asc';
    searchActions.setSort(field, order);
  };

  const [showSlowPopup, setShowSlowPopup] = useState(false);
  const slowPopupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const loadingEmpty =
      (status === 'PENDING' || status === 'PARTIAL') && results.length === 0;
    if (!loadingEmpty) {
      setShowSlowPopup(false);
      if (slowPopupTimerRef.current) {
        clearTimeout(slowPopupTimerRef.current);
        slowPopupTimerRef.current = null;
      }
      return;
    }
    if (slowPopupTimerRef.current || showSlowPopup) {
      return;
    }
    slowPopupTimerRef.current = setTimeout(() => {
      slowPopupTimerRef.current = null;
      if ((status === 'PENDING' || status === 'PARTIAL') && results.length === 0) {
        setShowSlowPopup(true);
      }
    }, runtimeConfig.slowResultsPopupDelayMs);
    return () => {
      if (slowPopupTimerRef.current) {
        clearTimeout(slowPopupTimerRef.current);
        slowPopupTimerRef.current = null;
      }
    };
  }, [status, sessionId, showSlowPopup, results.length, runtimeConfig.slowResultsPopupDelayMs]);

  // Must stay above any early return (Rules of Hooks).
  // Loading empty MUST keep opacity 1 — the cube/skeleton lives inside the faded
  // results column. Setting fadeAnim to 0 here made Results look blank black while
  // PENDING (banner-only used to paper over that; cube alone was invisible).
  useEffect(() => {
    const loadingNow =
      ((bootstrappingSession || status === 'PENDING' || status === 'PARTIAL') && results.length === 0);
    const hasVisualContent =
      loadingNow ||
      results.length > 0 ||
      (!!sessionId && results.length === 0) ||
      (results.length > 0 && filtered.length === 0);
    const shouldShow =
      hasVisualContent ||
      status === 'PENDING' ||
      status === 'PARTIAL' ||
      bootstrappingSession;
    if (!shouldShow) return;
    if (reducedMotion) {
      fadeAnim.setValue(1);
      return;
    }
    Animated.timing(fadeAnim, { toValue: 1, duration: motion.standardMs + 30, useNativeDriver: true }).start();
  }, [results.length, filtered.length, bootstrappingSession, status, sessionId, fadeAnim, reducedMotion]);

  // These hooks MUST stay above the FAILED / shared-link early returns below.
  // Skipping them on FAILED flipped hook order → React #300 → blank white Results
  // (sess_dn9o2nrcpd49 / Brave).
  const urlSearchFields = useMemo(() => {
    const p = mergeDeepLinkParams(route.params as Record<string, unknown>);
    return !!(p.origin?.trim() && p.destination?.trim() && p.departureDate?.trim());
  }, [route.params]);

  const onViewCheaperHub = useCallback(
    (hub: string) => {
      const opt = positioningOptions.find((o) => o.hubAirport === hub);
      if (opt) setPositioningDetails(opt);
    },
    [positioningOptions],
  );

  const loadMoreResults = useCallback(async () => {
    if (!sessionId || !resultsHasMore || loadingMoreResults) return;
    setLoadingMoreResults(true);
    try {
      const matchParams =
        sharedLinkHydrationRef.current || !storeParamsRef.current
          ? undefined
          : storeParamsRef.current;
      const res = await getSearchSessionResults(sessionId, matchParams, {
        offset: resultsNextOffsetRef.current,
        limit: RESULTS_PAGE_SIZE,
      });
      searchActions.appendResults(res.results ?? []);
      syncResultsPagination(res);
    } catch {
      searchActions.setError(t('search_failed'));
    } finally {
      setLoadingMoreResults(false);
    }
  }, [sessionId, resultsHasMore, loadingMoreResults, t, syncResultsPagination]);

  if (status === 'FAILED') {
    // Re-running must clear the dead sessionId from EVERY source the resolver
    // reads: the store (setSession above), the URL, and route.params (React
    // Navigation keeps the deep-link sessionId there — the historic cause of
    // shared links never recovering). Only then does the bootstrap effect fire.
    const clearDeadSessionEverywhere = () => {
      const urlP = parseSearchParamsFromUrl();
      updateUrl({ ...urlP, sessionId: undefined, optionId: undefined });
      // optionId must be cleared from route.params too: setParams re-syncs the URL
      // from route params, which would resurrect the stale optionId — and opt_N ids
      // are positional, so in the re-created session it matches a DIFFERENT flight.
      navigation.setParams({ sessionId: '', optionId: '', searchNonce: Date.now() });
    };

    if (sharedLinkExpired) {
      const rerunSharedSearch = () => {
        const urlP = parseSearchParamsFromUrl();
        const cached = readSharedLinkCache() ?? {};
        const merged = { ...cached, ...urlP };
        // Keep the canonical fingerprint so the shared flight re-opens after the
        // fresh search finds the same itinerary.
        if (merged.flightId) pendingFlightIdRef.current = merged.flightId;
        pendingOptionIdRef.current = undefined;
        setSharedLinkExpired(false);
        searchActions.setError(null);
        searchActions.setSession(null, null, null);
        creatingSessionRef.current = false;
        const origin = (merged.origin ?? '').trim();
        const destination = (merged.destination ?? '').trim();
        const departureDate = (merged.departureDate ?? '').trim();
        if (origin && destination && departureDate) {
          const payload = classicSearchPayload(
            { ...defaultFormParams, ...merged } as CreateSearchSessionRequest,
            {
              origin: origin.toUpperCase(),
              destination: destination.toUpperCase(),
              departureDate,
              returnDate: merged.returnDate ? String(merged.returnDate) : undefined,
            },
          );
          clearSharedLinkCache();
          searchActions.beginSearch(payload);
          updateUrl({
            ...payload,
            sessionId: undefined,
            optionId: undefined,
            flightId: merged.flightId,
          });
          navigation.setParams({ sessionId: '', optionId: '', searchNonce: Date.now() });
          return;
        }
        clearDeadSessionEverywhere();
      };
      return (
        <View style={[styles.centered, { backgroundColor: theme.screenBg }]}>
          <View style={{ marginBottom: 12 }}>
            <AppIcon name="time-outline" size={48} color={theme.textMuted} fallbackText="⏱" />
          </View>
          <Text style={[styles.emptyTitle, { color: theme.text, textAlign: 'center' }]}>
            {t('shared_link_expired_title')}
          </Text>
          <Text style={[styles.emptyText, { color: theme.textMuted, textAlign: 'center', maxWidth: 420 }]}>
            {t('shared_link_expired_body')}
          </Text>
          <TouchableOpacity
            style={[styles.retryBtn, { borderColor: theme.primary, marginTop: 16 }]}
            onPress={rerunSharedSearch}
            activeOpacity={0.8}
          >
            <Text style={[styles.retryBtnText, { color: theme.primary }]}>{t('run_search_again')}</Text>
          </TouchableOpacity>
        </View>
      );
    }

    const retrySearch = () => {
      const p = useSearchStore.getState().params;
      if (p) {
        searchActions.beginSearch(p);
      } else {
        searchActions.setError(null);
        searchActions.setSession(null, null, 'PENDING');
        searchActions.setResults([], 0);
      }
      creatingSessionRef.current = false;
      setBootstrappingSession(false);
      clearDeadSessionEverywhere();
      const p2 = useSearchStore.getState().params;
      const urlState = p2
        ? { ...p2, sessionId: undefined, optionId: undefined, flightId: undefined }
        : undefined;
      goToSearchResults(navigation, { sessionId: '', searchNonce: Date.now() }, urlState);
    };
    return (
      <View style={[styles.centered, { backgroundColor: theme.screenBg }]}>
        <SearchStatusBanner
          message={storeError || t('search_failed_expired')}
          variant="error"
          onRetry={retrySearch}
          retryLabel={t('try_again')}
          style={{ marginHorizontal: 0, width: '100%', maxWidth: 480 }}
        />
      </View>
    );
  }

  const params = storeParams;
  const tripSummary = buildResultsSearchSummary(params, language, locale, t);
  const isOpenJaw = !!(
    params?.returnOrigin &&
    params.returnOrigin.toUpperCase() !== (params?.destination || '').toUpperCase()
  );
  const showSearchBesideResults = isDesktop;
  /** Mobile-only: tablet/desktop keep filters in the sidebar. */
  const showFiltersShortcut = !showSearchBesideResults && breakpoint === 'mobile';
  const searchReturnRoute =
    tripType === 'round-trip' && params?.origin && params?.destination
      ? {
          from: (isOpenJaw ? params.returnOrigin || params.destination : params.destination).toUpperCase(),
          to: (isOpenJaw ? params.returnDestination || params.origin : params.origin).toUpperCase(),
        }
      : undefined;

  // Hide the top progress banner once we have results (or search finished).
  // bootstrappingSession used to stick true when create was cancelled mid-flight
  // (navigation.replace), which left the banner looping forever over real results.
  // On a fresh shared-link load the store status is still null while the first
  // poll of the URL's sessionId is in flight. That state must render as loading —
  // it used to fall through to "No flights found" for the few seconds before the
  // session resolved (or the expired-link screen appeared), which read as broken.
  const awaitingFirstPoll = !!sessionId && status == null;
  const coldParamResultsUrl =
    !sessionId && urlSearchFields && results.length === 0 && status !== 'FAILED' && status !== 'COMPLETE';
  const isLoading =
    (coldParamResultsUrl ||
      bootstrappingSession ||
      awaitingFirstPoll ||
      sidebarSearchLoading ||
      status === 'PENDING' ||
      status === 'PARTIAL') &&
    results.length === 0;
  const showSearchProgressBanner =
    isLoading || (status === 'PARTIAL' && results.length > 0);
  const hasResults = filtered.length > 0;
  // Empty = we are on a results session, backend is not loading, and the raw list is empty
  const hasActiveSession = !!sessionId;
  const showEmpty = !isLoading && hasActiveSession && results.length === 0;
  const showNoMatch = !isLoading && results.length > 0 && filtered.length === 0;

  const makeViewCombinationHandler = (opt: PositioningOption) => () => {
    setPositioningDetails(opt);
  };

  const openHubLegResults = async (which: 'positioning' | 'hub') => {
    if (!positioningDetails) return;
    const dep = storeParams?.departureDate;
    if (!dep) {
      Alert.alert('', t('fill_origin_destination_dates'));
      return;
    }
    try {
      const ok =
        which === 'positioning'
          ? await openHubPositioningLeg(positioningDetails, storeParams, currency)
          : await openHubMainLeg(positioningDetails, storeParams, currency);
      if (!ok) {
        Alert.alert('', t('search_failed'));
      }
    } catch {
      Alert.alert('', t('search_failed'));
    }
  };

  // Only show when hubs are ready — hide the old disabled "Nearby hubs…" loading
  // chip that looked tappable but did nothing.
  const cheaperCitiesChip =
    !positioningLoading && positioningOptions.length > 0 ? (
      <TouchableOpacity
        style={[
          styles.cheaperChip,
          {
            backgroundColor: theme.primary + '18',
            borderColor: theme.primary + '44',
          },
        ]}
        onPress={() => {
          setCheaperCitiesFolded((f) => {
            const nextFolded = !f;
            if (!nextFolded) {
              // Section lives in the list footer — scroll so the reveal is visible.
              requestAnimationFrame(() => {
                resultsListRef.current?.scrollToEnd({ animated: true });
              });
            }
            return nextFolded;
          });
        }}
        activeOpacity={0.75}
        accessibilityRole="button"
        accessibilityState={{ expanded: !cheaperCitiesFolded }}
        accessibilityLabel={t('cheaper_cities_chip_a11y').replace(
          '{n}',
          String(positioningOptions.length),
        )}
      >
        <Text style={[styles.cheaperChipText, { color: theme.primary }]} numberOfLines={1}>
          {cheaperCitiesFolded
            ? t('cheaper_cities_show').replace('{n}', String(positioningOptions.length))
            : t('cheaper_cities_hide')}
        </Text>
      </TouchableOpacity>
    ) : null;

  const showCheaperCitiesInToolbar = breakpoint !== 'mobile';

  const cheaperCitiesToolbar =
    showCheaperCitiesInToolbar && (positioningLoading || positioningOptions.length > 0) ? (
      <View style={styles.toolbarCheaperCities}>
        <CheaperCitiesSection
          variant="toolbar"
          loading={positioningLoading}
          options={positioningOptions}
          folded={false}
          onToggleFold={() => {}}
          quietLoading
          onView={onViewCheaperHub}
        />
      </View>
    ) : null;

  const cheaperCitiesToolbarSlot = showCheaperCitiesInToolbar ? cheaperCitiesToolbar : cheaperCitiesChip;

  const positioningSection =
    breakpoint === 'mobile' ? (
      <CheaperCitiesSection
        loading={positioningLoading}
        options={positioningOptions}
        folded={cheaperCitiesFolded}
        onToggleFold={() => setCheaperCitiesFolded((f) => !f)}
        quietLoading
        onView={onViewCheaperHub}
      />
    ) : null;

  const resultsListFooter = (
    <View>
      {resultsHasMore && status === 'COMPLETE' && !showNoMatch ? (
        <TouchableOpacity
          style={[styles.loadMoreBtn, { borderColor: theme.primary }]}
          onPress={() => void loadMoreResults()}
          disabled={loadingMoreResults}
          activeOpacity={0.8}
          accessibilityRole="button"
        >
          {loadingMoreResults ? (
            <ActivityIndicator size="small" color={theme.primary} />
          ) : (
            <>
              <Text style={[styles.loadMoreText, { color: theme.primary }]}>{t('load_more')}</Text>
              <AppIcon name="chevron-down" size={16} color={theme.primary} fallbackText="↓" />
            </>
          )}
        </TouchableOpacity>
      ) : null}
      {positioningSection}
    </View>
  );

  const resultsList = (
    isLoading && filtered.length === 0 ? (
      // Structure-preview cards (not a 3D cube) — page shape before results arrive.
      <View style={{ flex: 1 }}>
        <View style={[styles.listContent, { paddingHorizontal: resultsGutter }]}>
          <ResultsSkeletonList theme={theme} count={4} roundTrip={tripType === 'round-trip'} />
        </View>
        {positioningSection}
      </View>
    ) : showEmpty ? (
      <View style={{ flex: 1 }}>
        <View style={styles.listContentEmpty}>
          <View
            style={[
              styles.emptyWrap,
              { backgroundColor: theme.cardBg, borderColor: theme.cardBorder },
            ]}
          >
            <View style={{ marginBottom: 12 }}>
              <AppIcon name="airplane-outline" size={48} color={theme.textMuted} fallbackText={t('no_flights_found')} />
            </View>
            <Text style={[styles.emptyTitle, { color: theme.text }]}>
              {storeParams?.cabinClass && storeParams.cabinClass !== 'ECONOMY'
                ? t('no_flights_cabin')
                : t('no_flights_found')}
            </Text>
            <Text style={[styles.emptyText, { color: theme.textMuted }]}>
              {storeParams?.cabinClass && storeParams.cabinClass !== 'ECONOMY'
                ? t('no_flights_cabin_tip')
                : t('no_flights_tip')}
            </Text>
          </View>
        </View>
        {positioningSection}
      </View>
    ) : (
      <FlatList
        ref={resultsListRef}
        data={filtered}
        keyExtractor={(item) => item.id}
        ListHeaderComponent={
          status === 'COMPLETE' && results.length > 0 ? (
            <SearchSourcesBanner
              stats={providerStats}
              loadedCount={results.length}
              totalCount={resultsTotal}
            />
          ) : null
        }
        renderItem={({ item, index }) => (
          <StaggeredEntrance index={index} style={{ marginVertical: 4 }}>
            <FlightResultCard
              option={item}
              onDetails={() => openDetails(item)}
              bookLoading={false}
              bookLabel={t('select_flight')}
              tripType={tripType}
              searchReturnDate={formParams.returnDate || storeParams?.returnDate}
              searchReturnRoute={searchReturnRoute}
              passengerCount={
                (storeParams?.adults ?? 0) +
                (storeParams?.children ?? 0) +
                (storeParams?.infants ?? 0)
              }
              saved={savedFingerprints.has(flightFingerprint(item))}
              saveBusy={saveFlightBusyId === item.id}
              onToggleSave={() => {
                void handleToggleSaveFlight(item);
              }}
            />
          </StaggeredEntrance>
        )}
        ItemSeparatorComponent={() => <View style={{ height: 2 }} />}
        ListFooterComponent={resultsListFooter}
        ListEmptyComponent={
          showNoMatch ? (
            <View
              style={[
                styles.emptyWrap,
                { backgroundColor: theme.cardBg, borderColor: theme.cardBorder },
              ]}
            >
              <View style={{ marginBottom: 12 }}>
                <AppIcon name="filter-outline" size={48} color={theme.textMuted} fallbackText={t('filters')} />
              </View>
              <Text style={[styles.emptyTitle, { color: theme.text }]}>
                {t('no_flights_match')}
              </Text>
              <Text style={[styles.emptyText, { color: theme.textMuted }]}>
                {filters.maxStops === 0
                  ? t('no_direct_flights_tip')
                  : t('try_filters')}
              </Text>
            </View>
          ) : null
        }
        contentContainerStyle={[
          filtered.length === 0 && !showEmpty ? styles.listContentEmpty : styles.listContent,
          { paddingHorizontal: resultsGutter },
        ]}
      />
    )
  );

  const openEditSearch = () => {
    if (storeParams) {
      setFormParams({ ...defaultFormParams, ...storeParams });
      setTripType(storeParams.returnDate ? 'round-trip' : 'one-way');
    }
    setShowEditSearchModal(true);
  };

  const sidebarSearchForm = isDynamicDestinations ? (
    <DynamicDestinationsFormContent
      params={formParams}
      update={updateDynamicFormParams}
      updateExtra={updateDynamicExtra}
      addExtraDestination={addDynamicExtra}
      removeExtraDestination={removeDynamicExtra}
      onSearch={handleSidebarSearch}
      loading={sidebarSearchLoading}
      error={sidebarSearchError}
      compact
    />
  ) : (
    <SearchFormContent
      params={formParams}
      update={updateFormParams}
      tripType={tripType}
      setTripType={setTripType}
      onSearch={handleSidebarSearch}
      onPassengerCabinDone={() => {
        setShowEditSearchModal(false);
        handleSidebarSearch();
      }}
      loading={sidebarSearchLoading}
      error={sidebarSearchError}
      compact
    />
  );

  const modalSearchForm = isDynamicDestinations ? (
    <DynamicDestinationsFormContent
      params={formParams}
      update={updateDynamicFormParams}
      updateExtra={updateDynamicExtra}
      addExtraDestination={addDynamicExtra}
      removeExtraDestination={removeDynamicExtra}
      onSearch={handleSidebarSearch}
      loading={sidebarSearchLoading}
      error={sidebarSearchError}
      compact
      embedded
    />
  ) : (
    <SearchFormContent
      params={formParams}
      update={updateFormParams}
      tripType={tripType}
      setTripType={setTripType}
      onSearch={handleSidebarSearch}
      onPassengerCabinDone={() => {
        setShowEditSearchModal(false);
        handleSidebarSearch();
      }}
      loading={sidebarSearchLoading}
      error={sidebarSearchError}
      compact
      embedded
    />
  );

  const destinationMoodCode = (params?.destination || formParams.destination || '').trim();
  const tripMoodCodes = isDynamicDestinations
    ? collectTripDestinationCodes({ ...formParams, ...params })
    : destinationMoodCode
      ? [destinationMoodCode]
      : [];

  return (
    <View style={[styles.container, { backgroundColor: theme.screenBg }]}>
      <SearchSummaryBar
        headline={tripSummary.headline}
        subtitle={tripSummary.subtitle}
        summary={tripSummary.plain}
        showEditButton={!showSearchBesideResults}
        onEditPress={openEditSearch}
        tone="plain"
        contentPadding={resultsGutter}
      />
      {tripMoodCodes.length > 0 && (
        <View style={[styles.moodStrip, { paddingHorizontal: resultsGutter }]}>
          {tripMoodCodes.length === 1 ? (
            <DestinationMoodBanner destinationCode={tripMoodCodes[0]} variant="compact" />
          ) : (
            <DestinationMoodStrip destinationCodes={tripMoodCodes} variant="compact" />
          )}
        </View>
      )}

      <EditSearchModal
        visible={showEditSearchModal}
        onClose={() => setShowEditSearchModal(false)}
        title={isDynamicDestinations ? t('dd_title') : t('change_search')}
        tall={isDynamicDestinations}
      >
        {modalSearchForm}
      </EditSearchModal>

      {/* Keep a thin banner while waiting — belt + suspenders with the cube. */}
      {showSearchProgressBanner && (
        <SearchProgressBanner
          language={language}
          theme={theme}
          nearComplete={searchNearComplete}
          progress={searchProgress}
          providerStats={providerStats}
        />
      )}

      <View style={[styles.main, isRTL && { direction: 'rtl' }]}>
        {showSearchBesideResults ? (
          <>
            {/* RTL: Search (right) | Results (center) | Filters (left). LTR: Search (left) | Results (center) | Filters (right). */}
            {isRTL ? (
              <>
                <View
                  style={[
                    styles.searchColumn,
                    styles.searchColumnRTL,
                    breakpoint === 'tablet' && styles.searchColumnTablet,
                    { borderLeftColor: theme.cardBorder },
                  ]}
                >
                    <ScrollView style={styles.searchColumnScroll} contentContainerStyle={styles.searchColumnContent} keyboardShouldPersistTaps="handled">
                      {sidebarSearchForm}
                    </ScrollView>
                </View>
                <Animated.View style={[styles.resultsColumn, { opacity: fadeAnim }]}>
                  <View style={[styles.toolbar, styles.toolbarSortOnly, { backgroundColor: theme.cardBg, borderBottomColor: theme.cardBorder, paddingHorizontal: resultsGutter }]}>
                    <SortBar
                      sortField={sortField}
                      sortOrder={sortOrder}
                      onSort={toggleSort}
                      resultCount={filtered.length}
                      trailing={cheaperCitiesToolbarSlot}
                    />
                  </View>
                  {resultsList}
                </Animated.View>
                <FiltersPanel
                  variant="sidebar"
                  sidebarPosition="left"
                  filters={filters}
                  onFiltersChange={(f) => searchActions.setFilters(f)}
                  results={results}
                  noResults={results.length === 0}
                  {...filtersPanelSaveProps}
                />
              </>
            ) : (
              <>
                <View
                  style={[
                    styles.searchColumn,
                    breakpoint === 'tablet' && styles.searchColumnTablet,
                    { borderRightColor: theme.cardBorder },
                  ]}
                >
                    <ScrollView style={styles.searchColumnScroll} contentContainerStyle={styles.searchColumnContent} keyboardShouldPersistTaps="handled">
                      {sidebarSearchForm}
                    </ScrollView>
                </View>
                <Animated.View style={[styles.resultsColumn, { opacity: fadeAnim }]}>
                  <View style={[styles.toolbar, styles.toolbarSortOnly, { backgroundColor: theme.cardBg, borderBottomColor: theme.cardBorder, paddingHorizontal: resultsGutter }]}>
                    <SortBar
                      sortField={sortField}
                      sortOrder={sortOrder}
                      onSort={toggleSort}
                      resultCount={filtered.length}
                      trailing={cheaperCitiesToolbarSlot}
                    />
                  </View>
                  {resultsList}
                </Animated.View>
                <FiltersPanel
                  variant="sidebar"
                  sidebarPosition="right"
                  filters={filters}
                  onFiltersChange={(f) => searchActions.setFilters(f)}
                  results={results}
                  noResults={results.length === 0}
                  {...filtersPanelSaveProps}
                />
              </>
            )}
          </>
        ) : (
          <>
            {!isDesktop && breakpoint === 'tablet' && (
              <FiltersPanel
                variant="sidebar"
                sidebarPosition={isRTL ? 'right' : 'left'}
                filters={filters}
                onFiltersChange={(f) => searchActions.setFilters(f)}
                results={results}
                noResults={results.length === 0}
                {...filtersPanelSaveProps}
              />
            )}
            <View style={styles.resultsColumn}>
              <View
                style={[
                  styles.toolbar,
                  styles.toolbarStacked,
                  { backgroundColor: theme.cardBg, borderBottomColor: theme.cardBorder, paddingHorizontal: resultsGutter },
                ]}
              >
                <View style={styles.toolbarSortWrapFull}>
                  <SortBar
                    sortField={sortField}
                    sortOrder={sortOrder}
                    onSort={toggleSort}
                    resultCount={filtered.length}
                  />
                </View>
                <View style={[styles.toolbarActions, styles.toolbarActionsRow, isRTL && { flexDirection: 'row-reverse' }]}>
                  {cheaperCitiesToolbarSlot}
                  {showFiltersShortcut ? (
                    <TouchableOpacity
                      style={[
                        styles.filtersBtn,
                        {
                          backgroundColor: theme.controlBg,
                          flexDirection: isRTL ? 'row-reverse' : 'row',
                          alignItems: 'center',
                          gap: 6,
                        },
                      ]}
                      onPress={() => setShowFiltersModal(true)}
                      accessibilityRole="button"
                      accessibilityLabel={t('filters')}
                    >
                      <AppIcon name="filter-outline" size={18} color={theme.text} fallbackText={t('filters')} />
                      <Text style={[styles.filtersBtnText, { color: theme.text }]}>{t('filters')}</Text>
                    </TouchableOpacity>
                  ) : null}
                </View>
              </View>
              {showFiltersShortcut ? (
                <FiltersPanel
                  variant="modal"
                  visible={showFiltersModal}
                  onClose={() => setShowFiltersModal(false)}
                  filters={filters}
                  onFiltersChange={(f) => searchActions.setFilters(f)}
                  results={results}
                  noResults={results.length === 0}
                  {...filtersPanelSaveProps}
                />
              ) : null}
              <Animated.View style={{ flex: 1, opacity: fadeAnim }}>
                {resultsList}
              </Animated.View>
            </View>
          </>
        )}
      </View>

      {positioningDetails && (
        <HubRouteSummaryModal
          visible
          onClose={() => setPositioningDetails(null)}
          routeTitle={`${storeParams?.origin} → ${positioningDetails.hubAirport} → ${storeParams?.destination}`}
          legs={[
            {
              label: `${storeParams?.origin} → ${positioningDetails.hubAirport}`,
              amount: positioningDetails.positioningPrice.amount,
              currency: positioningDetails.positioningPrice.currency,
            },
            {
              label: `${positioningDetails.hubAirport} → ${storeParams?.destination}`,
              amount: positioningDetails.hubFlightPrice.amount,
              currency: positioningDetails.hubFlightPrice.currency,
            },
          ]}
          totalAmount={positioningDetails.totalPrice.amount}
          totalCurrency={positioningDetails.totalPrice.currency}
          directAmount={positioningDetails.savings.amount + positioningDetails.totalPrice.amount}
          directCurrency={positioningDetails.totalPrice.currency}
          savingsAmount={positioningDetails.savings.amount}
          savingsCurrency={positioningDetails.savings.currency}
          footer={
            <>
              <Text style={{ color: theme.textMuted, fontSize: 13, marginBottom: 4 }}>
                {t('positioning_split_hint')}
              </Text>
              <TouchableOpacity
                style={[styles.positioningPrimaryBtn, { backgroundColor: theme.buttonBg, borderRadius: theme.radiusMd }]}
                onPress={() => void openHubLegResults('positioning')}
                activeOpacity={0.8}
              >
                <Text style={[styles.positioningPrimaryBtnText, { color: theme.buttonText, fontFamily: theme.fontBody }]}>
                  {t('search_route_leg')
                    .replace('{from}', storeParams?.origin || '')
                    .replace('{to}', positioningDetails.hubAirport)}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.positioningPrimaryBtn, { backgroundColor: theme.buttonBg, borderRadius: theme.radiusMd }]}
                onPress={() => void openHubLegResults('hub')}
                activeOpacity={0.8}
              >
                <Text style={[styles.positioningPrimaryBtnText, { color: theme.buttonText, fontFamily: theme.fontBody }]}>
                  {t('search_route_leg')
                    .replace('{from}', positioningDetails.hubAirport)
                    .replace('{to}', storeParams?.destination || '')}
                </Text>
              </TouchableOpacity>
            </>
          }
        />
      )}

      <FlightDetailsModal
        visible={detailsOption != null}
        onClose={closeDetails}
        sessionId={sessionId}
        option={detailsOption}
        searchParams={storeParams}
        passengerCount={
          (storeParams?.adults ?? 0) +
          (storeParams?.children ?? 0) +
          (storeParams?.infants ?? 0)
        }
      />

      {showSlowPopup && (
        <View
          style={[
            styles.slowPopup,
            { backgroundColor: theme.cardBg, borderColor: theme.cardBorder },
          ]}
        >
          <View style={styles.slowPopupRow}>
            <AppIcon name="time-outline" size={14} color={theme.textMuted} fallbackText="" />
            <Text style={[styles.slowPopupText, { color: theme.textMuted }]}>
              {t('results_slow_hint')}
            </Text>
            <TouchableOpacity
              onPress={() => setShowSlowPopup(false)}
              style={styles.slowPopupClose}
              activeOpacity={0.7}
            >
              <AppIcon name="close" size={14} color={theme.textMuted} fallbackText={t('close')} />
            </TouchableOpacity>
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },

  summaryBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    gap: 12,
  },
  summaryText: { fontSize: 14, fontWeight: '600', flex: 1 },
  editSearchBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 20,
    borderWidth: 1,
    gap: 5,
  },
  editSearchBtnText: { fontSize: 13, fontWeight: '600' },

  editSearchOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  editSearchModalCard: {
    width: '100%',
    maxWidth: 480,
    maxHeight: '90%',
    borderRadius: 16,
    borderWidth: 1,
    overflow: 'hidden',
  },
  editSearchModalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 14,
    paddingHorizontal: 18,
    borderBottomWidth: 1,
  },
  editSearchModalTitle: { fontSize: 18, fontWeight: '700' },
  editSearchModalClose: { padding: 6 },
  editSearchModalCloseText: { fontSize: 20 },
  editSearchModalScroll: { maxHeight: 480 },
  editSearchModalScrollTall: { maxHeight: 640 },
  editSearchModalContent: { padding: 18, paddingBottom: 28 },

  moodStrip: {
    paddingTop: 2,
    paddingBottom: 4,
  },
  searchColumn: {
    width: layoutTokens.resultsSearchColumnWidth,
    minWidth: 248,
    maxWidth: 300,
    borderRightWidth: 1,
  },
  searchColumnTablet: {
    width: layoutTokens.resultsSearchColumnWidthTablet,
    minWidth: 212,
    maxWidth: 248,
  },
  searchColumnRTL: { borderRightWidth: 0, borderLeftWidth: 1 },
  searchColumnScroll: { flex: 1 },
  searchColumnContent: { padding: 14, paddingBottom: 28 },

  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    paddingHorizontal: 16,
  },
  bannerText: { marginLeft: 10, fontSize: 13, fontWeight: '500' },

  main: { flex: 1, flexDirection: 'row' },
  resultsColumn: { flex: 1, minWidth: 0 },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: StyleSheet.hairlineWidth,
    zIndex: 10,
    position: 'sticky' as any,
    top: 0,
    minWidth: 0,
    overflow: 'hidden',
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 8,
  },
  toolbarSortOnly: {
    alignItems: 'stretch',
    justifyContent: 'flex-start',
  },
  toolbarStacked: {
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: 8,
    paddingTop: 8,
    paddingBottom: 10,
  },
  toolbarSortWrap: {
    flex: 1,
    minWidth: 0,
    maxWidth: 380,
  },
  toolbarSortWrapFull: {
    width: '100%',
    maxWidth: '100%',
  },
  toolbarActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
    paddingRight: 2,
  },
  toolbarActionsRow: {
    width: '100%',
    justifyContent: 'flex-end',
  },
  toolbarActionsCities: {
    justifyContent: 'flex-start',
    flex: 1,
    minWidth: 0,
  },
  toolbarCheaperCities: {
    flex: 1,
    minWidth: 0,
    maxWidth: '100%',
  },
  filtersBtn: {
    flexShrink: 0,
    paddingVertical: 8,
    paddingHorizontal: 11,
    borderRadius: 12,
  },
  filtersBtnText: { fontSize: 12, fontWeight: '600' },
  cheaperChip: {
    paddingVertical: 7,
    paddingHorizontal: 10,
    borderRadius: 12,
    borderWidth: 1,
    maxWidth: 200,
    flexShrink: 1,
  },
  cheaperChipText: { fontSize: 11, fontWeight: '600' },

  listContent: { paddingVertical: 6, paddingBottom: 20 },
  listContentEmpty: { flex: 1, justifyContent: 'center', padding: 24 },
  emptyWrap: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 32,
    borderRadius: 16,
    borderWidth: 1,
  },
  emptyTitle: { fontSize: 18, fontWeight: '600', marginBottom: 8, textAlign: 'center' },
  emptyText: { fontSize: 14, textAlign: 'center', paddingHorizontal: 24, lineHeight: 20 },
  retryBtn: {
    paddingVertical: 10,
    paddingHorizontal: 20,
    borderRadius: 10,
    borderWidth: 1,
  },
  retryBtnText: { fontSize: 15, fontWeight: '600' },
  centered: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 32 },
  error: { fontSize: 18 },

  positioningSection: {
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 16,
    gap: 4,
  },
  positioningHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  positioningTitle: {
    fontSize: 13,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  positioningFoldTrigger: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  positioningFoldTriggerText: {
    fontSize: 12,
    fontWeight: '600',
  },
  positioningRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 7,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 10,
    marginBottom: 4,
    gap: 6,
  },
  positioningHub: {
    fontSize: 13,
    fontWeight: '600',
  },
  positioningMeta: {
    fontSize: 11,
  },
  positioningBtn: {
    paddingVertical: 5,
    paddingHorizontal: 8,
    borderRadius: 999,
  },
  positioningBtnText: {
    fontSize: 11,
    fontWeight: '600',
  },
  positioningPrimaryBtn: {
    marginTop: 8,
    paddingVertical: 11,
    paddingHorizontal: 14,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  positioningPrimaryBtnText: {
    fontSize: 14,
    fontWeight: '700',
  },
  slowPopup: {
    position: 'absolute',
    right: 12,
    bottom: 20,
    maxWidth: 320,
    borderRadius: 10,
    borderWidth: 1,
    paddingVertical: 8,
    paddingHorizontal: 10,
    shadowColor: '#000',
    shadowOpacity: 0.12,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 4 },
    elevation: 4,
  },
  slowPopupRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  slowPopupText: {
    flex: 1,
    fontSize: 11,
    marginHorizontal: 6,
  },
  slowPopupClose: {
    paddingHorizontal: 4,
    paddingVertical: 4,
  },
  loadMoreBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginTop: 8,
    marginBottom: 12,
    paddingVertical: 12,
    borderRadius: 10,
    borderWidth: 1,
  },
  loadMoreText: { fontSize: 14, fontWeight: '600' },
});
