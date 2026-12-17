package search

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	gf2Timeout  = 15 * time.Second
	gf2CacheTTL = 10 * time.Minute
	// Default max calls to Search() per rolling minute (in-process). Explore uses up to 10 per request;
	// the old default of 5 caused the follow-up "real" search after Anywhere to always hit rate limit.
	gf2RateLimitPerMinDefault = 30
	// Booking endpoints (getBookingDetails / getBookingURL) use a separate bucket so
	// search-time enrich + Book-click resolve are not starved after a heavy search.
	gf2BookingRateLimitPerMinDefault = 60
	// Session create waits on Search(); brief backoff avoids failing the whole request when
	// Explore/deals just consumed the in-process token bucket.
	gf2SearchRateLimitRetries  = 5
	gf2SearchRateLimitBackoff  = 3 * time.Second
	gf2BookingRateLimitRetries = 5
	gf2BookingRateLimitBackoff = 2 * time.Second
	// Per-leg one-way searches (open-jaw / dynamic destinations) retry empty/transient GF2 responses.
	gf2LegSearchRetries = 4
	gf2LegSearchBackoff = 2 * time.Second
)

// GoogleFlights2Provider calls RapidAPI google-flights2 (DataCrawler).
type GoogleFlights2Provider struct {
	apiKey         string
	host           string
	path           string // endpoint path e.g. /search or /
	client         *http.Client
	cache          *gf2Cache
	limiter        *gf2RateLimiter
	bookingLimiter *gf2RateLimiter
}

type gf2Cache struct {
	mu    sync.RWMutex
	items map[string]gf2CacheEntry
	ttl   time.Duration
}

type gf2CacheEntry struct {
	results []ProviderResult
	expires time.Time
}

type gf2RateLimiter struct {
	mu         sync.Mutex
	tokens     int
	maxPerMin  int
	lastRefill time.Time
}

func newGF2RateLimiter(maxPerMin int) *gf2RateLimiter {
	if maxPerMin < 1 {
		maxPerMin = 1
	}
	return &gf2RateLimiter{tokens: maxPerMin, maxPerMin: maxPerMin, lastRefill: time.Now()}
}

func (r *gf2RateLimiter) allow() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := time.Now()
	elapsed := now.Sub(r.lastRefill).Minutes()
	if elapsed >= 1 {
		r.tokens = r.maxPerMin
		r.lastRefill = now
	}
	if r.tokens <= 0 {
		return false
	}
	r.tokens--
	return true
}

func newGF2Cache(ttl time.Duration) *gf2Cache {
	if ttl <= 0 {
		ttl = gf2CacheTTL
	}
	c := &gf2Cache{items: make(map[string]gf2CacheEntry), ttl: ttl}
	go func() {
		ticker := time.NewTicker(1 * time.Minute)
		defer ticker.Stop()
		for range ticker.C {
			c.evict()
		}
	}()
	return c
}

func (c *gf2Cache) get(key string) ([]ProviderResult, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	e, ok := c.items[key]
	if !ok || time.Now().After(e.expires) {
		return nil, false
	}
	return e.results, true
}

func (c *gf2Cache) set(key string, results []ProviderResult) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.items[key] = gf2CacheEntry{results: results, expires: time.Now().Add(c.ttl)}
}

func (c *gf2Cache) evict() {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	for k, e := range c.items {
		if now.After(e.expires) {
			delete(c.items, k)
		}
	}
}

// NewGoogleFlights2Provider creates a provider when GOOGLEFLIGHTS2_ENABLED=true and keys are set.
func NewGoogleFlights2Provider() *GoogleFlights2Provider {
	if strings.ToLower(strings.TrimSpace(os.Getenv("GOOGLEFLIGHTS2_ENABLED"))) != "true" {
		return nil
	}
	apiKey := strings.TrimSpace(os.Getenv("GOOGLEFLIGHTS2_RAPIDAPI_KEY"))
	host := strings.TrimSpace(os.Getenv("GOOGLEFLIGHTS2_RAPIDAPI_HOST"))
	if apiKey == "" {
		return nil
	}
	if host == "" {
		host = "google-flights2.p.rapidapi.com"
	}
	path := strings.TrimSpace(os.Getenv("GOOGLEFLIGHTS2_ENDPOINT_PATH"))
	if path == "" {
		path = "/api/v1/searchFlights"
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	maxPerMin := gf2RateLimitPerMinDefault
	if v := GF2EffectiveRateLimitPerMin(); v >= 1 {
		maxPerMin = v
	} else if s := strings.TrimSpace(os.Getenv("GOOGLEFLIGHTS2_RATE_LIMIT_PER_MIN")); s != "" {
		if v, err := strconv.Atoi(s); err == nil && v >= 1 && v <= 500 {
			maxPerMin = v
		}
	}
	bookingMax := gf2BookingRateLimitPerMinDefault
	if s := strings.TrimSpace(os.Getenv("GOOGLEFLIGHTS2_BOOKING_RATE_LIMIT_PER_MIN")); s != "" {
		if v, err := strconv.Atoi(s); err == nil && v >= 1 && v <= 500 {
			bookingMax = v
		}
	}
	log.Printf("[GF2] in-process rate limit: %d Search() calls per rolling minute (set GOOGLEFLIGHTS2_RATE_LIMIT_PER_MIN to override)", maxPerMin)
	log.Printf("[GF2] booking rate limit: %d getBookingDetails/URL calls per rolling minute", bookingMax)
	return &GoogleFlights2Provider{
		apiKey:         apiKey,
		host:           host,
		path:           path,
		client:         &http.Client{Timeout: gf2Timeout},
		cache:          newGF2Cache(GF2EffectiveCacheTTL()),
		limiter:        newGF2RateLimiter(maxPerMin),
		bookingLimiter: newGF2RateLimiter(bookingMax),
	}
}

func (p *GoogleFlights2Provider) Name() string {
	return "googleflights2"
}

func (p *GoogleFlights2Provider) waitForSearchRateLimit(ctx context.Context) bool {
	if p == nil || p.limiter == nil {
		return true
	}
	for attempt := 0; attempt < gf2SearchRateLimitRetries; attempt++ {
		if p.limiter.allow() {
			return true
		}
		if attempt == gf2SearchRateLimitRetries-1 {
			return false
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(gf2SearchRateLimitBackoff):
		}
	}
	return false
}

func (p *GoogleFlights2Provider) allowBooking() bool {
	if p == nil || p.bookingLimiter == nil {
		return p != nil && p.limiter != nil && p.limiter.allow()
	}
	return p.bookingLimiter.allow()
}

// waitForBookingRateLimit waits for a booking API token (getBookingDetails / getBookingURL).
func (p *GoogleFlights2Provider) waitForBookingRateLimit(ctx context.Context) bool {
	if p == nil {
		return false
	}
	for attempt := 0; attempt < gf2BookingRateLimitRetries; attempt++ {
		if p.allowBooking() {
			return true
		}
		if attempt == gf2BookingRateLimitRetries-1 {
			return false
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(gf2BookingRateLimitBackoff):
		}
	}
	return false
}

// IsGF2RateLimitError reports GF2 in-process or upstream rate-limit failures.
func IsGF2RateLimitError(err error) bool {
	if err == nil {
		return false
	}
	return strings.Contains(strings.ToLower(err.Error()), "rate limit")
}

func (p *GoogleFlights2Provider) Search(ctx context.Context, req SearchRequest) ([]ProviderResult, error) {
	start := time.Now()
	enabled := true
	cacheHit := false
	var errLog string
	var resultCount int
	var cheapest float64
	defer func() {
		latency := time.Since(start).Milliseconds()
		if errLog != "" {
			log.Printf("[GF2] enabled=%t cacheHit=%t latencyMs=%d results=%d cheapest=%.2f err=%s",
				enabled, cacheHit, latency, resultCount, cheapest, errLog)
		} else {
			log.Printf("[GF2] enabled=%t cacheHit=%t latencyMs=%d results=%d cheapest=%.2f",
				enabled, cacheHit, latency, resultCount, cheapest)
		}
	}()

	// Serve cache before rate limit so repeat searches and burst traffic still get prior results.
	// Incomplete classic RT cache (outbound-only) must not be served — that surfaces as
	// "return not loaded" on result cards until TTL expires.
	cacheKey := p.buildCacheKey(req)
	if cached, ok := p.cache.get(cacheKey); ok {
		classicRT := req.ReturnDate != "" && !IsOpenJaw(req) && !HasExtraLegs(req)
		if classicRT {
			complete := filterCompleteClassicRoundTrip(cached)
			if len(complete) == 0 {
				log.Printf("[GF2_RT] ignoring incomplete cached RT results count=%d (missing return legs)", len(cached))
			} else {
				if len(complete) < len(cached) {
					log.Printf("[GF2_RT] stripped %d outbound-only rows from RT cache (kept %d)", len(cached)-len(complete), len(complete))
					p.cache.set(cacheKey, complete)
				}
				cacheHit = true
				resultCount = len(complete)
				cheapest = complete[0].Price.Amount
				return complete, nil
			}
		} else {
			cacheHit = true
			resultCount = len(cached)
			if len(cached) > 0 {
				cheapest = cached[0].Price.Amount
			}
			return cached, nil
		}
	}

	if !p.waitForSearchRateLimit(ctx) {
		errLog = "rate limited"
		return nil, fmt.Errorf("flight search rate limited; try again in a minute")
	}

	// Round-trip: native GF2 RT for classic routes; decomposed one-ways for open-jaw / extra legs.
	if req.ReturnDate != "" {
		var results []ProviderResult
		var err error
		if IsOpenJaw(req) || HasExtraLegs(req) {
			results, err = p.searchRoundTrip(ctx, req)
		} else {
			results, err = p.doSearchWithRetry(ctx, req)
			if err == nil && len(results) == 0 {
				// RapidAPI often returns Success with empty itineraries when return_date is set
				// (even when one-ways for the same dates are populated). Decompose to OW+OW.
				log.Printf("[GF2_RT] native RT empty; falling back to decomposed RT route=%s→%s", req.Origin, req.Destination)
				if alt, altErr := p.searchRoundTrip(ctx, req); altErr == nil && len(alt) > 0 {
					results = filterCompleteClassicRoundTrip(alt)
					if len(results) == 0 {
						// searchRoundTrip used to return native outbound-only shells; enrich
						// them rather than silently ending at gf2_empty_upstream.
						log.Printf("[GF2_RT] decomposed returned %d incomplete; enriching return legs", len(alt))
						p.enrichNativeRoundTripReturnLegs(ctx, req, alt)
						results = filterCompleteClassicRoundTrip(alt)
						if len(results) == 0 {
							log.Printf("[GF2_RT] still incomplete after enrich (kept 0 of %d)", len(alt))
						}
					}
				} else if altErr != nil {
					log.Printf("[GF2_RT] decomposed RT fallback failed: %v", altErr)
				}
			} else if err == nil && len(results) > 0 {
				if !GF2SkipRoundTripEnrich() {
					p.enrichNativeRoundTripReturnLegs(ctx, req, results)
				}
				// Native GF2 often returns outbound-only; if any result still lacks a return,
				// fall back to decomposed OW+OW so cards show real return schedules.
				if classicRoundTripMissingReturn(results) {
					log.Printf("[GF2_RT] native enrich incomplete (%d results); falling back to decomposed RT", len(results))
					if alt, altErr := p.searchRoundTrip(ctx, req); altErr == nil && len(alt) > 0 {
						if complete := filterCompleteClassicRoundTrip(alt); len(complete) > 0 {
							results = complete
						}
					} else if altErr != nil {
						log.Printf("[GF2_RT] decomposed RT fallback failed: %v", altErr)
					}
				}
				beforeFilter := len(results)
				results = filterCompleteClassicRoundTrip(results)
				if dropped := beforeFilter - len(results); dropped > 0 {
					log.Printf("[GF2_RT] dropped %d outbound-only results after enrich/fallback (kept %d)", dropped, len(results))
				}
			}
		}
		if err != nil {
			// A RapidAPI timeout must not end the search before SerpAPI. Empty-result
			// fallback below still runs when RapidAPI answered with no usable rows.
			fb, recovered := p.serpAPIAfterTransientRapidAPI(ctx, req, err)
			if !recovered {
				errLog = err.Error()
				return nil, err
			}
			results = fb
			err = nil
		}
		// RapidAPI Success+empty (or filtered incomplete RT) → SerpAPI google_flights page data.
		if len(results) == 0 {
			if fb, fbErr := p.trySerpAPIFallback(ctx, req); fbErr == nil && len(fb) > 0 {
				results = fb
			}
		}
		resultCount = len(results)
		if len(results) > 0 {
			cheapest = results[0].Price.Amount
			// Only cache complete classic RT itineraries (both legs) so we never re-serve
			// "return not loaded" shells from memory.
			if IsOpenJaw(req) || HasExtraLegs(req) || !classicRoundTripMissingReturn(results) {
				p.cache.set(cacheKey, results)
			} else {
				log.Printf("[GF2_RT] skipping cache for incomplete RT results count=%d", len(results))
			}
		}
		return results, nil
	}

	results, err := p.doSearch(ctx, req)
	if err != nil {
		fb, recovered := p.serpAPIAfterTransientRapidAPI(ctx, req, err)
		if !recovered {
			errLog = err.Error()
			return nil, err
		}
		results = fb
	} else if len(results) == 0 {
		if fb, fbErr := p.trySerpAPIFallback(ctx, req); fbErr == nil && len(fb) > 0 {
			results = fb
		}
	}
	resultCount = len(results)
	if len(results) > 0 {
		cheapest = results[0].Price.Amount
		p.cache.set(cacheKey, results)
	}
	return results, nil
}

// searchRoundTrip performs one-way GF2 searches (outbound + optional extra hops + return)
// and combines their legs so every result has the full itinerary.
// Open-jaw: when ReturnOrigin/ReturnDestination are set, return leg uses those airports instead of
// classic Destination→Origin (e.g. TLV→CDG outbound, LHR→TLV return).
func (p *GoogleFlights2Provider) searchRoundTrip(ctx context.Context, req SearchRequest) ([]ProviderResult, error) {
	oneWay := func(origin, dest, date string) SearchRequest {
		r := req
		r.Origin = origin
		r.Destination = dest
		r.DepartureDate = date
		r.ReturnDate = ""
		r.ReturnOrigin = ""
		r.ReturnDestination = ""
		r.ExtraLegs = nil
		return r
	}

	type namedBatch struct {
		label string
		req   SearchRequest
	}

	extras := CompleteExtraLegs(req.ExtraLegs)
	steps := []namedBatch{{
		label: fmt.Sprintf("outbound %s→%s", req.Origin, req.Destination),
		req:   oneWay(req.Origin, req.Destination, req.DepartureDate),
	}}
	for i, e := range extras {
		steps = append(steps, namedBatch{
			label: fmt.Sprintf("extra%d %s→%s", i+1, e.Origin, e.Destination),
			req:   oneWay(e.Origin, e.Destination, e.Date),
		})
	}
	retOrig, retDest := ResolveReturnAirports(req)
	steps = append(steps, namedBatch{
		label: fmt.Sprintf("return %s→%s", retOrig, retDest),
		req:   oneWay(retOrig, retDest, req.ReturnDate),
	})

	batches := make([][]ProviderResult, 0, len(steps))
	for i, step := range steps {
		res, err := p.searchLegCachedWithRetry(ctx, step.req)
		if err != nil || len(res) == 0 {
			if i == 0 {
				if IsOpenJaw(req) || len(extras) > 0 {
					if err != nil {
						return nil, fmt.Errorf("outbound search failed: %w", err)
					}
					return nil, fmt.Errorf("no flights found for outbound %s→%s", req.Origin, req.Destination)
				}
				// Classic RT: RapidAPI often returns outbound-only shells when return_date is
				// set. Re-query native RT and, if we get outbound legs, keep them as the
				// outbound batch and continue to the return one-way — do NOT return those
				// shells directly (Search would filterComplete them to empty).
				native, nerr := p.doSearchWithRetry(ctx, req)
				if nerr == nil {
					if ow := gf2OutboundOnlyResults(native); len(ow) > 0 {
						log.Printf("[GF2_RT] outbound one-way empty; using %d native outbound shells then searching return", len(ow))
						batches = append(batches, ow)
						continue
					}
				}
				if err != nil {
					return nil, fmt.Errorf("outbound search failed: %w", err)
				}
				return nil, fmt.Errorf("no flights found for outbound %s→%s", req.Origin, req.Destination)
			}
			if i == len(steps)-1 && len(extras) == 0 {
				if IsOpenJaw(req) {
					return nil, fmt.Errorf("return search failed for open-jaw trip (%s)", step.label)
				}
				// Do not return outbound-only as a "round trip" — the UI shows
				// "return not loaded". Fail so callers can keep native results or surface an error.
				if err != nil {
					return nil, fmt.Errorf("return search failed (%s): %w", step.label, err)
				}
				return nil, fmt.Errorf("no flights found for %s", step.label)
			}
			return nil, fmt.Errorf("no flights found for %s", step.label)
		}
		log.Printf("[GF2_RT] %s: %d results", step.label, len(res))
		batches = append(batches, res)
	}

	idPrefix := "gf2rt"
	if IsOpenJaw(req) || len(extras) > 0 {
		idPrefix = "gf2oj"
	}
	return CombineOneWayBatches(batches, idPrefix), nil
}

func isTransientGF2SearchErr(err error) bool {
	if err == nil {
		return false
	}
	if IsGF2RateLimitError(err) {
		return true
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "timeout") ||
		strings.Contains(msg, "timed out") ||
		strings.Contains(msg, "gateway") ||
		strings.Contains(msg, "status 5") ||
		strings.Contains(msg, "temporarily unavailable")
}

func legSearchRetryable(err error, res []ProviderResult, attempt, maxAttempts int) bool {
	if err == nil && len(res) > 0 {
		return false
	}
	if attempt >= maxAttempts-1 {
		return false
	}
	if err != nil {
		return isTransientGF2SearchErr(err)
	}
	// RapidAPI google-flights2 often returns Success with empty itineraries under load /
	// flaky upstream. Retry empty responses through the remaining attempts before giving up
	// (SerpAPI google_flights fallback runs after retries if still empty).
	return len(res) == 0
}

func (p *GoogleFlights2Provider) searchLegCachedWithRetry(ctx context.Context, req SearchRequest) ([]ProviderResult, error) {
	var lastErr error
	var lastRes []ProviderResult
	for attempt := 0; attempt < gf2LegSearchRetries; attempt++ {
		res, err := p.searchLegCached(ctx, req)
		if err == nil && len(res) > 0 {
			return res, nil
		}
		lastErr = err
		lastRes = res
		if !legSearchRetryable(err, res, attempt, gf2LegSearchRetries) {
			break
		}
		log.Printf("[GF2] leg search retry attempt=%d route=%s→%s err=%v results=%d",
			attempt+1, req.Origin, req.Destination, err, len(res))
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(gf2LegSearchBackoff):
		}
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return lastRes, nil
}

func (p *GoogleFlights2Provider) doSearchWithRetry(ctx context.Context, req SearchRequest) ([]ProviderResult, error) {
	var lastErr error
	var lastRes []ProviderResult
	for attempt := 0; attempt < gf2LegSearchRetries; attempt++ {
		res, err := p.doSearch(ctx, req)
		if err == nil && len(res) > 0 {
			// Do not cache here. For classic RT, Search() enriches return legs then caches.
			// Caching outbound-only results here races concurrent requests into
			// "return not loaded" until TTL expires.
			return res, nil
		}
		lastErr = err
		lastRes = res
		if !legSearchRetryable(err, res, attempt, gf2LegSearchRetries) {
			break
		}
		log.Printf("[GF2] round-trip search retry attempt=%d route=%s→%s err=%v results=%d",
			attempt+1, req.Origin, req.Destination, err, len(res))
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(gf2LegSearchBackoff):
		}
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return lastRes, nil
}

// searchLegCached runs a one-way GF2 search with the same in-memory cache as Search().
func (p *GoogleFlights2Provider) searchLegCached(ctx context.Context, req SearchRequest) ([]ProviderResult, error) {
	cacheKey := p.buildCacheKey(req)
	if cached, ok := p.cache.get(cacheKey); ok && len(cached) > 0 {
		return cached, nil
	}
	res, err := p.doSearch(ctx, req)
	if err != nil {
		fb, recovered := p.serpAPIAfterTransientRapidAPI(ctx, req, err)
		if !recovered {
			return nil, err
		}
		res = fb
	} else if len(res) == 0 {
		if fb, fbErr := p.trySerpAPIFallback(ctx, req); fbErr == nil && len(fb) > 0 {
			res = fb
		}
	}
	if len(res) > 0 {
		p.enrichResultsPartnerLinks(ctx, res, req.Currency)
		p.cache.set(cacheKey, res)
	}
	return res, nil
}

const enrichPartnerLinksMaxResults = 1

// enrichResultsPartnerLinks resolves GF2 getBookingDetails for the cheapest hits so
// open-jaw CombineOneWayBatches can store real partner checkout URLs in LegDeepLinks.
func (p *GoogleFlights2Provider) enrichResultsPartnerLinks(ctx context.Context, results []ProviderResult, currency string) {
	if p == nil || len(results) == 0 {
		return
	}
	if currency == "" {
		currency = "USD"
	}
	n := enrichPartnerLinksMaxResults
	if n > len(results) {
		n = len(results)
	}
	for i := 0; i < n; i++ {
		r := &results[i]
		if u := strings.TrimSpace(r.DeepLink); u != "" && isLikelyPartnerCheckoutURL(u) {
			continue
		}
		tok := strings.TrimSpace(r.BookingToken)
		if tok == "" {
			continue
		}
		if !p.waitForBookingRateLimit(ctx) {
			return
		}
		partners, err := p.ResolveAllPartnerBookingsFromToken(ctx, tok, currency)
		if err != nil || len(partners) == 0 {
			continue
		}
		cheapest := SelectCheapestResolvedPartner(partners)
		if cheapest == nil || strings.TrimSpace(cheapest.URL) == "" {
			continue
		}
		r.DeepLink = cheapest.URL
		if strings.TrimSpace(r.VendorName) == "" && strings.TrimSpace(cheapest.Provider) != "" {
			r.VendorName = cheapest.Provider
		}
	}
}

func (p *GoogleFlights2Provider) buildCacheKey(req SearchRequest) string {
	bags := 0
	if req.IncludeCheckedBag {
		bags = 1
	}
	cabin := req.CabinPreference
	if cabin == "" {
		cabin = req.CabinClass
	}
	if cabin == "" {
		cabin = "ECONOMY"
	}
	retOrig, retDest := ResolveReturnAirports(req)
	return fmt.Sprintf("%s|%s|%s|%s|%s|%s|%s|%d|%s|%d",
		req.Origin, req.Destination, req.DepartureDate, req.ReturnDate,
		retOrig, retDest, ExtraLegsFingerprint(req.ExtraLegs),
		req.Adults, cabin, bags)
}

func (p *GoogleFlights2Provider) doSearch(ctx context.Context, req SearchRequest) ([]ProviderResult, error) {
	origins := GF2SearchAirports(req.Origin)
	dests := GF2SearchAirports(req.Destination)
	if len(origins) == 0 || len(dests) == 0 {
		return nil, fmt.Errorf("invalid origin or destination")
	}
	if len(origins) == 1 && len(dests) == 1 {
		return p.doSearchOne(ctx, req, origins[0], dests[0])
	}

	type route struct{ origin, dest string }
	routes := make([]route, 0, len(origins)*len(dests))
	for _, o := range origins {
		for _, d := range dests {
			routes = append(routes, route{origin: o, dest: d})
		}
	}

	var (
		mu       sync.Mutex
		all      []ProviderResult
		firstErr error
	)
	var wg sync.WaitGroup
	conc := GF2MetroConcurrency()
	if conc < 1 {
		conc = 3
	}
	sem := make(chan struct{}, conc)
	for _, rt := range routes {
		wg.Add(1)
		go func(o, d string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			res, err := p.doSearchOne(ctx, req, o, d)
			if err != nil {
				mu.Lock()
				if firstErr == nil {
					firstErr = err
				}
				mu.Unlock()
				return
			}
			if len(res) == 0 {
				return
			}
			mu.Lock()
			all = append(all, res...)
			mu.Unlock()
		}(rt.origin, rt.dest)
	}
	wg.Wait()
	if len(all) == 0 && firstErr != nil {
		return nil, firstErr
	}
	all = DedupeProviderResults(all)
	sort.Slice(all, func(i, j int) bool {
		return all[i].Price.Amount < all[j].Price.Amount
	})
	return all, nil
}

func (p *GoogleFlights2Provider) doSearchOne(ctx context.Context, req SearchRequest, originIATA, destIATA string) ([]ProviderResult, error) {
	primary := gf2CountryCodeForRequest(req)
	res, err := p.doSearchOneMarket(ctx, req, originIATA, destIATA, primary)
	if err != nil || len(res) > 0 {
		return res, err
	}
	for _, cc := range gf2CountryCodeFallbacks(primary, originIATA, destIATA) {
		log.Printf("[GF2] empty market=%s; retrying country_code=%s route=%s→%s", primary, cc, originIATA, destIATA)
		alt, altErr := p.doSearchOneMarket(ctx, req, originIATA, destIATA, cc)
		if altErr != nil {
			if isTransientGF2SearchErr(altErr) {
				err = altErr
				continue
			}
			// Non-transient market errors still allow trying the next fallback.
			err = altErr
			continue
		}
		if len(alt) > 0 {
			return alt, nil
		}
		res = alt
		err = nil
	}
	return res, err
}

func (p *GoogleFlights2Provider) doSearchOneMarket(ctx context.Context, req SearchRequest, originIATA, destIATA, countryCode string) ([]ProviderResult, error) {
	ctx, cancel := context.WithTimeout(ctx, gf2Timeout)
	defer cancel()

	cabin := req.CabinPreference
	if cabin == "" {
		cabin = req.CabinClass
	}
	if cabin == "" {
		cabin = "ECONOMY"
	}
	cabin = strings.ToUpper(cabin)
	travelClass := "ECONOMY"
	switch cabin {
	case "PREMIUM_ECONOMY":
		travelClass = "PREMIUM_ECONOMY"
	case "BUSINESS":
		travelClass = "BUSINESS"
	case "FIRST":
		travelClass = "FIRST"
	default:
		travelClass = "ECONOMY"
	}
	currency := req.Currency
	if currency == "" {
		currency = "USD"
	}
	adults := req.Adults
	if adults < 1 {
		adults = 1
	}
	cc := strings.ToUpper(strings.TrimSpace(countryCode))
	if cc == "" {
		cc = gf2CountryCodeForRequest(req)
	}

	params := url.Values{}
	params.Set("departure_id", originIATA)
	params.Set("arrival_id", destIATA)
	params.Set("outbound_date", req.DepartureDate)
	if req.ReturnDate != "" {
		params.Set("return_date", req.ReturnDate)
	}
	params.Set("travel_class", travelClass)
	params.Set("adults", fmt.Sprintf("%d", adults))
	if req.Children > 0 {
		params.Set("children", fmt.Sprintf("%d", max(0, req.Children)))
	}
	if req.Infants > 0 {
		params.Set("infant_on_lap", fmt.Sprintf("%d", max(0, req.Infants)))
	}
	params.Set("show_hidden", "1")
	params.Set("currency", currency)
	params.Set("language_code", gf2LanguageCodeForRequest(req))
	params.Set("country_code", cc)

	base := "https://" + p.host
	if p.path != "" && p.path != "/" {
		base += strings.TrimSuffix(p.path, "/")
	} else {
		base += "/"
	}
	u := base + "?" + params.Encode()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("x-rapidapi-host", p.host)
	httpReq.Header.Set("x-rapidapi-key", p.apiKey)

	resp, err := p.client.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if diag := gf2RapidAPIDiag(resp.Header); diag != "" {
		log.Printf("[GF2_RAPIDAPI] route=%s→%s market=%s %s", originIATA, destIATA, cc, diag)
	}

	if upErr := gf2ErrorFromHTTPBody(resp.StatusCode, body); upErr != nil {
		log.Printf("[GF2_ERROR] status=%d route=%s→%s market=%s err=%v body=%s", resp.StatusCode, originIATA, destIATA, cc, upErr, truncateGF2(string(body), 300))
		return nil, upErr
	}

	if resp.StatusCode != http.StatusOK {
		log.Printf("[GF2_ERROR] status=%d route=%s→%s market=%s body=%s", resp.StatusCode, originIATA, destIATA, cc, truncateGF2(string(body), 300))
		return nil, fmt.Errorf("GF2 status %d", resp.StatusCode)
	}

	parsed, err := parseGF2Response(body, originIATA, destIATA, currency, req.DepartureDate, req.ReturnDate, cabin)
	if err != nil {
		return nil, err
	}
	if len(parsed) == 0 {
		if peek := gf2ErrorFromHTTPBody(http.StatusOK, body); peek != nil {
			return nil, peek
		}
	}
	return parsed, err
}

func parseGF2Response(body []byte, origin, dest, currency, departureDate, returnDate, cabin string) ([]ProviderResult, error) {
	var raw map[string]interface{}
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, fmt.Errorf("parse GF2 response: %w", err)
	}

	// Debug: log structure when no known format found
	debugKeys := func() {
		keys := make([]string, 0, len(raw))
		for k := range raw {
			keys = append(keys, k)
		}
		log.Printf("[GF2_DEBUG] response keys=%v", keys)
		if data, ok := raw["data"].(map[string]interface{}); ok {
			dataKeys := make([]string, 0, len(data))
			for k := range data {
				dataKeys = append(dataKeys, k)
			}
			log.Printf("[GF2_DEBUG] data keys=%v", dataKeys)
			if itins, ok := data["itineraries"].([]interface{}); ok {
				log.Printf("[GF2_DEBUG] itineraries count=%d", len(itins))
				if len(itins) > 0 {
					if m, ok := itins[0].(map[string]interface{}); ok {
						sampleKeys := make([]string, 0, len(m))
						for k := range m {
							sampleKeys = append(sampleKeys, k)
						}
						log.Printf("[GF2_DEBUG] first itinerary keys=%v", sampleKeys)
					}
				}
			} else {
				log.Printf("[GF2_DEBUG] itineraries type=%T (not []interface{})", data["itineraries"])
			}
			if ph, ok := data["priceHistory"].(map[string]interface{}); ok {
				phKeys := make([]string, 0, len(ph))
				for k := range ph {
					phKeys = append(phKeys, k)
				}
				log.Printf("[GF2_DEBUG] priceHistory keys=%v", phKeys)
				if summary, ok := ph["summary"].(map[string]interface{}); ok {
					sumKeys := make([]string, 0, len(summary))
					for k := range summary {
						sumKeys = append(sumKeys, k)
					}
					log.Printf("[GF2_DEBUG] priceHistory.summary keys=%v", sumKeys)
					for k, v := range summary {
						log.Printf("[GF2_DEBUG] summary.%s=%v (type=%T)", k, v, v)
					}
				}
				if hist, ok := ph["history"]; ok {
					switch h := hist.(type) {
					case map[string]interface{}:
						log.Printf("[GF2_DEBUG] priceHistory.history type=map len=%d", len(h))
						for k, v := range h {
							log.Printf("[GF2_DEBUG] priceHistory.history sample key=%q valType=%T", k, v)
							break
						}
					case []interface{}:
						log.Printf("[GF2_DEBUG] priceHistory.history type=array len=%d", len(h))
						if len(h) > 0 {
							if m, ok := h[0].(map[string]interface{}); ok {
								hk := make([]string, 0, len(m))
								for k := range m {
									hk = append(hk, k)
								}
								log.Printf("[GF2_DEBUG] priceHistory.history[0] keys=%v", hk)
							}
						}
					default:
						log.Printf("[GF2_DEBUG] priceHistory.history type=%T", hist)
					}
				}
			}
		}
	}

	var results []ProviderResult

	// Debug: log top-level keys to diagnose round-trip return_flights availability
	{
		topKeys := make([]string, 0, len(raw))
		for k := range raw {
			topKeys = append(topKeys, k)
		}
		log.Printf("[GF2_RT_DEBUG] top-level keys=%v hasReturnFlights=%t", topKeys, raw["return_flights"] != nil)
		if best, ok := raw["best_flights"].([]interface{}); ok && len(best) > 0 {
			if f0, ok := best[0].(map[string]interface{}); ok {
				itemKeys := make([]string, 0, len(f0))
				for k := range f0 {
					itemKeys = append(itemKeys, k)
				}
				log.Printf("[GF2_RT_DEBUG] best_flights[0] keys=%v", itemKeys)
			}
		}
	}

	// Try common response shapes: best_flights, other_flights, flights, data.flights
	extractFlights := func(arr []interface{}) {
		for i, fAny := range arr {
			f, ok := fAny.(map[string]interface{})
			if !ok {
				continue
			}
			pr := extractGF2Flight(f, origin, dest, currency, i, departureDate, cabin)
			if pr != nil && pr.Price.Amount > 0 {
				results = append(results, *pr)
			}
		}
	}

	if best, ok := raw["best_flights"].([]interface{}); ok {
		extractFlights(best)
	}
	if other, ok := raw["other_flights"].([]interface{}); ok {
		extractFlights(other)
	}
	if flights, ok := raw["flights"].([]interface{}); ok {
		extractFlights(flights)
	}
	if data, ok := raw["data"].(map[string]interface{}); ok {
		if fl, ok := data["flights"].([]interface{}); ok {
			extractFlights(fl)
		}
		if fl, ok := data["results"].([]interface{}); ok {
			extractFlights(fl)
		}
		if fl, ok := data["best_flights"].([]interface{}); ok {
			extractFlights(fl)
		}
		if fl, ok := data["other_flights"].([]interface{}); ok {
			extractFlights(fl)
		}
		// GF2 API: data.itineraries (map or array) + data.priceHistory
		priceHistory := data["priceHistory"]
		if itinsArr, ok := data["itineraries"].([]interface{}); ok {
			extractGF2Itineraries(itinsArr, priceHistory, origin, dest, currency, departureDate, cabin, &results)
		}
		if itinsMap, ok := data["itineraries"].(map[string]interface{}); ok {
			extractGF2ItinerariesFromMap(itinsMap, priceHistory, origin, dest, currency, departureDate, cabin, &results)
		}
		// Nested: data.data.flights or data.search_results etc
		if inner, ok := data["data"].(map[string]interface{}); ok {
			if fl, ok := inner["flights"].([]interface{}); ok {
				extractFlights(fl)
			}
			if fl, ok := inner["best_flights"].([]interface{}); ok {
				extractFlights(fl)
			}
			if itins, ok := inner["itineraries"].([]interface{}); ok {
				extractFlights(itins)
			}
		}
	}

	// Sort by price
	for i := 0; i < len(results); i++ {
		for j := i + 1; j < len(results); j++ {
			if results[j].Price.Amount < results[i].Price.Amount {
				results[i], results[j] = results[j], results[i]
			}
		}
	}

	// SerpAPI round-trip: top-level return_flights array holds return options separate from best_flights.
	// Attach the best available return leg to any outbound-only result (1 leg).
	attachReturnLegsFromArray := func(retArr []interface{}, returnDate string) {
		var bestReturnLeg *Leg
		for _, rAny := range retArr {
			r, _ := rAny.(map[string]interface{})
			if r == nil {
				continue
			}
			if flightsArr, ok := r["flights"].([]interface{}); ok && len(flightsArr) > 0 {
				if leg := extractGF2LegFromFlightsArray(flightsArr, dest, origin, returnDate, cabin); leg != nil {
					bestReturnLeg = leg
					break
				}
			}
			if leg := gf2ReturnLegFromFlatItem(r, dest, origin, returnDate, cabin); leg != nil {
				bestReturnLeg = leg
				break
			}
		}
		if bestReturnLeg != nil {
			for i := range results {
				if len(results[i].Legs) == 1 {
					results[i].Legs = append(results[i].Legs, *bestReturnLeg)
				}
			}
		}
	}
	if retFlights, ok := raw["return_flights"].([]interface{}); ok && len(retFlights) > 0 {
		attachReturnLegsFromArray(retFlights, returnDate)
	}
	if data, ok := raw["data"].(map[string]interface{}); ok {
		if retFlights, ok := data["return_flights"].([]interface{}); ok && len(retFlights) > 0 {
			attachReturnLegsFromArray(retFlights, returnDate)
		}
	}

	if len(results) == 0 {
		debugKeys()
		// Try to find any array of flight-like objects under data
		if data, ok := raw["data"].(map[string]interface{}); ok {
			for key, val := range data {
				if arr, ok := val.([]interface{}); ok && len(arr) > 0 {
					if first, ok := arr[0].(map[string]interface{}); ok {
						if _, hasPrice := first["price"]; hasPrice {
							log.Printf("[GF2_DEBUG] found array under data.%s with price-like objects", key)
							extractFlights(arr)
						}
						if _, hasFlights := first["flights"]; hasFlights {
							log.Printf("[GF2_DEBUG] found array under data.%s with flights", key)
							extractFlights(arr)
						}
					}
				}
			}
		}
		// Re-sort if we found any
		for i := 0; i < len(results); i++ {
			for j := i + 1; j < len(results); j++ {
				if results[j].Price.Amount < results[i].Price.Amount {
					results[i], results[j] = results[j], results[i]
				}
			}
		}
	}

	return results, nil
}

// extractGF2ItinerariesFromMap parses GF2 data.itineraries when it's a map (id -> itinerary).
func extractGF2ItinerariesFromMap(itinsMap map[string]interface{}, priceHistory interface{}, origin, dest, currency, departureDate, cabin string, results *[]ProviderResult) {
	if cabin == "" {
		cabin = "ECONOMY"
	}
	defaultPrice := extractGF2PriceFromHistory(priceHistory)
	log.Printf("[GF2_DEBUG] itineraries map len=%d defaultPrice=%.2f", len(itinsMap), defaultPrice)
	idx := 0
	loggedItin := false
	for id, itinAny := range itinsMap {
		// google-flights2 uses itineraries: { "topFlights": [...], "otherFlights": [...] }
		if arr, ok := itinAny.([]interface{}); ok {
			if !loggedItin && len(arr) > 0 {
				if fm, ok := arr[0].(map[string]interface{}); ok {
					keys := make([]string, 0, len(fm))
					for k := range fm {
						keys = append(keys, k)
					}
					log.Printf("[GF2_DEBUG] first itinerary[%s][0] keys=%v", id, keys)
					loggedItin = true
				}
			}
			for _, fAny := range arr {
				itin, ok := fAny.(map[string]interface{})
				if !ok {
					continue
				}
				if pr := gf2ProviderResultFromMapItinerary(itin, id, idx, defaultPrice, origin, dest, currency, departureDate, cabin); pr != nil {
					*results = append(*results, *pr)
					idx++
				}
			}
			continue
		}

		itin, ok := itinAny.(map[string]interface{})
		if !ok {
			log.Printf("[GF2_DEBUG] itinerary %q type=%T (not map or []interface)", id, itinAny)
			continue
		}
		if !loggedItin {
			keys := make([]string, 0, len(itin))
			for k := range itin {
				keys = append(keys, k)
			}
			log.Printf("[GF2_DEBUG] first itinerary keys=%v", keys)
			loggedItin = true
		}
		if pr := gf2ProviderResultFromMapItinerary(itin, id, idx, defaultPrice, origin, dest, currency, departureDate, cabin); pr != nil {
			pr.ID = fmt.Sprintf("gf2_%s", id)
			*results = append(*results, *pr)
			idx++
		}
	}
}

// gf2ProviderResultFromMapItinerary builds a hit from data.itineraries map entries even when
// priceHistory.summary is empty (common on follow-up one-way legs like PRG→TLV for RT enrich).
func gf2ProviderResultFromMapItinerary(itin map[string]interface{}, id string, idx int, defaultPrice float64, origin, dest, currency, departureDate, cabin string) *ProviderResult {
	amount := extractGF2Price(itin)
	if amount <= 0 {
		amount = defaultPrice
	}
	pr := buildGF2ResultFromItinerary(itin, origin, dest, currency, amount, idx, departureDate, cabin)
	if pr == nil {
		return nil
	}
	if pr.Price.Amount <= 0 {
		if a := extractGF2Price(itin); a > 0 {
			pr.Price.Amount = a
		} else if defaultPrice > 0 {
			pr.Price.Amount = defaultPrice
		} else {
			pr.Price.Amount = 1
		}
	}
	pr.ID = fmt.Sprintf("gf2_%s_%d", id, idx)
	return pr
}

func extractGF2PriceFromHistory(priceHistory interface{}) float64 {
	if ph, ok := priceHistory.(map[string]interface{}); ok {
		if summary, ok := ph["summary"].(map[string]interface{}); ok {
			// summary has: high, current, low, typical - may be number, string, or {amount/price/value}
			for _, key := range []string{"current", "low", "typical"} {
				v := summary[key]
				if v == nil {
					continue
				}
				if amt := toFloat64(v); amt > 0 {
					return amt
				}
				if m, ok := v.(map[string]interface{}); ok {
					if amt := extractGF2Price(m); amt > 0 {
						return amt
					}
				}
			}
		}
		if history, ok := ph["history"].([]interface{}); ok && len(history) > 0 {
			if h, ok := history[0].(map[string]interface{}); ok {
				return toFloat64(h["value"])
			}
		}
	}
	return 0
}

// extractGF2Itineraries parses GF2 data.itineraries + priceHistory structure (array form).
func extractGF2Itineraries(itins []interface{}, priceHistory interface{}, origin, dest, currency, departureDate, cabin string, results *[]ProviderResult) {
	if cabin == "" {
		cabin = "ECONOMY"
	}
	priceByID := make(map[string]float64)
	defaultPrice := extractGF2PriceFromHistory(priceHistory)
	if defaultPrice > 0 {
		priceByID["_default"] = defaultPrice
	}
	if ph, ok := priceHistory.(map[string]interface{}); ok {
		if history, ok := ph["history"].(map[string]interface{}); ok {
			for id, v := range history {
				if amt := toFloat64(v); amt > 0 {
					priceByID[id] = amt
				}
			}
		}
		// history might be array of {id, price}
		if historyArr, ok := ph["history"].([]interface{}); ok {
			for _, hAny := range historyArr {
				if h, ok := hAny.(map[string]interface{}); ok {
					id, _ := h["id"].(string)
					amt := extractGF2Price(h)
					if amt > 0 && id != "" {
						priceByID[id] = amt
					}
				}
			}
		}
	}

	for i, itinAny := range itins {
		itin, ok := itinAny.(map[string]interface{})
		if !ok {
			continue
		}
		amount := extractGF2Price(itin)
		if amount <= 0 {
			if id, _ := itin["id"].(string); id != "" {
				amount = priceByID[id]
			}
			if amount <= 0 {
				amount = priceByID["_default"]
			}
			if amount <= 0 && defaultPrice > 0 {
				amount = defaultPrice // use first itinerary's price as fallback when no id match
			}
		}
		if amount <= 0 {
			continue
		}

		pr := buildGF2ResultFromItinerary(itin, origin, dest, currency, amount, i, departureDate, cabin)
		if pr != nil {
			*results = append(*results, *pr)
		}
	}
}

// gf2SegmentFromFlatItinerary parses RapidAPI topFlights items that expose itinerary-level
// departure_time / arrival_time / duration without nested flights[] arrays.
func gf2SegmentFromFlatItinerary(itin map[string]interface{}, origin, dest, departureDate, cabin string) *Segment {
	if cabin == "" {
		cabin = "ECONOMY"
	}
	depS, _ := itin["departure_time"].(string)
	arrS, _ := itin["arrival_time"].(string)
	if strings.TrimSpace(depS) == "" || strings.TrimSpace(arrS) == "" {
		return nil
	}
	from := firstNonEmpty(
		gf2ItineraryAirportCode(itin, "departure", "origin", "departure_airport"),
		origin,
	)
	to := firstNonEmpty(
		gf2ItineraryAirportCode(itin, "arrival", "destination", "arrival_airport"),
		dest,
	)
	depTime, _ := parseGF2TimeWithDateHint(depS, departureDate, from)
	arrTime, _ := parseGF2TimeWithDateHint(arrS, departureDate, to)
	durMin := extractGF2DurationMinutes(itin, "duration", "total_duration", "duration_minutes")
	if durMin == 0 && !depTime.IsZero() && !arrTime.IsZero() {
		durMin = int(arrTime.Sub(depTime).Minutes())
	}
	if arrTime.IsZero() && !depTime.IsZero() && durMin > 0 {
		arrTime = depTime.Add(time.Duration(durMin) * time.Minute)
	}
	if depTime.IsZero() && !arrTime.IsZero() && durMin > 0 {
		depTime = arrTime.Add(-time.Duration(durMin) * time.Minute)
	}
	carrier := ""
	flightNum := ""
	if c, ok := itin["airline"].(string); ok {
		carrier = c
	}
	if fn, ok := itin["flight_number"].(string); ok {
		flightNum = fn
	}
	var carrierName string
	carrier, flightNum, carrierName = gf2NormalizeSegmentIdentity(carrier, flightNum)
	return &Segment{
		From:                 from,
		To:                   to,
		DepartureTime:        depTime,
		ArrivalTime:          arrTime,
		MarketingCarrier:     carrier,
		MarketingCarrierName: carrierName,
		FlightNumber:         flightNum,
		DurationMinutes:      durMin,
		CabinClass:           cabin,
	}
}

func gf2ReturnLegFromFlatItem(item map[string]interface{}, defaultFrom, defaultTo, returnDate, cabin string) *Leg {
	seg := gf2SegmentFromFlatItinerary(item, defaultFrom, defaultTo, returnDate, cabin)
	if seg == nil {
		return nil
	}
	return &Leg{Segments: []Segment{*seg}}
}

func gf2ItineraryAirportCode(itin map[string]interface{}, keys ...string) string {
	for _, key := range keys {
		if s, ok := itin[key].(string); ok && strings.TrimSpace(s) != "" {
			return strings.ToUpper(strings.TrimSpace(s))
		}
		if m, ok := itin[key].(map[string]interface{}); ok {
			if code := gf2AirportCode(m); code != "" {
				return code
			}
		}
	}
	return ""
}

func buildGF2ResultFromItinerary(itin map[string]interface{}, origin, dest, currency string, amount float64, idx int, departureDate, cabin string) *ProviderResult {
	if cabin == "" {
		cabin = "ECONOMY"
	}
	var legs []Leg
	var totalDur int

	// SerpAPI-style: flights array = segments in one leg
	if flightsArr, ok := itin["flights"].([]interface{}); ok && len(flightsArr) > 0 {
		var segs []Segment
		for _, sAny := range flightsArr {
			s, _ := sAny.(map[string]interface{})
			if s == nil {
				continue
			}
			seg := extractGF2SegmentFromFlight(s, origin, dest, departureDate, cabin)
			if seg != nil {
				segs = append(segs, *seg)
				totalDur += seg.DurationMinutes
			}
		}
		if len(segs) > 0 {
			legs = append(legs, Leg{Segments: segs})
		}
	}
	// segments array (some APIs use "segments" instead of "flights")
	if len(legs) == 0 {
		if segsArr, ok := itin["segments"].([]interface{}); ok && len(segsArr) > 0 {
			var segs []Segment
			for _, sAny := range segsArr {
				s, _ := sAny.(map[string]interface{})
				if s == nil {
					continue
				}
				seg := extractGF2SegmentFromFlight(s, origin, dest, departureDate, cabin)
				if seg == nil {
					var segDur int
					seg, segDur = extractGF2Segment(s, origin, dest, departureDate, cabin)
					if seg != nil {
						segs = append(segs, *seg)
						totalDur += segDur
					}
				} else {
					segs = append(segs, *seg)
					totalDur += seg.DurationMinutes
				}
			}
			if len(segs) > 0 {
				legs = append(legs, Leg{Segments: segs})
			}
		}
	}
	// legs array
	if len(legs) == 0 {
		if legsArr, ok := itin["legs"].([]interface{}); ok {
			for _, lAny := range legsArr {
				l, _ := lAny.(map[string]interface{})
				if l == nil {
					continue
				}
				seg, dur := extractGF2Leg(l, origin, dest, departureDate, cabin)
				if len(seg) > 0 {
					legs = append(legs, Leg{Segments: seg})
					totalDur += dur
				}
			}
		}
	}
	// SerpAPI round-trip: return_flights embedded within this itinerary item
	if retFlightsArr, ok := itin["return_flights"].([]interface{}); ok && len(retFlightsArr) > 0 {
		if retLeg := extractGF2LegFromFlightsArray(retFlightsArr, dest, origin, departureDate, cabin); retLeg != nil {
			legs = append(legs, *retLeg)
		}
	}
	if totalDur == 0 {
		totalDur = extractGF2DurationMinutes(itin, "total_duration", "duration", "duration_minutes")
	}
	if totalDur == 0 {
		if depS, _ := itin["departure_time"].(string); depS != "" {
			if arrS, _ := itin["arrival_time"].(string); arrS != "" {
				if depT, err := parseGF2TimeWithDateHint(depS, departureDate, origin); err == nil && !depT.IsZero() {
					if arrT, err := parseGF2TimeWithDateHint(arrS, departureDate, dest); err == nil && !arrT.IsZero() {
						if mins := int(arrT.Sub(depT).Minutes()); mins > 0 {
							totalDur = mins
						}
					}
				}
			}
		}
	}
	if totalDur == 0 && len(legs) > 0 {
		durVal := itin["duration"]
		depVal := itin["departure_time"]
		arrVal := itin["arrival_time"]
		log.Printf("[GF2_DEBUG] itinerary totalDur=0; duration=%v(%T) departure_time=%v(%T) arrival_time=%v(%T)",
			durVal, durVal, depVal, depVal, arrVal, arrVal)
	}
	if len(legs) == 0 {
		if seg := gf2SegmentFromFlatItinerary(itin, origin, dest, departureDate, cabin); seg != nil {
			legs = append(legs, Leg{Segments: []Segment{*seg}})
			if totalDur == 0 {
				totalDur = seg.DurationMinutes
			}
		}
	}
	if len(legs) == 0 {
		return nil
	}

	// When we have a total duration but individual segments don't, distribute to the single-segment case
	// so computeOutboundSummary can pick it up.
	if totalDur > 0 && len(legs) == 1 && len(legs[0].Segments) == 1 && legs[0].Segments[0].DurationMinutes <= 0 {
		legs[0].Segments[0].DurationMinutes = totalDur
	}

	// Propagate itinerary-level departure_time/arrival_time to segments when segment times are zero.
	if len(legs) > 0 {
		firstSeg := &legs[0].Segments[0]
		lastLeg := &legs[len(legs)-1]
		lastSeg := &lastLeg.Segments[len(lastLeg.Segments)-1]

		if firstSeg.DepartureTime.IsZero() {
			if depS, _ := itin["departure_time"].(string); depS != "" {
				if t, err := parseGF2TimeWithDateHint(depS, departureDate, firstSeg.From); err == nil {
					firstSeg.DepartureTime = t
				}
			}
		}
		if lastSeg.ArrivalTime.IsZero() {
			if arrS, _ := itin["arrival_time"].(string); arrS != "" {
				if t, err := parseGF2TimeWithDateHint(arrS, departureDate, lastSeg.To); err == nil {
					lastSeg.ArrivalTime = t
				}
			}
		}
		// If we now have both times on a single-segment flight, derive arrival from dep+dur or vice versa.
		if len(legs) == 1 && len(legs[0].Segments) == 1 {
			seg := &legs[0].Segments[0]
			if seg.ArrivalTime.IsZero() && !seg.DepartureTime.IsZero() && seg.DurationMinutes > 0 {
				seg.ArrivalTime = seg.DepartureTime.Add(time.Duration(seg.DurationMinutes) * time.Minute)
			}
			if seg.DepartureTime.IsZero() && !seg.ArrivalTime.IsZero() && seg.DurationMinutes > 0 {
				seg.DepartureTime = seg.ArrivalTime.Add(-time.Duration(seg.DurationMinutes) * time.Minute)
			}
		}
	}

	deepLink := ""
	if u, ok := itin["link"].(string); ok && strings.HasPrefix(u, "http") {
		deepLink = u
	}
	if u, ok := itin["booking_link"].(string); ok && strings.HasPrefix(u, "http") {
		deepLink = u
	}
	bookingToken := extractGF2BookingToken(itin)

	return &ProviderResult{
		ID:              fmt.Sprintf("gf2_itin_%d", idx),
		Price:           Monetary{Currency: currency, Amount: amount},
		DurationMinutes: totalDur,
		Legs:            legs,
		Source:          "googleflights2",
		DeepLink:        deepLink,
		BookingToken:    bookingToken,
	}
}

func toFloat64(v interface{}) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case int:
		return float64(x)
	case string:
		return parsePriceString(x)
	default:
		return 0
	}
}

func extractGF2Flight(f map[string]interface{}, origin, dest, currency string, idx int, departureDate, cabin string) *ProviderResult {
	if cabin == "" {
		cabin = "ECONOMY"
	}
	amount := extractGF2Price(f)
	if amount <= 0 {
		return nil
	}

	var legs []Leg
	var totalDur int

	// SerpAPI-style: "flights" array = segments in one leg (e.g. PEK->HND->LAX->AUS)
	if flightsArr, ok := f["flights"].([]interface{}); ok && len(flightsArr) > 0 {
		var segs []Segment
		for _, sAny := range flightsArr {
			s, _ := sAny.(map[string]interface{})
			if s == nil {
				continue
			}
			seg := extractGF2SegmentFromFlight(s, origin, dest, departureDate, cabin)
			if seg != nil {
				segs = append(segs, *seg)
				totalDur += seg.DurationMinutes
			}
		}
		if len(segs) > 0 {
			legs = append(legs, Leg{Segments: segs})
		}
	}
	// Try legs (each leg = array of segments), or outbound/return
	if len(legs) == 0 {
		if legsArr, ok := f["legs"].([]interface{}); ok {
			for _, lAny := range legsArr {
				l, _ := lAny.(map[string]interface{})
				if l == nil {
					continue
				}
				seg, dur := extractGF2Leg(l, origin, dest, departureDate, cabin)
				if len(seg) > 0 {
					legs = append(legs, Leg{Segments: seg})
					totalDur += dur
				}
			}
		}
	}
	if len(legs) == 0 {
		if outbound, ok := f["outbound"].(map[string]interface{}); ok {
			seg, dur := extractGF2Leg(outbound, origin, dest, departureDate, cabin)
			if len(seg) > 0 {
				legs = append(legs, Leg{Segments: seg})
				totalDur += dur
			}
		}
	}
	if ret, ok := f["return"].(map[string]interface{}); ok {
		seg, dur := extractGF2Leg(ret, dest, origin, departureDate, cabin)
		if len(seg) > 0 {
			legs = append(legs, Leg{Segments: seg})
			totalDur += dur
		}
	}
	// SerpAPI round-trip: return_flights embedded within each result item
	if retFlightsArr, ok := f["return_flights"].([]interface{}); ok && len(retFlightsArr) > 0 {
		if retLeg := extractGF2LegFromFlightsArray(retFlightsArr, dest, origin, departureDate, cabin); retLeg != nil {
			legs = append(legs, *retLeg)
		}
	}
	if totalDur == 0 {
		totalDur = extractGF2DurationMinutes(f, "total_duration", "duration", "duration_minutes")
	}
	if totalDur == 0 {
		if depS, _ := f["departure_time"].(string); depS != "" {
			if arrS, _ := f["arrival_time"].(string); arrS != "" {
				if depT, err := parseGF2TimeWithDateHint(depS, departureDate, origin); err == nil && !depT.IsZero() {
					if arrT, err := parseGF2TimeWithDateHint(arrS, departureDate, dest); err == nil && !arrT.IsZero() {
						if mins := int(arrT.Sub(depT).Minutes()); mins > 0 {
							totalDur = mins
						}
					}
				}
			}
		}
	}
	if len(legs) == 0 {
		return nil
	}

	deepLink := ""
	if u, ok := f["link"].(string); ok && strings.HasPrefix(u, "http") {
		deepLink = u
	}
	if u, ok := f["booking_link"].(string); ok && strings.HasPrefix(u, "http") {
		deepLink = u
	}
	if u, ok := f["deep_link"].(string); ok && strings.HasPrefix(u, "http") {
		deepLink = u
	}
	bookingToken := extractGF2BookingToken(f)

	return &ProviderResult{
		ID:              fmt.Sprintf("gf2_%d", idx),
		Price:           Monetary{Currency: currency, Amount: amount},
		DurationMinutes: totalDur,
		Legs:            legs,
		Source:          "googleflights2",
		DeepLink:        deepLink,
		BookingToken:    bookingToken,
	}
}

// extractGF2LegFromFlightsArray converts a SerpAPI-style "flights" array (segment list) into a single Leg.
// Used to parse embedded return_flights within a result item.
func extractGF2LegFromFlightsArray(flightsArr []interface{}, defaultFrom, defaultTo, departureDate, cabin string) *Leg {
	if cabin == "" {
		cabin = "ECONOMY"
	}
	var segs []Segment
	for _, sAny := range flightsArr {
		s, _ := sAny.(map[string]interface{})
		if s == nil {
			continue
		}
		seg := extractGF2SegmentFromFlight(s, defaultFrom, defaultTo, departureDate, cabin)
		if seg != nil {
			segs = append(segs, *seg)
		}
	}
	if len(segs) == 0 {
		return nil
	}
	l := Leg{Segments: segs}
	return &l
}

func extractGF2Price(f map[string]interface{}) float64 {
	if v, ok := f["price"]; ok {
		if amt := toFloat64(v); amt > 0 {
			return amt
		}
		if pm, ok := v.(map[string]interface{}); ok {
			if amt := extractGF2Price(pm); amt > 0 {
				return amt
			}
		}
	}
	if p, ok := f["price"].(float64); ok && p > 0 {
		return p
	}
	if p, ok := f["price"].(int); ok && p > 0 {
		return float64(p)
	}
	if p, ok := f["total_price"].(float64); ok && p > 0 {
		return p
	}
	if p, ok := f["total_price"].(int); ok && p > 0 {
		return float64(p)
	}
	if pm, ok := f["price"].(map[string]interface{}); ok {
		if a, ok := pm["amount"].(float64); ok {
			return a
		}
		if a, ok := pm["total"].(float64); ok {
			return a
		}
	}
	// SerpAPI-style: extensions array with price string
	if ext, ok := f["extensions"].([]interface{}); ok {
		for _, eAny := range ext {
			e, _ := eAny.(map[string]interface{})
			if e == nil {
				continue
			}
			if s, ok := e["price"].(string); ok && s != "" {
				if v := parsePriceString(s); v > 0 {
					return v
				}
			}
		}
	}
	// Price as string e.g. "₹51,984" or "$199"
	if s, ok := f["price"].(string); ok && s != "" {
		return parsePriceString(s)
	}
	// priceHistory.summary style: cheapest, lowest_price, min, current, low, typical
	if p, ok := f["cheapest"].(float64); ok && p > 0 {
		return p
	}
	if p, ok := f["current"].(float64); ok && p > 0 {
		return p
	}
	if p, ok := f["low"].(float64); ok && p > 0 {
		return p
	}
	if p, ok := f["typical"].(float64); ok && p > 0 {
		return p
	}
	if p, ok := f["lowest_price"].(float64); ok && p > 0 {
		return p
	}
	if p, ok := f["min_price"].(float64); ok && p > 0 {
		return p
	}
	return 0
}

func parsePriceString(s string) float64 {
	var buf []byte
	for _, r := range s {
		if r >= '0' && r <= '9' || r == '.' {
			buf = append(buf, byte(r))
		}
	}
	if len(buf) == 0 {
		return 0
	}
	var v float64
	_, _ = fmt.Sscanf(string(buf), "%f", &v)
	return v
}

func extractGF2Leg(leg map[string]interface{}, defaultFrom, defaultTo, departureDate, cabin string) ([]Segment, int) {
	if cabin == "" {
		cabin = "ECONOMY"
	}
	var segs []Segment
	totalDur := 0

	depTime := time.Time{}
	arrTime := time.Time{}
	carrier := ""
	flightNum := ""
	from := defaultFrom
	to := defaultTo

	if d, ok := leg["departure"].(string); ok && d != "" {
		from = d
	}
	if a, ok := leg["arrival"].(string); ok && a != "" {
		to = a
	}
	if c, ok := leg["airline"].(string); ok {
		carrier = c
	}
	if c, ok := leg["carrier"].(string); ok {
		carrier = c
	}
	if fn, ok := leg["flight_number"].(string); ok {
		flightNum = fn
	}
	if o, ok := leg["origin"].(string); ok && o != "" {
		from = o
	}
	if d, ok := leg["destination"].(string); ok && d != "" {
		to = d
	}
	if o, ok := leg["departure_airport"].(string); ok && o != "" {
		from = o
	} else if depMap, ok := leg["departure_airport"].(map[string]interface{}); ok {
		if code := gf2AirportCode(depMap); code != "" {
			from = code
		}
	}
	if d, ok := leg["arrival_airport"].(string); ok && d != "" {
		to = d
	} else if arrMap, ok := leg["arrival_airport"].(map[string]interface{}); ok {
		if code := gf2AirportCode(arrMap); code != "" {
			to = code
		}
	}

	if dt, ok := leg["departure_time"].(string); ok {
		depTime, _ = parseGF2TimeWithDateHint(dt, departureDate, from)
	}
	if at, ok := leg["arrival_time"].(string); ok {
		arrTime, _ = parseGF2TimeWithDateHint(at, departureDate, to)
	}

	durMin := extractGF2DurationMinutes(leg, "duration", "duration_minutes", "total_duration")
	if !depTime.IsZero() && !arrTime.IsZero() {
		durMin = int(arrTime.Sub(depTime).Minutes())
	}

	// Handle segments array
	if segsArr, ok := leg["segments"].([]interface{}); ok && len(segsArr) > 0 {
		for _, sAny := range segsArr {
			s, _ := sAny.(map[string]interface{})
			if s == nil {
				continue
			}
			seg, dur := extractGF2Segment(s, defaultFrom, defaultTo, departureDate, cabin)
			if seg != nil {
				segs = append(segs, *seg)
				totalDur += dur
			}
		}
	}
	if len(segs) == 0 {
		// Single segment from leg-level fields. Ensure arrive != depart when we have duration.
		// Never use time-only parsed value for both (causes "02:20 → 02:20"); derive arrival from dep+duration when needed.
		arr := arrTime
		if arr.IsZero() && !depTime.IsZero() && durMin > 0 {
			arr = depTime.Add(time.Duration(durMin) * time.Minute)
		}
		if !arr.IsZero() && depTime.IsZero() && durMin > 0 {
			depTime = arr.Add(-time.Duration(durMin) * time.Minute)
		}
		var carrierName string
		carrier, flightNum, carrierName = gf2NormalizeSegmentIdentity(carrier, flightNum)
		segs = append(segs, Segment{
			From:                 from,
			To:                   to,
			DepartureTime:        depTime,
			ArrivalTime:          arr,
			MarketingCarrier:     carrier,
			MarketingCarrierName: carrierName,
			FlightNumber:         flightNum,
			DurationMinutes:      durMin,
			CabinClass:           cabin,
		})
		totalDur = durMin
	}

	return segs, totalDur
}

// gf2AirportCode extracts the IATA code from an airport map, trying common field names.
func gf2AirportCode(m map[string]interface{}) string {
	for _, key := range []string{"id", "airport_code", "code", "iata", "iata_code"} {
		if v, ok := m[key].(string); ok && v != "" {
			return v
		}
	}
	return ""
}

// extractGF2SegmentFromFlight parses SerpAPI-style segment: departure_airport{id,time}, arrival_airport{id,time}, duration, airline, flight_number.
func extractGF2SegmentFromFlight(s map[string]interface{}, defaultFrom, defaultTo, departureDate, cabin string) *Segment {
	if cabin == "" {
		cabin = "ECONOMY"
	}
	from := defaultFrom
	to := defaultTo
	depTime := time.Time{}
	arrTime := time.Time{}
	carrier := ""
	flightNum := ""
	durMin := 0

	if dep, ok := s["departure_airport"].(map[string]interface{}); ok {
		if code := gf2AirportCode(dep); code != "" {
			from = code
		}
		if t, ok := dep["time"].(string); ok {
			depTime, _ = parseGF2TimeWithDateHint(t, departureDate, from)
		}
	}
	if arr, ok := s["arrival_airport"].(map[string]interface{}); ok {
		if code := gf2AirportCode(arr); code != "" {
			to = code
		}
		if t, ok := arr["time"].(string); ok {
			arrTime, _ = parseGF2TimeWithDateHint(t, departureDate, to)
		}
	}
	if depTime.IsZero() && arrTime.IsZero() {
		if t, ok := s["departure_time"].(string); ok {
			depTime, _ = parseGF2TimeWithDateHint(t, departureDate, from)
		}
		if t, ok := s["arrival_time"].(string); ok {
			arrTime, _ = parseGF2TimeWithDateHint(t, departureDate, to)
		}
	}
	if c, ok := s["airline"].(string); ok {
		carrier = c
	}
	operatingCarrier := gf2OperatingCarrier(s)
	if fn, ok := s["flight_number"].(string); ok {
		flightNum = fn
		// Extract carrier code from "NH 962" -> "NH" when airline not set
		if carrier == "" && len(fn) >= 2 {
			parts := strings.Fields(fn)
			if len(parts) > 0 {
				carrier = parts[0]
			}
		}
	}
	operatingFlightNum := gf2OperatingFlightNumber(s)
	if durMin == 0 {
		durMin = extractGF2DurationMinutes(s, "duration", "duration_minutes", "extended_duration", "flight_duration")
	}
	if !depTime.IsZero() && !arrTime.IsZero() {
		durMin = int(arrTime.Sub(depTime).Minutes())
	}
	if arrTime.IsZero() && !depTime.IsZero() && durMin > 0 {
		arrTime = depTime.Add(time.Duration(durMin) * time.Minute)
	}
	if depTime.IsZero() && !arrTime.IsZero() && durMin > 0 {
		depTime = arrTime.Add(-time.Duration(durMin) * time.Minute)
	}

	if depTime.IsZero() || arrTime.IsZero() {
		rawDep := s["departure_airport"]
		rawArr := s["arrival_airport"]
		rawDepT := s["departure_time"]
		rawArrT := s["arrival_time"]
		log.Printf("[GF2_TIME_DEBUG] segment depZero=%t arrZero=%t departure_airport=%v(%T) arrival_airport=%v(%T) departure_time=%v(%T) arrival_time=%v(%T) dateHint=%s",
			depTime.IsZero(), arrTime.IsZero(), rawDep, rawDep, rawArr, rawArr, rawDepT, rawDepT, rawArrT, rawArrT, departureDate)
	}

	var carrierName, operatingCarrierName string
	carrier, flightNum, carrierName = gf2NormalizeSegmentIdentity(carrier, flightNum)
	if operatingCarrier != "" {
		operatingCarrier, operatingFlightNum, operatingCarrierName = gf2NormalizeSegmentIdentity(operatingCarrier, operatingFlightNum)
	}

	return &Segment{
		From:                  from,
		To:                    to,
		DepartureTime:         depTime,
		ArrivalTime:           arrTime,
		MarketingCarrier:      carrier,
		MarketingCarrierName:  carrierName,
		OperatingCarrier:      operatingCarrier,
		OperatingCarrierName:  operatingCarrierName,
		FlightNumber:          flightNum,
		OperatingFlightNumber: operatingFlightNum,
		DurationMinutes:       durMin,
		CabinClass:            cabin,
	}
}

func gf2OperatingCarrier(s map[string]interface{}) string {
	for _, key := range []string{
		"operating_airline", "operatingAirline", "operated_by", "operatedBy",
		"operating_carrier", "operatingCarrier", "operating_airline_iata",
	} {
		if v, ok := s[key].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	if m, ok := s["operating_airline"].(map[string]interface{}); ok {
		if code := gf2AirportCode(m); code != "" {
			return code
		}
	}
	return ""
}

func gf2OperatingFlightNumber(s map[string]interface{}) string {
	for _, key := range []string{
		"operating_flight_number", "operatingFlightNumber", "operated_flight_number",
	} {
		if v, ok := s[key].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func gf2NormalizeSegmentIdentity(carrier, flightNum string) (code, fn, displayName string) {
	displayName = CarrierDisplayName(carrier)
	code, fn = ResolveFlightIdentity(carrier, flightNum)
	return code, fn, displayName
}

func extractGF2Segment(seg map[string]interface{}, defaultFrom, defaultTo, departureDate, cabin string) (*Segment, int) {
	if cabin == "" {
		cabin = "ECONOMY"
	}
	from := defaultFrom
	to := defaultTo
	depTime := time.Time{}
	arrTime := time.Time{}
	carrier := ""
	flightNum := ""
	durMin := 0

	if o, ok := seg["origin"].(string); ok && o != "" {
		from = o
	}
	if d, ok := seg["destination"].(string); ok && d != "" {
		to = d
	}
	if dt, ok := seg["departure_time"].(string); ok {
		depTime, _ = parseGF2TimeWithDateHint(dt, departureDate, from)
	}
	if at, ok := seg["arrival_time"].(string); ok {
		arrTime, _ = parseGF2TimeWithDateHint(at, departureDate, to)
	}
	if c, ok := seg["airline"].(string); ok {
		carrier = c
	}
	operatingCarrier := gf2OperatingCarrier(seg)
	if fn, ok := seg["flight_number"].(string); ok {
		flightNum = fn
	}
	operatingFlightNum := gf2OperatingFlightNumber(seg)
	if durMin == 0 {
		durMin = extractGF2DurationMinutes(seg, "duration", "duration_minutes", "extended_duration", "flight_duration")
	}
	if !depTime.IsZero() && !arrTime.IsZero() {
		durMin = int(arrTime.Sub(depTime).Minutes())
	}
	if arrTime.IsZero() && !depTime.IsZero() && durMin > 0 {
		arrTime = depTime.Add(time.Duration(durMin) * time.Minute)
	}
	if depTime.IsZero() && !arrTime.IsZero() && durMin > 0 {
		depTime = arrTime.Add(-time.Duration(durMin) * time.Minute)
	}

	var carrierName, operatingCarrierName string
	carrier, flightNum, carrierName = gf2NormalizeSegmentIdentity(carrier, flightNum)
	if operatingCarrier != "" {
		operatingCarrier, operatingFlightNum, operatingCarrierName = gf2NormalizeSegmentIdentity(operatingCarrier, operatingFlightNum)
	}

	return &Segment{
		From:                  from,
		To:                    to,
		DepartureTime:         depTime,
		ArrivalTime:           arrTime,
		MarketingCarrier:      carrier,
		MarketingCarrierName:  carrierName,
		OperatingCarrier:      operatingCarrier,
		OperatingCarrierName:  operatingCarrierName,
		FlightNumber:          flightNum,
		OperatingFlightNumber: operatingFlightNum,
		DurationMinutes:       durMin,
		CabinClass:            cabin,
	}, durMin
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func extractGF2BookingToken(m map[string]interface{}) string {
	if m == nil {
		return ""
	}
	for _, key := range []string{"booking_token", "bookingToken"} {
		if s, ok := m[key].(string); ok {
			v := strings.TrimSpace(s)
			if v != "" && !strings.HasPrefix(v, "http://") && !strings.HasPrefix(v, "https://") {
				return v
			}
		}
	}
	// GF2 sometimes nests the bookable token under offer/booking/tokens.
	// Never treat departure_token as bookable — getBookingDetails rejects it.
	for _, nest := range []string{"booking", "offer", "tokens", "purchase", "pricing", "fare"} {
		child, _ := m[nest].(map[string]interface{})
		if child == nil {
			continue
		}
		if tok := extractGF2BookingToken(child); tok != "" {
			return tok
		}
	}
	for k, v := range m {
		lk := strings.ToLower(k)
		if strings.Contains(lk, "departure") {
			continue
		}
		if s, ok := v.(string); ok {
			s = strings.TrimSpace(s)
			if s == "" || strings.HasPrefix(s, "http://") || strings.HasPrefix(s, "https://") {
				continue
			}
			if (strings.Contains(lk, "booking") && strings.Contains(lk, "token")) || lk == "book_token" {
				if len(s) >= 12 {
					return s
				}
			}
		}
	}
	return ""
}

// ResolvePartnerBookingURL turns a GF2 search booking_token into a partner checkout URL
// (the site Google Flights redirects to) via getBookingDetails → getBookingURL.
// Prefer ResolveQuotedPartnerBooking when the search fare amount is known.
func (p *GoogleFlights2Provider) ResolvePartnerBookingURL(ctx context.Context, bookingToken, currency string) (string, error) {
	resolved, err := p.ResolveQuotedPartnerBooking(ctx, bookingToken, currency, QuoteBinding{})
	if err != nil {
		return "", err
	}
	if resolved == nil || strings.TrimSpace(resolved.URL) == "" {
		return "", fmt.Errorf("empty booking URL")
	}
	return resolved.URL, nil
}

func (p *GoogleFlights2Provider) doGF2GET(ctx context.Context, fullURL string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, gf2Timeout)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, fullURL, nil)
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("x-rapidapi-host", p.host)
	httpReq.Header.Set("x-rapidapi-key", p.apiKey)
	resp, err := p.client.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		log.Printf("[GF2_BOOKING] status=%d url=%s body=%s", resp.StatusCode, fullURL, truncateGF2(string(body), 300))
		return nil, fmt.Errorf("GF2 booking status %d", resp.StatusCode)
	}
	return body, nil
}

func extractGF2PartnerBookingToken(body []byte) (partnerToken, directURL string) {
	var raw interface{}
	if err := json.Unmarshal(body, &raw); err != nil {
		return "", ""
	}
	if u := findFirstPartnerCheckoutURL(raw); u != "" {
		directURL = u
	}
	partnerToken = findFirstStringByKeys(raw, []string{
		"booking_request_token", "bookingRequestToken",
		"request_token", "requestToken",
		"partner_token", "partnerToken",
		"booking_token", "bookingToken",
		"token",
	})
	if directURL != "" {
		return partnerToken, directURL
	}
	return partnerToken, ""
}

// ResolvePartnerBookingForRoute runs a native GF2 search (including round-trip when returnDate is set),
// picks the cheapest result with a booking_token, and resolves it to a partner checkout URL.
// Used on Book click when the cached option has no usable token (e.g. combined RT legs).
func (p *GoogleFlights2Provider) ResolvePartnerBookingForRoute(ctx context.Context, origin, destination, departureDate, returnDate, currency string, adults int) (string, error) {
	if p == nil {
		return "", fmt.Errorf("google flights provider not configured")
	}
	origin = strings.ToUpper(strings.TrimSpace(origin))
	destination = strings.ToUpper(strings.TrimSpace(destination))
	departureDate = strings.TrimSpace(departureDate)
	if origin == "" || destination == "" || departureDate == "" {
		return "", fmt.Errorf("missing route params for partner booking")
	}
	if currency == "" {
		currency = "USD"
	}
	if adults < 1 {
		adults = 1
	}
	if !p.waitForBookingRateLimit(ctx) {
		return "", fmt.Errorf("flight search rate limited; try again in a minute")
	}
	results, err := p.searchLegCached(ctx, SearchRequest{
		Origin:        origin,
		Destination:   destination,
		DepartureDate: departureDate,
		ReturnDate:    strings.TrimSpace(returnDate),
		Adults:        adults,
		Currency:      currency,
		CabinClass:    "ECONOMY",
	})
	if err != nil {
		return "", err
	}
	token := ""
	for _, r := range results {
		if strings.TrimSpace(r.BookingToken) != "" {
			token = strings.TrimSpace(r.BookingToken)
			break
		}
	}
	if token == "" {
		return "", fmt.Errorf("no booking_token in route search")
	}
	return p.ResolvePartnerBookingURL(ctx, token, currency)
}

// ResolvePartnerBookingForFingerprint re-runs GF2 search and resolves the partner checkout URL
// for the result whose itinerary fingerprint matches wantFP.
func (p *GoogleFlights2Provider) ResolvePartnerBookingForFingerprint(ctx context.Context, req SearchRequest, wantItin CanonicalItinerary, currency string) (string, error) {
	resolved, err := p.ResolveQuotedPartnerBookingForFingerprint(ctx, req, wantItin, currency, QuoteBinding{})
	if err != nil {
		return "", err
	}
	if resolved == nil || strings.TrimSpace(resolved.URL) == "" {
		return "", fmt.Errorf("empty booking URL")
	}
	return resolved.URL, nil
}

func IsLikelyPartnerCheckoutURL(u string) bool {
	return isLikelyPartnerCheckoutURL(u)
}

// IsMetaSearchAggregatorURL is true for comparison/meta-search hosts (Skyscanner,
// Google Flights, Kayak, …). Those pages are not a final seller checkout.
func IsMetaSearchAggregatorURL(u string) bool {
	return isMetaSearchAggregatorURL(u)
}

// IsTransportDeeplink is the redirect Skyscanner already attached to an itinerary
// (the Select target). It is not the results page.
func IsTransportDeeplink(raw string) bool {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Host == "" {
		return false
	}
	host := strings.ToLower(parsed.Hostname())
	if !strings.Contains(host, "skyscanner.") {
		return false
	}
	path := strings.ToLower(parsed.Path)
	return strings.Contains(path, "transport_deeplink") || strings.Contains(path, "/deeplink/")
}

// IsValidSkyscannerDeeplink rejects transport_deeplink URLs missing an itinerary token
// (they open Skyscanner 404s instead of a booking handoff).
func IsValidSkyscannerDeeplink(raw string) bool {
	if !IsTransportDeeplink(raw) {
		return false
	}
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	q := parsed.Query()
	for _, key := range []string{"itinerary", "itineraryid", "itineraryId"} {
		if v := strings.TrimSpace(q.Get(key)); len(v) >= 2 {
			return true
		}
	}
	return false
}

func isLikelyPartnerCheckoutURL(u string) bool {
	s := strings.ToLower(strings.TrimSpace(u))
	if !strings.HasPrefix(s, "https://") {
		return false
	}
	// Meta-search / Google Flights are never the partner checkout destination.
	if isMetaSearchAggregatorURL(s) {
		return false
	}
	// OTA results listings (Kiwi search page, Expedia search) are not checkout either.
	if isOtaResultsListingURL(s) {
		return false
	}
	// Sky CDN / consent / bot telemetry often rides the same network capture as Select.
	if strings.Contains(s, "skyscnr.com") ||
		strings.Contains(s, "ketchcdn.com") ||
		strings.Contains(s, "px-cloud.net") ||
		strings.Contains(s, "perimeterx.net") ||
		strings.Contains(s, "newrelic.com") {
		return false
	}
	if strings.Contains(s, ".css") || strings.Contains(s, ".js?") || strings.HasSuffix(s, ".js") ||
		strings.Contains(s, ".woff") || strings.Contains(s, ".png") {
		return false
	}
	return true
}

// isOtaResultsListingURL is true for Kiwi/Expedia search-results pages that are not
// a seller booking handoff (contrast: kiwi.com/.../booking?token=…).
func isOtaResultsListingURL(u string) bool {
	s := strings.ToLower(strings.TrimSpace(u))
	if s == "" {
		return false
	}
	parsed, err := url.Parse(s)
	if err != nil || parsed.Host == "" {
		return false
	}
	host := strings.TrimPrefix(strings.ToLower(parsed.Hostname()), "www.")
	path := strings.ToLower(parsed.Path)
	if strings.Contains(host, "kiwi.com") && strings.Contains(path, "/search/results") {
		return true
	}
	if strings.Contains(host, "expedia.") &&
		(strings.Contains(path, "/flights-search") || strings.Contains(path, "/flight-search") || strings.Contains(path, "/flightssearch")) {
		return true
	}
	return false
}

func isMetaSearchAggregatorURL(u string) bool {
	s := strings.ToLower(strings.TrimSpace(u))
	if s == "" {
		return false
	}
	host := s
	if parsed, err := url.Parse(s); err == nil && parsed.Host != "" {
		host = strings.ToLower(parsed.Hostname())
	} else {
		// Fallback when callers pass a raw host fragment.
		host = strings.TrimPrefix(host, "https://")
		host = strings.TrimPrefix(host, "http://")
		if i := strings.IndexAny(host, "/?"); i >= 0 {
			host = host[:i]
		}
	}
	host = strings.TrimPrefix(host, "www.")
	metas := []string{
		"google.",
		"gstatic.",
		"skyscanner.",
		"kayak.",
		"momondo.",
		"cheapflights.",
	}
	for _, m := range metas {
		root := strings.TrimSuffix(m, ".")
		if host == root || strings.HasPrefix(host, m) || strings.Contains(host, "."+root+".") || strings.HasSuffix(host, "."+root) {
			return true
		}
	}
	return false
}

func findFirstPartnerCheckoutURL(v interface{}) string {
	switch x := v.(type) {
	case string:
		if isLikelyPartnerCheckoutURL(x) {
			return strings.TrimSpace(x)
		}
	case map[string]interface{}:
		for _, key := range []string{"url", "booking_url", "bookingUrl", "redirect_url", "redirectUrl", "deep_link", "deepLink", "link"} {
			if s, ok := x[key].(string); ok && isLikelyPartnerCheckoutURL(s) {
				return strings.TrimSpace(s)
			}
		}
		for _, child := range x {
			if s := findFirstPartnerCheckoutURL(child); s != "" {
				return s
			}
		}
	case []interface{}:
		for _, child := range x {
			if s := findFirstPartnerCheckoutURL(child); s != "" {
				return s
			}
		}
	}
	return ""
}

func extractGF2BookingURL(body []byte) string {
	var raw interface{}
	if err := json.Unmarshal(body, &raw); err != nil {
		return ""
	}
	if m, ok := raw.(map[string]interface{}); ok {
		if s, ok := m["data"].(string); ok && strings.HasPrefix(s, "http") {
			return strings.TrimSpace(s)
		}
	}
	return findFirstHTTPSURL(raw)
}

func findFirstStringByKeys(v interface{}, keys []string) string {
	switch x := v.(type) {
	case map[string]interface{}:
		for _, k := range keys {
			if s, ok := x[k].(string); ok {
				s = strings.TrimSpace(s)
				if s == "" || strings.HasPrefix(s, "http://") || strings.HasPrefix(s, "https://") {
					continue
				}
				if k == "token" && len(s) < 12 {
					continue
				}
				return s
			}
		}
		for _, child := range x {
			if s := findFirstStringByKeys(child, keys); s != "" {
				return s
			}
		}
	case []interface{}:
		for _, child := range x {
			if s := findFirstStringByKeys(child, keys); s != "" {
				return s
			}
		}
	}
	return ""
}

func findFirstHTTPSURL(v interface{}) string {
	switch x := v.(type) {
	case string:
		s := strings.TrimSpace(x)
		if strings.HasPrefix(s, "https://") {
			return s
		}
	case map[string]interface{}:
		for _, key := range []string{"url", "booking_url", "bookingUrl", "redirect_url", "redirectUrl", "deep_link", "deepLink", "link"} {
			if s, ok := x[key].(string); ok && strings.HasPrefix(strings.TrimSpace(s), "https://") {
				return strings.TrimSpace(s)
			}
		}
		for _, child := range x {
			if s := findFirstHTTPSURL(child); s != "" {
				return s
			}
		}
	case []interface{}:
		for _, child := range x {
			if s := findFirstHTTPSURL(child); s != "" {
				return s
			}
		}
	}
	return ""
}

func truncateGF2(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return s[:max] + "..."
}

// parseGF2TimeWithDateHint first tries parseGF2Time (full datetime), then combines
// time-only strings with the provided date hint (e.g. "2026-04-10") to produce a full datetime.
// airportCode selects the local timezone for time-only strings (airport wall clock).
func parseGF2TimeWithDateHint(s, dateHint, airportCode string) (time.Time, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}, fmt.Errorf("empty")
	}
	loc := AirportLocation(airportCode)
	// Try full datetime first.
	if t, err := parseGF2Time(s, airportCode); err == nil {
		return t, nil
	}
	// If no date hint available, we cannot resolve time-only strings.
	dateHint = strings.TrimSpace(dateHint)
	if dateHint == "" {
		return time.Time{}, fmt.Errorf("time-only %q with no date hint", s)
	}
	// Time-only formats: combine with date hint.
	timeOnlyFormats := []string{
		"3:04 PM",
		"03:04 PM",
		"3:04PM",
		"03:04PM",
		"15:04",
		"3:04 pm",
		"03:04 pm",
	}
	for _, tf := range timeOnlyFormats {
		combined := dateHint + " " + s
		fullFmt := "2006-01-02 " + tf
		if t, err := time.ParseInLocation(fullFmt, combined, loc); err == nil {
			return t, nil
		}
	}
	// Also try "date, time" composite formats the API might return.
	compositeFormats := []string{
		"2006-01-02, 3:04 PM",
		"2006-01-02 3:04 PM",
		"2006-01-02, 03:04 PM",
		"2006-01-02 03:04 PM",
		"Jan 2, 2006, 3:04 PM",
		"Jan 2, 2006 3:04 PM",
		"January 2, 2006 3:04 PM",
		"January 2, 2006, 3:04 PM",
		"2 Jan 2006 15:04",
		"2 Jan 2006, 15:04",
		"Mon, Jan 2, 3:04 PM",
	}
	for _, cf := range compositeFormats {
		if t, err := time.ParseInLocation(cf, s, loc); err == nil {
			return t, nil
		}
	}
	return time.Time{}, fmt.Errorf("could not parse %q with date hint %q", s, dateHint)
}

// gf2HasNumericUTCOffset reports whether s includes an explicit ±HH:MM / ±HHMM offset
// (not a trailing Z). Those are treated as absolute instants.
func gf2HasNumericUTCOffset(s string) bool {
	// RFC3339-style: ...±HH:MM or ...±HHMM at end
	if len(s) < 6 {
		return false
	}
	for i := len(s) - 1; i >= 0; i-- {
		c := s[i]
		if c == '+' || c == '-' {
			// Avoid matching date separators in "2006-01-02..."
			if i < 10 {
				return false
			}
			rest := s[i+1:]
			if len(rest) == 5 && rest[2] == ':' { // HH:MM
				return true
			}
			if len(rest) == 4 { // HHMM
				return true
			}
			return false
		}
	}
	return false
}

// gf2WallClockString strips a trailing Z so GF2/SerpAPI "local labeled as Z" values
// can be parsed in the airport timezone. Numeric offsets are left intact.
func gf2WallClockString(s string) string {
	s = strings.TrimSpace(s)
	if strings.HasSuffix(s, "Z") || strings.HasSuffix(s, "z") {
		return strings.TrimSpace(s[:len(s)-1])
	}
	return s
}

// parseGF2Time parses full date-time strings only. Time-only (e.g. "15:04") is rejected
// to avoid 0001-01-01 and identical depart/arrive display ("02:20 → 02:20" bug).
//
// Google Flights / SerpAPI segment times are airport wall clocks. They often arrive as
// "2027-01-14T06:30:00Z" where the clock face is local and Z is misleading. We parse
// Z / zoneless values in airportCode's timezone so airline sites and our "Airport local"
// display match. Strings with a numeric UTC offset are parsed as absolute instants.
func parseGF2Time(s, airportCode string) (time.Time, error) {
	if s == "" {
		return time.Time{}, fmt.Errorf("empty")
	}
	s = strings.TrimSpace(s)
	loc := AirportLocation(airportCode)

	// Explicit ±offset → absolute instant.
	if gf2HasNumericUTCOffset(s) {
		for _, f := range []string{time.RFC3339Nano, time.RFC3339} {
			if t, err := time.Parse(f, s); err == nil {
				return t.UTC(), nil
			}
		}
	}

	// Z or zoneless → airport wall clock (matches airline / Google Flights UI).
	wall := gf2WallClockString(s)
	formats := []string{
		"2006-01-02T15:04:05.999999999",
		"2006-01-02T15:04:05.999",
		"2006-01-02T15:04:05",
		"2006-01-02T15:04",
		"2006-01-02 15:04:05",
		"2006-01-02 15:04",
		"2006-1-2 15:04",
		"2006-1-2 15:04:05",
		"2006-1-2T15:04:05",
		"2006-1-2T15:04",
		"Jan 2, 2006, 3:04 PM",
		"Jan 2, 2006 3:04 PM",
		"Jan 2, 3:04 PM",
		"02-01-2006 03:04 PM",
		"02-01-2006 3:04 PM",
		"02-01-2006 15:04",
		"02-01-2006 15:04:05",
	}
	for _, f := range formats {
		if t, err := time.ParseInLocation(f, wall, loc); err == nil {
			return t, nil
		}
	}
	return time.Time{}, fmt.Errorf("could not parse %q", s)
}

// extractGF2DurationMinutes reads duration from a map using multiple possible API field names and types.
// Tries each key in order; for each key tries: number (float64/int), string (parsed), or object with "minutes"/"min"/"value".
func extractGF2DurationMinutes(m map[string]interface{}, keys ...string) int {
	for _, key := range keys {
		v, ok := m[key]
		if !ok {
			continue
		}
		switch x := v.(type) {
		case float64:
			if x > 0 {
				return int(x)
			}
		case int:
			if x > 0 {
				return x
			}
		case string:
			if n := parseGF2DurationMinutes(x); n > 0 {
				return n
			}
		case map[string]interface{}:
			// Direct: minutes, min, value, raw, text (number or string)
			for _, k := range []string{"minutes", "min", "value", "raw", "text"} {
				if n, ok := x[k]; ok {
					switch vv := n.(type) {
					case float64:
						if vv > 0 {
							return int(vv)
						}
					case int:
						if vv > 0 {
							return vv
						}
					case string:
						if nn := parseGF2DurationMinutes(vv); nn > 0 {
							return nn
						}
					}
				}
			}
			// hours + minutes (e.g. {"hours": 3, "minutes": 45})
			hours, mins := 0, 0
			if h, ok := x["hours"]; ok {
				switch vv := h.(type) {
				case float64:
					hours = int(vv)
				case int:
					hours = vv
				}
			}
			if m, ok := x["minutes"]; ok {
				switch vv := m.(type) {
				case float64:
					mins = int(vv)
				case int:
					mins = vv
				}
			}
			if hours > 0 || mins > 0 {
				return hours*60 + mins
			}
		}
	}
	return 0
}

// parseGF2DurationMinutes parses duration string (e.g. "PT2H20M", "2h 20m", "140") into minutes.
func parseGF2DurationMinutes(s string) int {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0
	}
	// ISO 8601 PT1H30M
	if strings.HasPrefix(s, "PT") {
		var h, m int
		for i := 2; i < len(s); {
			j := i
			for j < len(s) && (s[j] < '0' || s[j] > '9') {
				j++
			}
			if j >= len(s) {
				break
			}
			k := j
			for k < len(s) && s[k] >= '0' && s[k] <= '9' {
				k++
			}
			var num int
			if _, err := fmt.Sscanf(s[j:k], "%d", &num); err != nil {
				i = k
				continue
			}
			if k < len(s) {
				switch s[k] {
				case 'H', 'h':
					h = num
				case 'M', 'm':
					m = num
				}
			}
			i = k + 1
		}
		return h*60 + m
	}
	// "2h 20m" or "2h20m"
	var h, m int
	_, _ = fmt.Sscanf(s, "%dh %dm", &h, &m)
	if h != 0 || m != 0 {
		return h*60 + m
	}
	_, _ = fmt.Sscanf(s, "%dh%dm", &h, &m)
	if h != 0 || m != 0 {
		return h*60 + m
	}
	// "2 hr 20 min" or "2 hours 20 minutes"
	_, _ = fmt.Sscanf(s, "%d hr %d min", &h, &m)
	if h != 0 || m != 0 {
		return h*60 + m
	}
	_, _ = fmt.Sscanf(s, "%d hours %d minutes", &h, &m)
	if h != 0 || m != 0 {
		return h*60 + m
	}
	// "2 hr" (no minutes)
	_, _ = fmt.Sscanf(s, "%d hr", &h)
	if h > 0 {
		return h * 60
	}
	var mins int
	if _, err := fmt.Sscanf(s, "%d", &mins); err == nil && mins >= 0 {
		return mins
	}
	return 0
}
