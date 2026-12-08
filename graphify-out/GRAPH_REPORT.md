# Graph Report - flight_captain-react  (2026-12-08)

## Corpus Check
- 422 files · ~287,016 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 3 file(s) not represented in the graph (top: (none) 3)

## Summary
- 3703 nodes · 11751 edges · 156 communities (122 shown, 34 thin omitted)
- Extraction: 91% EXTRACTED · 9% INFERRED · 0% AMBIGUOUS · INFERRED: 1050 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `d14d2299`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- context.Context
- skyGovernor.js
- run_once
- Issue
- SelectBestOffer
- session_store.go
- frontend/package.json
- useTheme
- Features
- FlightOption
- flight-scraper/package.json
- GF2SearchAirports
- BookingOptionsFooter.tsx
- compilerOptions
- FlightDetailsModal.tsx
- FlightOption
- MonthDealsScreen.tsx
- RuntimeConfigContext.tsx
- ErrorBoundary
- server.go
- main
- ApiClient
- skyscanner.js
- CanonicalSegment
- TestResult
- runtime_config.go
- useResponsive.ts
- expo
- config_loader.py
- auth.go
- warm.js
- api.ts
- SearchCandidate
- ThemeContext.tsx
- explore_cache.go
- skyHomeKeepalive.js
- Backend QA Automation Tool
- handleCreateSession
- auth_test.go
- search.ts
- DynamicDestinationsFormContent.tsx
- models.py
- ExploreScreen.tsx
- Fly-Fix – Frontend
- environment
- api.ts
- test_cases
- debug-skyscanner-live.js
- gen_explore_airport_coords.py
- log
- flightcaptainweb
- SearchRequest
- Nginx Proxy Manager — fly-fix TLS checklist
- env_int
- googleflights2_provider.go
- ref_node_assert
- kiwi.js
- steps
- flyfix-frontend
- skyscannerParse.js
- .searchSerpAPIGoogleFlights
- destinationMood.ts
- bookingPrefillURL
- npm
- hold_pause_preflight
- testing.T
- skyPace.js
- nginx-proxy-manager (VPS edge)
- BuildLegAirlineDirectURL
- resolvePartners.js
- MultiSearchResult
- AuthContext.tsx
- TestPxX11HoldReplay
- types/index.ts
- VerifyCandidate
- normalize_wall_entry
- ProviderResult
- ReportWriter
- .to_dict
- flyfix.ts
- SortBar.tsx
- Fly-Fix UI / UX
- server_baggage_test.go
- backend_api_contracts.md
- ensure-edge-proxy.sh
- FiltersPanel.tsx
- Flight scraper (multisite)
- resolveBookingRedirectURL
- install-edge-proxy-cron.sh
- sync-edge-stack.sh
- time.Time
- scrape.js
- explore.ts
- Fly-Fix — Design System & Cursor Redesign Playbook
- attachQuotedPriceMeta
- Fly-Fix architecture map (graphify cross-links)
- handleCreateSession
- .Search
- ensure-flight-vnc.sh
- ensure-flight-chrome.sh
- ensure-scraper-proxy-forwarder.sh
- docker-entrypoint.sh
- after-reboot-flight.sh
- dealsCache.ts
- Frontend Design
- test-roundtrip-legs.js
- ResultsScreen
- ResolveProvider
- flight-chrome-watchdog.sh
- AirportAutocomplete.tsx
- gf2-rapidapi-probe.sh
- Fixes (problems they solve)
- placeSearch.ts
- affiliate.ts
- Graphify knowledge graph
- CalendarModal.tsx
- wait_for_search_idle
- migrate_state
- .doSearchOneMarket
- main
- Fly-Fix production debug (cursor-debug)
- flight-scraper
- flyfix-api
- Fixes (problems they solve)
- services
- environment
- LocaleContextValue
- handleBookingResolve
- px-x11-hold-replay.py
- px-x11-hold-replay-watch.sh
- ensure-flight-stack.sh
- ThemeContextValue
- rotate-scraper-proxy-session.sh
- results.md
- install-flight-chrome-watchdog.sh
- install-flight-stack-service.sh
- screenError
- gf2ExploreSearchOneDestination
- data/airports.ts
- destinationLabelForCode
- apiGet
- DatePickerCalendar.tsx
- server_carrier_test.go
- PX Hold input planes (ops note)
- backend-dockerfile.md
- flight-scraper-dockerfile.md
- frontend-dockerfile.md
- frontend-nginx.md
- hostinger-nginx-spa.md

## God Nodes (most connected - your core abstractions)
1. `useTheme()` - 127 edges
2. `useLocale()` - 113 edges
3. `react` - 93 edges
4. `react-native` - 87 edges
5. `ProviderResult` - 69 edges
6. `ResultsScreen()` - 66 edges
7. `AppIcon()` - 62 edges
8. `MonthDealsScreen()` - 54 edges
9. `runBookingMatch()` - 54 edges
10. `FlightDetailsModal()` - 49 edges

## Surprising Connections (you probably didn't know these)
- `5. Shared leg chrome helpers` --references--> `formatDuration()`  [INFERRED]
  docs/untangle-booking-decision-log.md → frontend/src/utils/legSummary.ts
- `Kiwi provider (scraper + normalize)` --references--> `scrapeKiwi()`  [EXTRACTED]
  docs/architecture-map.md → services/flight-scraper/src/sites/kiwi.js
- `Flight scraper (multisite)` --references--> `OtaScraperProvider`  [INFERRED]
  services/flight-scraper/README.md → backend/search/ota_scraper_provider.go
- `2. Prefill price is a search quote, not a comparable airline fare` --references--> `applyAirlinePrefillPricing()`  [INFERRED]
  docs/untangle-booking-decision-log.md → backend/booking_resolve.go
- `2. Prefill price is a search quote, not a comparable airline fare` --references--> `comparableAirlinePrice()`  [INFERRED]
  docs/untangle-booking-decision-log.md → frontend/src/ui/bookingDualDisplay.ts

## Import Cycles
- 2-file cycle: `services/flight-scraper/src/browser/session.js -> services/flight-scraper/src/browser/skyHomeKeepalive.js -> services/flight-scraper/src/browser/session.js`
- 3-file cycle: `services/flight-scraper/src/browser/session.js -> services/flight-scraper/src/browser/skyHomeKeepalive.js -> services/flight-scraper/src/warm.js -> services/flight-scraper/src/browser/session.js`

## Communities (156 total, 34 thin omitted)

### Community 0 - "context.Context"
Cohesion: 0.11
Nodes (25): optionVendorFromQuote(), findBookingOptionsArray(), firstPartnerBookingOption(), firstPartnerURLInMap(), firstStringByKeys(), isPartnerBookingList(), parseGF2BookingOptions(), partnerRequestTokenFromMap() (+17 more)

### Community 1 - "skyGovernor.js"
Cohesion: 0.06
Nodes (74): Skyscanner governor + route cache + siteStats, ProviderSiteStat, chromeColdRemainingMs(), acquireSkyNav(), cachePath(), cacheResultPayload(), cacheTtlMs(), canNavigateNow() (+66 more)

### Community 2 - "run_once"
Cohesion: 0.15
Nodes (13): acquire_lock(), activate_tab(), build_plan(), chrome_geometry(), ensure_captcha_document_focus(), focus_flight_chrome(), main(), parse_sanitized() (+5 more)

### Community 3 - "Issue"
Cohesion: 0.10
Nodes (29): relPathForDisplay(), RunPlainNodeSyntaxCheck(), RunTypeScriptCheck(), truncateRunes(), filterPythonModelFieldFalsePositives(), leadingSpaceLen(), shouldDropPythonUnusedVar(), collapseTSNodeCheckFalsePositives() (+21 more)

### Community 4 - "SelectBestOffer"
Cohesion: 0.06
Nodes (33): classifyURLType(), domainFromURL(), floatPtr(), TestClassifyURLType_genericVsExact(), TestSelectBestOffer_cheapestOTAOverAirline(), TestSelectBestOffer_conflictingCandidatesPicksCheapest(), TestSelectBestOffer_missingPrice(), TestSelectBestOffer_multipleMatching() (+25 more)

### Community 5 - "session_store.go"
Cohesion: 0.14
Nodes (24): loadSearchSession(), markSessionFailed(), publishSessionSnapshot(), TestLoadSearchSession_Expiry(), searchSessionTTL(), startSearchSessionCleanup(), cleanupPersistedSessions(), importLegacyJSONSessions() (+16 more)

### Community 6 - "frontend/package.json"
Cohesion: 0.06
Nodes (41): config, { getDefaultConfig }, dependencies, expo@~52.0.0, @expo/metro-runtime@~4.0.1, expo-status-bar@~2.0.0, react@18.3.1, react-dom@18.3.1 (+33 more)

### Community 7 - "useTheme"
Cohesion: 0.05
Nodes (87): AppIcon(), AppIconLibrary, AppIconProps, styles, ClearableTextInput(), ClearableTextInputProps, styles, DisplayPriceProps (+79 more)

### Community 8 - "Features"
Cohesion: 0.06
Nodes (32): AdSense & consent (CMP), Affiliate setup (optional), Backend, Booking Redirect, Cheaper departure cities (positioning optimizer), Environment, Environment, Explore (Anywhere) (+24 more)

### Community 9 - "FlightOption"
Cohesion: 0.06
Nodes (68): AirportCityResult, AirportCitySearchResponse, AirportCityType, AirportLike, CanonicalFingerprint(), TestCapOptionsKeepingVariety(), Carrier, TestProviderResultsToFlightOptions_PreservesCarrierName() (+60 more)

### Community 10 - "flight-scraper/package.json"
Cohesion: 0.13
Nodes (16): express, dependencies, express@^4.21.2, playwright@^1.49.1, description, engines, node, playwright (+8 more)

### Community 11 - "GF2SearchAirports"
Cohesion: 0.08
Nodes (69): airlineDomainForCarrier(), applySearchQuoteToOffer(), bookingMatchPriceNormalizer(), dedupeGF2PartnerOffers(), gf2OffersHavePrice(), gf2PartnerOfferFromQuoteURL(), gf2PartnerOfferFromResolved(), gf2PartnerOfferFromURL() (+61 more)

### Community 12 - "BookingOptionsFooter.tsx"
Cohesion: 0.06
Nodes (63): BookingResolveRequest, BookingResolveResponse, BookingResolveStatus, bookingRetryDelayMs(), fetchBookingResolveOnce(), isPartnerCheckoutOffer(), isSafeBookingUrl(), isTransientBookingFetchError() (+55 more)

### Community 13 - "compilerOptions"
Cohesion: 0.11
Nodes (17): compilerOptions, baseUrl, isolatedModules, jsx, lib, module, moduleResolution, noEmit (+9 more)

### Community 14 - "FlightDetailsModal.tsx"
Cohesion: 0.04
Nodes (93): pickPrimaryBookingUrl(), AirlineLogo(), AirlineLogoRow(), Props, s, DisplayPrice(), CarrierChip(), s (+85 more)

### Community 15 - "FlightOption"
Cohesion: 0.06
Nodes (41): TestMarketingCarrierForScopeUsesSegmentCarrier(), allocateLegQuoteAmount(), attachQuotedPriceMeta(), flightLegDurationMinutes(), keepBookingLinksOnMismatch(), legBookingToken(), legDeepLink(), legPartnerArraysAligned() (+33 more)

### Community 16 - "MonthDealsScreen.tsx"
Cohesion: 0.05
Nodes (65): createSearchSessionWithRetry(), getRuntimeConfig(), CheaperCitiesOption, openHubLegResults(), buildDealsPositioningSignature(), cheapestOptionId(), dealBestScore(), findCheapestFlightForDate() (+57 more)

### Community 17 - "RuntimeConfigContext.tsx"
Cohesion: 0.15
Nodes (19): apiRequest(), adminAuthHeaders(), fetchAdminRuntimeConfig(), fetchRuntimeConfig(), saveAdminRuntimeConfig(), setRuntimeConfigStore(), RuntimeConfigContext, RuntimeConfigContextValue (+11 more)

### Community 18 - "ErrorBoundary"
Cohesion: 0.14
Nodes (4): ErrorBoundary, Props, s, State

### Community 19 - "server.go"
Cohesion: 0.10
Nodes (71): GetClicksSummary(), init(), registerExtraAirlineProviders(), bookingResolveMaxConcurrentFromEnv(), envDurationMinutes(), init(), BookingResolveRequest, ClicksByProvider (+63 more)

### Community 22 - "skyscanner.js"
Cohesion: 0.09
Nodes (50): com, fr, req, assert, test, getBlockState(), pageChallengeText(), skyPageHasResultsUrl() (+42 more)

### Community 23 - "CanonicalSegment"
Cohesion: 0.08
Nodes (51): TestLookupAirlineIATA_Israir(), extractFlightNumbers(), flightNumberInText(), flightNumbersEquivalent(), splitFlightDesignator(), textContainsAirport(), textContainsAny(), timeMatches() (+43 more)

### Community 25 - "runtime_config.go"
Cohesion: 0.22
Nodes (16): adminAccessConfigured(), configRangeError, adminTokenConfigured(), defaultRuntimeConfig(), errConfigOutOfRange(), getRuntimeConfig(), handleAdminRuntimeConfig(), initRuntimeConfigStore() (+8 more)

### Community 26 - "useResponsive.ts"
Cohesion: 0.08
Nodes (39): Responsive, KEYS, s, SortBar(), SortBarProps, SortOption, ContactScreen(), LegalKind (+31 more)

### Community 27 - "expo"
Cohesion: 0.13
Nodes (14): expo, name, newArchEnabled, orientation, plugins, scheme, slug, userInterfaceStyle (+6 more)

### Community 28 - "config_loader.py"
Cohesion: 0.26
Nodes (11): _as_str(), load_test_cases(), _normalize_bool(), _normalize_dict(), _normalize_optional_int(), _normalize_status_codes(), _normalize_string_list(), _normalize_string_map() (+3 more)

### Community 29 - "auth.go"
Cohesion: 0.10
Nodes (48): getOTAProvider(), GetSessionAndOption(), ParseOptionIndex(), RecordClick(), ResolveProvider(), authUserJSON(), bearerTokenFromRequest(), bootstrapAdminUser() (+40 more)

### Community 30 - "warm.js"
Cohesion: 0.13
Nodes (38): pageLooksBlocked(), blockHeavyResources(), getOpenPageHook(), browserPromises, cdpConnectRetries(), { chromium, firefox }, closePageIfPoisoned(), closePoisonedTabs() (+30 more)

### Community 31 - "api.ts"
Cohesion: 0.07
Nodes (36): runs-on, steps, runs-on, steps, jobs, backend-search, frontend-phrases, prod-smoke (+28 more)

### Community 32 - "SearchCandidate"
Cohesion: 0.21
Nodes (7): corpusText(), stripHTMLTags(), truncate(), MockSearcher, PageFetcher, SearchCandidate, SerpAPISearcher

### Community 33 - "ThemeContext.tsx"
Cohesion: 0.08
Nodes (31): formatAirlineFilterLabel(), f, FiltersPanel(), FiltersPanelProps, SearchFilters, darkTheme, FONTS, getWebStorage() (+23 more)

### Community 34 - "explore_cache.go"
Cohesion: 0.10
Nodes (20): airportCoord, exploreEstimateInCurrency(), exploreEstimateRTPriceUSD(), explorePriceCacheGet(), explorePriceCacheIsFresh(), explorePriceCacheKey(), explorePriceCachePut(), getAirportCoord() (+12 more)

### Community 35 - "skyHomeKeepalive.js"
Cohesion: 0.12
Nodes (32): Chrome keepalive (Sky home + warm loop) + watchdogs, { chromium }, arg(), main(), cdpLockBusy(), chain, withCdpLock(), connectContext() (+24 more)

### Community 36 - "Backend QA Automation Tool"
Cohesion: 0.18
Nodes (10): Backend QA Automation Tool, Features, If the run feels slow or “stuck”, Notes, Optional AI Setup (Ollama), Output, Project Structure, Run (+2 more)

### Community 37 - "handleCreateSession"
Cohesion: 0.15
Nodes (13): CreateSearchSessionRequest, ExtraSearchLeg, SearchProgress, SearchSession, SearchSessionResultsResponse, SearchSessionStatus, finalizeSearchSession(), handleCreateSession() (+5 more)

### Community 38 - "auth_test.go"
Cohesion: 0.38
Nodes (10): initAuthStore(), purgeExpiredAuthSessions(), purgeExpiredAuthSessionsLoop(), initTestAuthDB(), randomTestPassword(), TestAuthLoginAndChangePassword(), TestAuthRegister(), TestAuthUserManagement() (+2 more)

### Community 39 - "search.ts"
Cohesion: 0.10
Nodes (36): CachedResult, createSearchSession(), ensureLegacyPurge(), fetchFresh(), getFromStorage(), getSearchSessionResults(), getStorage(), invalidateSearchSessionResultsCache() (+28 more)

### Community 40 - "DynamicDestinationsFormContent.tsx"
Cohesion: 0.12
Nodes (29): collectTripDestinationCodes(), DestinationMoodBanner(), DestinationMoodStrip(), moodSizeForVariant(), formCardStyles, makeFormThemedStyles(), s, SearchFormHeadline() (+21 more)

### Community 42 - "ExploreScreen.tsx"
Cohesion: 0.09
Nodes (37): GetDealsRangeParams, GetMonthDealsParams, useRuntimeConfig(), getAirportEntry(), buildMonthDays(), DateRangePicker(), goOffset(), DateRangePickerProps (+29 more)

### Community 43 - "Fly-Fix – Frontend"
Cohesion: 0.29
Nodes (6): Backend URL, Fly-Fix – Frontend, Main flows, Run, Setup, Structure

### Community 44 - "environment"
Cohesion: 0.06
Nodes (36): PLAYWRIGHT_HEADLESS, PORT, SCRAPER_CDP_CONNECT_RETRIES, SCRAPER_CDP_HEAL_REQUEST, SCRAPER_CDP_URLS, SCRAPER_PROXY_URL, SCRAPER_PX_HOLD_MS, SCRAPER_PX_SOLVE_ATTEMPTS (+28 more)

### Community 45 - "api.ts"
Cohesion: 0.09
Nodes (30): formatProviderError(), formatRelativeAge(), formatSkyGovernorStatus(), hasSiteDegradation(), isSkyGovernorInformational(), labelForProvider(), ProviderChip, providerChips() (+22 more)

### Community 46 - "test_cases"
Cohesion: 0.05
Nodes (40): departureDate, origin, byProvider, currency, error, from, items, route (+32 more)

### Community 47 - "debug-skyscanner-live.js"
Cohesion: 0.11
Nodes (17): req, skyUrl(), extractSkyscanner(), req, skyscannerUrl(), url, waitUntil(), DEFAULT_SITES (+9 more)

### Community 51 - "log"
Cohesion: 0.18
Nodes (9): clear_sky_block_until(), fetch_px_captcha_box(), inject(), log(), _signal_pids(), sleep_until(), write_sky_quiet(), write_sky_wall_cleared_gen() (+1 more)

### Community 53 - "SearchRequest"
Cohesion: 0.05
Nodes (54): TestCompleteExtraLegs(), TestExtraLegsFingerprint(), truncateStr(), TestOtaScraperProviderSearch(), TestRegistrySearchAllWithProgress(), TestIsOpenJaw(), TestResolveReturnAirports_classic(), TestResolveReturnAirports_openJaw() (+46 more)

### Community 54 - "Nginx Proxy Manager — fly-fix TLS checklist"
Cohesion: 0.40
Nodes (4): Nginx Proxy Manager — fly-fix TLS checklist, Reissue frontend cert (both names), Required proxy-host settings, Symptoms Chrome shows

### Community 55 - "env_int"
Cohesion: 0.16
Nodes (8): choose_same_wall_gap_s(), chrome_cold_remaining_ms(), cooldown_required_s(), env_int(), exhaust_requeue_s(), max_wall_requeues(), maybe_requeue_exhausted_wall(), same_wall_gap_range()

### Community 56 - "googleflights2_provider.go"
Cohesion: 0.07
Nodes (63): AirportLocation(), TestAirportLocation_UnknownFallsBackUTC(), TestParseGF2TimeWithDateHint_AirportLocal(), TestParseGF2TimeWithDateHint_TelAviv(), TestExtractGF2BookingToken(), TestExtractGF2BookingURL(), TestExtractGF2PartnerBookingTokenPrefersPartnerURL(), TestBuildGF2ResultFromItinerary_FlatFormat() (+55 more)

### Community 57 - "ref_node_assert"
Cohesion: 0.12
Nodes (13): assert, test, assert, test, assert, test, buildWarmUrlsForPass(), envTruthy() (+5 more)

### Community 58 - "kiwi.js"
Cohesion: 0.09
Nodes (34): assert, offers, pending, req, assert, offerTemplate(), clearKiwiSpaState(), ensureKiwiResultsUrl() (+26 more)

### Community 59 - "steps"
Cohesion: 0.08
Nodes (25): concurrency, cancel-in-progress, group, runs-on, steps, jobs, deploy, name (+17 more) <!-- pragma: allowlist secret -->

### Community 60 - "flyfix-frontend"
Cohesion: 0.22
Nodes (9): context, build, build, build, container_name, expose, networks, restart (+1 more)

### Community 61 - "skyscannerParse.js"
Cohesion: 0.12
Nodes (30): assert, english, firstPage, named, offers, radarOffers, req, segment() (+22 more)

### Community 62 - ".searchSerpAPIGoogleFlights"
Cohesion: 0.09
Nodes (18): collectSerpAPIFlightItems(), firstSerpAPIBookingToken(), gf2SerpAPIFallbackEnabled(), serpAPIKeyFromEnv(), serpAPITravelClassParam(), TestGf2SerpAPIFallbackEnabled(), TestSearchSerpAPIGoogleFlights_RoundTripWithToken(), TestSerpAPITravelClassParam() (+10 more)

### Community 63 - "destinationMood.ts"
Cohesion: 0.09
Nodes (21): add(), AIRPORT_DICTIONARY, ASSIGNED_URLS, BY_CODE, BY_COUNTRY, DestinationMood, hashCode(), MOOD_VARIANT_WIDTH (+13 more)

### Community 64 - "bookingPrefillURL"
Cohesion: 0.12
Nodes (32): resolveLegBookingRedirectURL(), openJawOption(), TestBookingLinkModeDefaultsToSkyscanner(), TestBookingRouteFromSessionOption_splitOmitsReturn(), TestBuildGoogleFlightsFallbackFromParams(), TestBuildLegOrSegmentBookingURL_segment(), TestBuildOneWayLegBookingURL(), TestBuildSkyscannerPrefillURL_oneWay() (+24 more)

### Community 65 - "npm"
Cohesion: 0.17
Nodes (11): networks, proxy, container_name, image, networks, ports, restart, volumes (+3 more)

### Community 66 - "hold_pause_preflight"
Cohesion: 0.22
Nodes (7): X11 Hold replay (PerimeterX captcha-v2), env_truthy(), _fb_monitor_chrome_pids(), gate_enabled(), _hold_pause_pids(), hold_pause_preflight(), _ollama_llama_pids()

### Community 67 - "testing.T"
Cohesion: 0.05
Nodes (81): TestPickAirlineDirectOffer_fullItineraryUsesLegZeroTemplate(), TestRunBookingMatch_skyscannerSessionDualWithCondorPrefill(), TestParseOtaOffers_normalizesIsrairDisplayName(), TestRunBookingMatch_kiwiMixedCarriersNoAustrianDeeplink(), TestRunBookingMatch_kiwiWizzSellerPrimaryWithAirlineSecondary(), TestRunBookingMatch_prodShapeKiwiIsrairGetsAirlinePrefill(), isOTAScrapedSource(), otaListingPrefillURL() (+73 more)

### Community 68 - "skyPace.js"
Cohesion: 0.09
Nodes (23): __dirname, failedIdx, file, lines, offenders, __dirname, dist, indexHtml (+15 more)

### Community 69 - "nginx-proxy-manager (VPS edge)"
Cohesion: 0.40
Nodes (4): Deploy sync, First-time / recovery, nginx-proxy-manager (VPS edge), On the server <!-- pragma: allowlist secret -->

### Community 70 - "BuildLegAirlineDirectURL"
Cohesion: 0.06
Nodes (33): TestBuildLegAirlineDirectURL_aegeanUsesFlightsHost(), TestBuildBASearchURL_roundTrip(), TestBuildLegAirlineDirectURL_britishAirwaysFlightList(), TestIsAffiliateTemplateBookingURL_baFlightList(), buildBASearchURL(), buildCondorSearchURL(), BuildLegAirlineDirectURL(), buildLHGroupSearchURL() (+25 more)

### Community 71 - "resolvePartners.js"
Cohesion: 0.17
Nodes (20): addPartner(), clickMatchingKiwiCard(), clickMatchingSkyscannerCard(), clocksFromSegments(), collectPartnerMap(), extractPartnersFromDom(), harvestSkyscannerDeeplinks(), hmFromIso() (+12 more)

### Community 72 - "MultiSearchResult"
Cohesion: 0.29
Nodes (6): TestSanitizeProviderErrorForUser(), TestRegistryFailureMessage_transientOutbound(), isSkippedProviderErr(), IsTransientSearchErrMsg(), SanitizeProviderErrorForUser(), MultiSearchResult

### Community 73 - "AuthContext.tsx"
Cohesion: 0.15
Nodes (15): AuthUser, changePassword(), fetchAuthMe(), loginWithPassword(), registerAccount(), AdminAuthProvider, applyUser(), AuthContext (+7 more)

### Community 75 - "types/index.ts"
Cohesion: 0.05
Nodes (59): stripStyles, styles, Variant, getAlmostDonePhrase(), getPhrasesForLanguage(), pickSearchStatusPhrase(), providerPhraseMap(), SEARCH_ALMOST_DONE (+51 more)

### Community 76 - "VerifyCandidate"
Cohesion: 0.08
Nodes (48): defaultBookingMatchRunner(), mustCanonicalForLog(), extractPrice(), cfgTest(), testConnectingTLVJFK(), TestExtractPrice_euroPrefixNotArrivalTime(), TestGenerateQueries_connecting(), TestGenerateQueries_direct() (+40 more)

### Community 77 - "normalize_wall_entry"
Cohesion: 0.23
Nodes (8): _coerce_attempt_ts(), count_attempts_in_window(), gate_cooldown_and_caps(), last_attempt_at(), last_relevant_attempt_at(), mark_wall_status(), normalize_wall_entry(), wall_attempts_cap()

### Community 78 - "ProviderResult"
Cohesion: 0.08
Nodes (35): DedupeProviderResults(), ItineraryFingerprint(), mergeSelfTransfer(), uniqueStrings(), TestCombineOneWayBatches(), TestCombineOneWayBatches_emptyBatch(), TestCombineOneWayBatches_keepsNonstopsBothWays(), TestCombineOneWayBatches_openJawReturnDiversity() (+27 more)

### Community 79 - "ReportWriter"
Cohesion: 0.16
Nodes (4): ReportWriter, main(), parse_args(), _print_unreachable_backend_hint()

### Community 81 - "flyfix.ts"
Cohesion: 0.29
Nodes (7): apiPost(), FlyfixInsightsGroup, FlyfixIssue, FlyfixRefinedReport, FlyfixSummary, refineIssues(), RefineIssuesRequestBody

### Community 82 - "SortBar.tsx"
Cohesion: 0.28
Nodes (10): Do not, Fly-Fix RTL / bidirectional text, Rules, Verify, formatAirportPath(), formatFlightTimeRange(), isolateLTR(), joinRouteCodes() (+2 more)

### Community 83 - "Fly-Fix UI / UX"
Cohesion: 0.20
Nodes (9): Avoid (AI-vibe tells), Checklist before shipping UI, Design north star, Fly-Fix UI / UX, Phase 0 decisions (locked), Prefer, Screen rules, Search form (boarding-pass ticket) (+1 more)

### Community 84 - "server_baggage_test.go"
Cohesion: 0.52
Nodes (6): applySoftStrictBaggage(), makeOfferWithBags(), makeOfferWithMissingBags(), TestApplySoftStrictBaggage(), TestClassifyOfferBaggage(), classifyOfferBaggage()

### Community 85 - "backend_api_contracts.md"
Cohesion: 0.18
Nodes (10): 1.1 Create Search Session, 1.2 Get Search Session Status & Results, 1. Flight Search Sessions, 2.1 Get Monthly Deals, 2. Monthly Deals API, 3.1 Search Airports & Cities, 3. Airport & City Autocomplete, 4. High-Level Handler Layout (Go) (+2 more)

### Community 87 - "FiltersPanel.tsx"
Cohesion: 0.22
Nodes (9): devDependencies, playwright@1.49.0, playwright, name, private, scripts, poll, ui (+1 more)

### Community 88 - "Flight scraper (multisite)"
Cohesion: 0.15
Nodes (11): Marker, Rules (prod), Sticky Flight Chrome (Facebook-monitor parity), Why VNC Hold clears PX and CDP mouse does not, Docker, Flight scraper (multisite), Residential EU proxy (optional), Run locally (+3 more)

### Community 89 - "resolveBookingRedirectURL"
Cohesion: 0.22
Nodes (8): Anti-patterns, Checklist, Color (implementation: `frontend/src/theme/tokens.ts`), Fly-Fix Design System (Master), Motion, Patterns, Signature, Typography

### Community 92 - "time.Time"
Cohesion: 0.11
Nodes (30): minutesOfDay(), bookingResolveCacheEntry, CodeshareFingerprint(), roundTimeToMinutes(), ClickRecord, putExploreSession(), exploreSession, FullRoundTrip (+22 more)

### Community 93 - "scrape.js"
Cohesion: 0.09
Nodes (29): assert, kiwi, pxSky, pxTight, sky, busyFlagPath(), chromeRecentlyRestarted(), chromeRestartedAtMs() (+21 more)

### Community 94 - "explore.ts"
Cohesion: 0.22
Nodes (7): ExploreResponse, getExploreDestinations(), GetExploreDestinationsParams, DestCardProps, doFetch(), loadMoreExplore(), ExploreDestination

### Community 95 - "Fly-Fix — Design System & Cursor Redesign Playbook"
Cohesion: 0.22
Nodes (8): 1. Product and brand direction, 2. Design tokens (proposed starting values), 3. Core product patterns, 4. Motion, 5. Cursor workflow phases, 6. Non-negotiable constraints, 7. Working method, Fly-Fix — Design System & Cursor Redesign Playbook

### Community 96 - "attachQuotedPriceMeta"
Cohesion: 0.40
Nodes (3): fin, full, half

### Community 97 - "Fly-Fix architecture map (graphify cross-links)"
Cohesion: 0.31
Nodes (9): getStorage(), languageToLocale(), loadSaved(), LocaleProvider(), setCurrency(), setLanguage(), setTimeDisplay(), save() (+1 more)

### Community 98 - "handleCreateSession"
Cohesion: 0.40
Nodes (4): Live & local search verification, Playwright MCP (local Cursor), Production smoke (read-only API + Playwright UI), Quick checks (no credentials)

### Community 99 - ".Search"
Cohesion: 0.12
Nodes (20): setCachedBookingResolve(), GF2EffectiveCacheTTL(), GF2EffectiveRateLimitPerMin(), TestDoSearchOne_marketFallbackOnEmptyIL(), TestSearch_classicRTEmptyFallsBackToDecomposed(), classicRoundTripMissingReturn(), filterCompleteClassicRoundTrip(), TestClassicRoundTripMissingReturn() (+12 more)

### Community 101 - "ensure-flight-chrome.sh"
Cohesion: 0.50
Nodes (7): chrome_proxy_args(), DISPLAY, ensure_gateway_proxy(), load_scraper_proxy_env(), log(), mark_flight_chrome_restarted(), ensure-flight-chrome.sh script

### Community 102 - "ensure-scraper-proxy-forwarder.sh"
Cohesion: 0.83
Nodes (3): load_scraper_proxy_env(), log(), ensure-scraper-proxy-forwarder.sh script

### Community 105 - "dealsCache.ts"
Cohesion: 0.33
Nodes (12): clearPendingDealsParams(), DealsParams, dealsParamsFingerprint(), getCachedDealsResults(), getLocalStorage(), getPendingDealsParams(), getSessionStorage(), migrateLegacySessionParams() (+4 more)

### Community 106 - "Frontend Design"
Cohesion: 0.25
Nodes (7): Design principles, Fly-Fix (this repo), Frontend Design, Ground your designs in the subject matter, More on writing in design, Process: plan, review against the brief, build, critique, Restraint and self-critique

### Community 107 - "test-roundtrip-legs.js"
Cohesion: 0.11
Nodes (22): a, arr, assert, b, dep, late, assert, conn (+14 more)

### Community 108 - "ResultsScreen"
Cohesion: 0.03
Nodes (106): Theme / results chrome, App(), linking, RTLWrapper(), getMonthDeals(), defaultParams, DynamicDestinationsScreen(), addExtraDestination() (+98 more)

### Community 112 - "flight-chrome-watchdog.sh"
Cohesion: 0.27
Nodes (17): cdp_http_ok(), cdp_ws_ok(), check_once(), consume_heal_request(), gateway_ok(), heal_requested(), in_heal_cooldown(), kill_flight_chrome() (+9 more)

### Community 113 - "AirportAutocomplete.tsx"
Cohesion: 0.20
Nodes (16): codeLine(), PLACE_SEARCH_LIMIT, AirportAutocomplete(), AirportAutocompleteProps, CountrySelectMode, styles, handleSearchDeals(), AirportCityResult (+8 more)

### Community 115 - "Fixes (problems they solve)"
Cohesion: 0.33
Nodes (5): 1. Primary market can return Success with zero itineraries while other markets are full, 2. Native round-trip (`return_date` set) often empty even when one-ways work, 3. Empty retries should not thrash the same payload, Fixes (problems they solve), Untangle: GF2 empty for TLV→VIE (and similar)

### Community 116 - "placeSearch.ts"
Cohesion: 0.25
Nodes (16): byCode, COUNTRY_DIRECTORY, CountryEntry, getCountryDisplayName(), getCountryEntry(), countryMatchesQuery(), countryRank(), countryToPlaceResult() (+8 more)

### Community 117 - "affiliate.ts"
Cohesion: 0.17
Nodes (13): AffiliateProvider, AffiliateProviderResponse, ClicksByProvider, ClicksSummaryResponse, getAffiliateProvider(), getClicksSummary(), getOutboundLink(), OutboundLinkResponse (+5 more)

### Community 118 - "Graphify knowledge graph"
Cohesion: 0.33
Nodes (5): Graphify knowledge graph, Refresh after code changes, Verify, What is covered, What is excluded (and why)

### Community 119 - "CalendarModal.tsx"
Cohesion: 0.27
Nodes (7): buildMonthDays(), CalendarModal(), goOffset(), getMonthStart(), Props, styles, WEEKDAYS

### Community 120 - "wait_for_search_idle"
Cohesion: 0.40
Nodes (3): is_search_busy(), search_busy_flag_path(), wait_for_search_idle()

### Community 122 - "migrate_state"
Cohesion: 0.18
Nodes (8): empty_state(), load_state(), migrate_state(), migrate_walls(), rate_limit_config(), record_attempt(), record_wall_attempt(), save_state()

### Community 124 - ".doSearchOneMarket"
Cohesion: 0.33
Nodes (5): gf2CountryCodeForRequest(), gf2LanguageCodeForRequest(), TestGf2CountryCodeForRequest(), TestGf2LanguageCodeForRequest_hebrewUsesEnUS(), gf2RapidAPIDiag()

### Community 125 - "main"
Cohesion: 0.15
Nodes (10): exploreSessionKey(), getExploreSession(), newExploreSessionID(), startExploreSessionCleanup(), corsMiddleware(), fetchExchangeRates(), handleExplore(), main() (+2 more)

### Community 126 - "Fly-Fix production debug (cursor-debug)"
Cohesion: 0.22
Nodes (8): Access, API visibility, CDP + proxy stack (VPS), Common failures, Fly-Fix production debug (cursor-debug), Mental model, Scripts, Workflow

### Community 127 - "flight-scraper"
Cohesion: 0.25
Nodes (8): container_name, env_file, expose, networks, restart, shm_size, volumes, flight-scraper

### Community 128 - "flyfix-api"
Cohesion: 0.25
Nodes (8): container_name, depends_on, env_file, expose, networks, restart, volumes, flyfix-api

### Community 130 - "Fixes (problems they solve)"
Cohesion: 0.33
Nodes (5): 1. Structured provider site stats instead of a process-global note string, 2. Partial source failure is a warning, not a healthy success, 3. Keep the explanation close to the source model, Fixes (problems they solve), Untangle: provider dropout and hidden multisite degradation

### Community 131 - "services"
Cohesion: 0.40
Nodes (4): networks, proxy, external, services

### Community 132 - "environment"
Cohesion: 0.40
Nodes (5): FLIGHT_PROVIDERS, FLIGHT_SCRAPER_MAX_CONCURRENT, FLIGHT_SCRAPER_URL, UNIFIED_SEARCH_FAST_DELAY_MS, environment

### Community 134 - "handleBookingResolve"
Cohesion: 0.14
Nodes (17): acquireBookingResolveSlot(), beginInflightResolve(), bookingResolveCacheKey(), cacheTTLForStatus(), finishInflightResolve(), getCachedBookingResolve(), handleBookingResolve(), logBookingResolve() (+9 more)

### Community 135 - "px-x11-hold-replay.py"
Cohesion: 0.18
Nodes (9): captcha_document_focus(), captcha_uuid_from_url(), dry_run_report(), find_captcha_tabs(), geometry_ok(), list_cdp_pages(), point_in_box(), poll_cleared() (+1 more)

### Community 136 - "px-x11-hold-replay-watch.sh"
Cohesion: 0.70
Nodes (4): captcha_json(), log(), px-x11-hold-replay-watch.sh script, usage()

### Community 137 - "ensure-flight-stack.sh"
Cohesion: 0.83
Nodes (3): load_env(), log(), ensure-flight-stack.sh script

### Community 143 - "screenError"
Cohesion: 0.28
Nodes (14): authHeaders(), createUser(), deleteUser(), fetchUsers(), LoginResponse, logoutSession(), ManagedUser, updateUser() (+6 more)

### Community 144 - "gf2ExploreSearchOneDestination"
Cohesion: 0.26
Nodes (9): attachReturnLegKeepPrice(), ensureRoundTripLegs(), gf2ExploreSearchOneDestination(), gf2OneRoundTrip(), isGF2RateLimitErr(), pickCheapestGF2Option(), TestAttachReturnLegKeepPrice(), TestEnsureRoundTripLegs_noOpWhenTwoLegs() (+1 more)

### Community 145 - "data/airports.ts"
Cohesion: 0.29
Nodes (9): AIRPORT_ONLY_DICTIONARY, FULL_PLACE_DICTIONARY, getAirportDisplayName(), getAirportNameByCode(), getCityDisplayName(), lower(), matchesQuery(), rankResult() (+1 more)

### Community 146 - "destinationLabelForCode"
Cohesion: 0.27
Nodes (8): CURRENCIES, LanguageCode, LANGUAGES, TRANSLATIONS, destinationLabelForCode(), buildResultsSearchSummary(), formatTripDate(), ResultsSearchSummary

### Community 147 - "apiGet"
Cohesion: 0.28
Nodes (7): searchAirports(), apiGet(), getFlightDetails(), GetFlightDetailsParams, openDetails(), AirportCitySearchResponse, FlightDetailsResponse

### Community 148 - "DatePickerCalendar.tsx"
Cohesion: 0.33
Nodes (7): getDealsRange(), DatePickerCalendar(), DatePickerCalendarProps, getNext14Dates(), getRangeStartEnd(), styles, WEEKDAYS

### Community 149 - "server_carrier_test.go"
Cohesion: 0.43
Nodes (6): CarrierCodes, makeOfferWithCarriers(), TestExtractCarrierCodes(), TestPrimaryDisplayCarrier(), ExtractCarrierCodes(), PrimaryDisplayCarrier()

### Community 150 - "PX Hold input planes (ops note)"
Cohesion: 0.40
Nodes (4): Opt-in X11 Δt replay (default off), PX Hold input planes (ops note), Soft replication candidate (explicit ops only), Two planes

## Knowledge Gaps
- **4 isolated node(s):** `DISPLAY`, `expo/tsconfig.base`, `SCRAPER_PROXY_FORCE_RECREATE`, `flightcaptainweb`
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 975 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **34 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `Search request path (browser → API → providers → scraper)` connect `SearchRequest` to `handleCreateSession`, `search.ts`, `FlightDetailsModal.tsx`, `kiwi.js`, `auth.go`, `.searchSerpAPIGoogleFlights`?**
  _High betweenness centrality (0.340) - this node is a cross-community bridge._
- **What connects `DISPLAY`, `expo/tsconfig.base`, `SCRAPER_PROXY_FORCE_RECREATE` to the rest of the system?**
  _4 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `context.Context` be split into smaller, more focused modules?**
  _Cohesion score 0.11450980392156863 - nodes in this community are weakly interconnected._
- **Why does `FlightResultCard()` connect `FlightDetailsModal.tsx` to `useTheme`, `DynamicDestinationsFormContent.tsx`, `types/index.ts`, `ResultsScreen`, `SortBar.tsx`, `SearchRequest`, `useResponsive.ts`?**
  _High betweenness centrality (0.156) - this node is a cross-community bridge._
- **Should `skyGovernor.js` be split into smaller, more focused modules?**
  _Cohesion score 0.058544303797468354 - nodes in this community are weakly interconnected._
- **Why does `Fly-Fix architecture map (graphify cross-links)` connect `.searchSerpAPIGoogleFlights` to `skyGovernor.js`, `hold_pause_preflight`, `skyHomeKeepalive.js`, `ResultsScreen`, `SearchRequest`?**
  _High betweenness centrality (0.112) - this node is a cross-community bridge._
- **Should `Issue` be split into smaller, more focused modules?**
  _Cohesion score 0.10365853658536585 - nodes in this community are weakly interconnected._