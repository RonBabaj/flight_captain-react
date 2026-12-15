package search

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// Serial Skyscanner→Kiwi CDP on VPS can approach 10m when proxy + PX recovery run.
	otaScraperHTTPTimeout = 12 * time.Minute
	// Partner-panel resolve is on the Book click path — keep a tighter bound.
	otaPartnerResolveHTTPTimeout = 90 * time.Second
	defaultOtaScraperURL         = "http://flight-scraper:3099"
)

// Process-wide scrape gate so overlapping SearchAll calls cannot flood one Chrome CDP.
var (
	otaScrapeSemOnce sync.Once
	otaScrapeSem     chan struct{}
)

func otaScrapeSemaphore() chan struct{} {
	otaScrapeSemOnce.Do(func() {
		n := 1
		if raw := strings.TrimSpace(os.Getenv("FLIGHT_SCRAPER_MAX_CONCURRENT")); raw != "" {
			if v, err := strconv.Atoi(raw); err == nil && v > 0 {
				n = v
			}
		}
		otaScrapeSem = make(chan struct{}, n)
	})
	return otaScrapeSem
}

// OtaScraperProvider calls the self-hosted multisite flight scraper (Kiwi, Skyscanner, Expedia).
type OtaScraperProvider struct {
	baseURL string
	sites   []string
	token   string
	client  *http.Client
	cache   *otaScraperCache
	lastMu  sync.RWMutex
	lastRun []ProviderSiteStat
	// lastWallClearedGen is the sky-wall-cleared-gen stamp we already invalidated for.
	// Written only on real Hold PASS / clearSkyscannerBlocked — not on wall-set quiet.
	lastWallClearedGen int64
}

type otaScraperCache struct {
	mu    sync.RWMutex
	items map[string]otaScraperCacheEntry
	ttl   time.Duration
}

type otaScraperCacheEntry struct {
	results   []ProviderResult
	siteStats []ProviderSiteStat
	expires   time.Time
}

type otaScraperSearchRequest struct {
	Origin        string   `json:"origin"`
	Destination   string   `json:"destination"`
	DepartureDate string   `json:"departureDate"`
	ReturnDate    string   `json:"returnDate,omitempty"`
	Adults        int      `json:"adults"`
	Children      int      `json:"children"`
	Infants       int      `json:"infants"`
	Currency      string   `json:"currency"`
	CabinClass    string   `json:"cabinClass"`
	CheckedBags   bool     `json:"checkedBags"`
	Sites         []string `json:"sites"`
}

type otaScraperSiteResult struct {
	Site          string                   `json:"site"`
	Offers        []map[string]interface{} `json:"offers"`
	Error         string                   `json:"error,omitempty"`
	DurationMs    int64                    `json:"durationMs,omitempty"`
	Status        string                   `json:"status,omitempty"`
	CacheHit      bool                     `json:"cacheHit,omitempty"`
	Stale         bool                     `json:"stale,omitempty"`
	FetchedAt     int64                    `json:"fetchedAt,omitempty"`
	LastUpdatedAt int64                    `json:"lastUpdatedAt,omitempty"`
	WaitMs        int64                    `json:"waitMs,omitempty"`
	Note          string                   `json:"note,omitempty"`
}

func summarizeMultisiteSites(sites []ProviderSiteStat) string {
	var parts []string
	for _, s := range sites {
		site := strings.ToLower(strings.TrimSpace(s.Provider))
		if site == "" {
			continue
		}
		err := strings.TrimSpace(s.Err)
		status := strings.ToLower(strings.TrimSpace(s.Status))
		if err == "" && s.Results == 0 {
			switch status {
			case "paced", "queued", "quiet", "cold_chrome":
				if s.WaitMs > 0 {
					err = fmt.Sprintf("%s (next update ~%ds)", status, (s.WaitMs+999)/1000)
				} else {
					err = status
				}
			case "cached", "stale":
				err = status
			default:
				err = "no offers"
			}
		}
		if err != "" {
			parts = append(parts, fmt.Sprintf("%s:0 (%s)", site, truncateStr(err, 80)))
		} else if status == "cached" || status == "stale" {
			parts = append(parts, fmt.Sprintf("%s:%d (%s)", site, s.Results, status))
		} else {
			parts = append(parts, fmt.Sprintf("%s:%d", site, s.Results))
		}
	}
	return strings.Join(parts, "; ")
}

func siteStatsFromScrapeResults(sites []otaScraperSiteResult) []ProviderSiteStat {
	out := make([]ProviderSiteStat, 0, len(sites))
	for _, s := range sites {
		lastUpdated := s.LastUpdatedAt
		if lastUpdated == 0 {
			lastUpdated = s.FetchedAt
		}
		out = append(out, ProviderSiteStat{
			Provider:      strings.ToLower(strings.TrimSpace(s.Site)),
			DurationMs:    s.DurationMs,
			Results:       len(s.Offers),
			Err:           strings.TrimSpace(s.Error),
			Status:        strings.ToLower(strings.TrimSpace(s.Status)),
			CacheHit:      s.CacheHit,
			Stale:         s.Stale,
			FetchedAt:     s.FetchedAt,
			LastUpdatedAt: lastUpdated,
			WaitMs:        s.WaitMs,
			Note:          strings.TrimSpace(s.Note),
		})
	}
	return out
}

func (p *OtaScraperProvider) setLastSiteStats(stats []ProviderSiteStat) {
	if p == nil {
		return
	}
	p.lastMu.Lock()
	p.lastRun = append([]ProviderSiteStat(nil), stats...)
	p.lastMu.Unlock()
}

func (p *OtaScraperProvider) LastSiteStats() []ProviderSiteStat {
	if p == nil {
		return nil
	}
	p.lastMu.RLock()
	defer p.lastMu.RUnlock()
	return append([]ProviderSiteStat(nil), p.lastRun...)
}

type otaScraperSearchResponse struct {
	Sites  []otaScraperSiteResult `json:"sites"`
	Errors []string               `json:"errors,omitempty"`
}

// NewOtaScraperProvider returns a provider when FLIGHT_SCRAPER_URL is set (or default docker URL in compose).
func NewOtaScraperProvider() *OtaScraperProvider {
	base := strings.TrimRight(strings.TrimSpace(os.Getenv("FLIGHT_SCRAPER_URL")), "/")
	if base == "" {
		// Allow enabling via explicit provider list without URL only when default docker hostname is intended.
		if !envTruthy(os.Getenv("FLIGHT_SCRAPER_ENABLED")) {
			return nil
		}
		base = defaultOtaScraperURL
	}
	sites := parseOtaScraperSites(os.Getenv("FLIGHT_SCRAPER_SITES"))
	ttl := OtaScraperCacheTTL()
	if ttl <= 0 {
		ttl = kiwiCacheTTL
	}
	c := &otaScraperCache{items: make(map[string]otaScraperCacheEntry), ttl: ttl}
	go func() {
		t := time.NewTicker(2 * time.Minute)
		defer t.Stop()
		for range t.C {
			c.evict()
		}
	}()
	return &OtaScraperProvider{
		baseURL: base,
		sites:   sites,
		token:   strings.TrimSpace(os.Getenv("FLIGHT_SCRAPER_TOKEN")),
		client:  &http.Client{Timeout: otaScraperHTTPTimeout},
		cache:   c,
	}
}

func parseOtaScraperSites(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		// Default: Kiwi MCP (+ World Airfares auto-appended by the scraper when enabled).
		// Skyscanner CDP is opt-in via FLIGHT_SCRAPER_SITES (PX / cold_chrome / deferral cost).
		return []string{"kiwi"}
	}
	var out []string
	seen := map[string]bool{}
	for _, p := range strings.Split(raw, ",") {
		s := strings.ToLower(strings.TrimSpace(p))
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

// worldAirfaresMcpEnabled mirrors the scraper's WORLD_AIRFARES_USE_MCP default-on flag.
func worldAirfaresMcpEnabled() bool {
	v := strings.TrimSpace(os.Getenv("WORLD_AIRFARES_USE_MCP"))
	return v != "0" && !strings.EqualFold(v, "false") && !strings.EqualFold(v, "off")
}

func (p *OtaScraperProvider) Name() string { return "multisite" }

func (p *OtaScraperProvider) ScraperBaseURL() string {
	if p == nil {
		return ""
	}
	return p.baseURL
}

func (p *OtaScraperProvider) ConfiguredSites() []string {
	if p == nil {
		return nil
	}
	out := append([]string(nil), p.sites...)
	// Health / ops should list WA even though the scraper appends it (not FLIGHT_SCRAPER_SITES).
	if worldAirfaresMcpEnabled() {
		hasWA := false
		for _, s := range out {
			if s == "worldairfares" {
				hasWA = true
				break
			}
		}
		if !hasWA {
			out = append(out, "worldairfares")
		}
	}
	return out
}

// Ping checks scraper /health (best-effort).
func (p *OtaScraperProvider) Ping(ctx context.Context) (ok bool, detail string) {
	if p == nil || p.baseURL == "" {
		return false, "not configured"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.baseURL+"/health", nil)
	if err != nil {
		return false, err.Error()
	}
	if p.token != "" {
		req.Header.Set("Authorization", "Bearer "+p.token)
	}
	resp, err := p.client.Do(req)
	if err != nil {
		return false, err.Error()
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 256))
		return false, fmt.Sprintf("status %d %s", resp.StatusCode, truncateStr(string(raw), 120))
	}
	return true, "ok"
}

func (c *otaScraperCache) get(key string) (results []ProviderResult, siteStats []ProviderSiteStat, ok bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	e, found := c.items[key]
	if !found || time.Now().After(e.expires) {
		return nil, nil, false
	}
	stats := append([]ProviderSiteStat(nil), e.siteStats...)
	return e.results, stats, true
}

func (c *otaScraperCache) set(key string, results []ProviderResult, siteStats []ProviderSiteStat) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.items[key] = otaScraperCacheEntry{
		results:   results,
		siteStats: append([]ProviderSiteStat(nil), siteStats...),
		expires:   time.Now().Add(c.ttl),
	}
}

// delete removes a cached route (e.g. after Hold PASS so the next search re-scrapes).
func (c *otaScraperCache) delete(key string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.items, key)
}

// clearAll drops every route — used when Sky wall clears so blocked notes cannot stick.
func (c *otaScraperCache) clearAll() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.items = make(map[string]otaScraperCacheEntry)
}

func (c *otaScraperCache) evict() {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	for k, e := range c.items {
		if now.After(e.expires) {
			delete(c.items, k)
		}
	}
}

func (p *OtaScraperProvider) cacheKey(req SearchRequest) string {
	cabin := req.CabinPreference
	if cabin == "" {
		cabin = req.CabinClass
	}
	sitesKey := strings.Join(p.sites, "+")
	return fmt.Sprintf("ota|%s|%s|%s|%s|%s|%d|%d|%s|%d|%t",
		strings.ToUpper(req.Origin), strings.ToUpper(req.Destination),
		req.DepartureDate, req.ReturnDate, sitesKey,
		req.Adults, req.Children, cabin, req.Infants, req.IncludeCheckedBag)
}

func (p *OtaScraperProvider) Search(ctx context.Context, req SearchRequest) ([]ProviderResult, error) {
	if p == nil {
		return nil, fmt.Errorf("multisite scraper not configured")
	}
	p.maybeInvalidateAfterSkyWallClear()
	// Open-jaw / extra hops: scrape each leg as one-way (same decomposition as GF2)
	// then CombineOneWayBatches — previously we skipped and left DD GF2-only.
	if IsOpenJaw(req) || HasExtraLegs(req) {
		return p.searchDynamicDestination(ctx, req)
	}
	dests := ExpandSearchDestinations(req.Destination)
	if len(dests) == 0 {
		return p.searchSingle(ctx, req, true)
	}
	if len(dests) == 1 {
		req.Destination = dests[0]
		return p.searchSingle(ctx, req, true)
	}
	sem := otaScrapeSemaphore()
	select {
	case sem <- struct{}{}:
		defer func() { <-sem }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	var combined []ProviderResult
	var siteErrs []string
	for _, dest := range dests {
		step := req
		step.Destination = dest
		res, err := p.searchSingle(ctx, step, false)
		if err != nil {
			siteErrs = append(siteErrs, dest+": "+err.Error())
			continue
		}
		combined = append(combined, res...)
	}
	combined = DedupeProviderResults(combined)
	if len(combined) == 0 && len(siteErrs) > 0 {
		return nil, fmt.Errorf("multisite country fan-out: %s", strings.Join(siteErrs, "; "))
	}
	return combined, nil
}

// dynamicDestinationOneWayRequests builds outbound (+ extras) + return one-ways for DD/open-jaw.
func dynamicDestinationOneWayRequests(req SearchRequest) []SearchRequest {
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
	extras := CompleteExtraLegs(req.ExtraLegs)
	out := make([]SearchRequest, 0, 2+len(extras))
	out = append(out, oneWay(req.Origin, req.Destination, req.DepartureDate))
	for _, e := range extras {
		out = append(out, oneWay(e.Origin, e.Destination, e.Date))
	}
	retO, retD := ResolveReturnAirports(req)
	out = append(out, oneWay(retO, retD, req.ReturnDate))
	return out
}

func (p *OtaScraperProvider) searchDynamicDestination(ctx context.Context, req SearchRequest) ([]ProviderResult, error) {
	steps := dynamicDestinationOneWayRequests(req)
	if len(steps) == 0 {
		return nil, fmt.Errorf("multisite: empty dynamic-destination steps")
	}
	retO, retD := ResolveReturnAirports(req)
	log.Printf("[MULTISITE] dynamic-destination scrape legs=%d outbound=%s→%s return=%s→%s",
		len(steps), req.Origin, req.Destination, retO, retD)

	sem := otaScrapeSemaphore()
	select {
	case sem <- struct{}{}:
		defer func() { <-sem }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	batches := make([][]ProviderResult, 0, len(steps))
	for i, step := range steps {
		label := fmt.Sprintf("%s→%s on %s", step.Origin, step.Destination, step.DepartureDate)
		res, err := p.searchSingle(ctx, step, false)
		if err != nil || len(res) == 0 {
			if err != nil {
				return nil, fmt.Errorf("multisite leg %s: %w", label, err)
			}
			return nil, fmt.Errorf("multisite leg %s: no offers", label)
		}
		log.Printf("[MULTISITE] leg %d/%d %s results=%d", i+1, len(steps), label, len(res))
		batches = append(batches, res)
	}
	combined := CombineOneWayBatches(batches, "otaoj")
	log.Printf("[MULTISITE] dynamic-destination combined=%d from %d legs", len(combined), len(batches))
	return combined, nil
}

// searchSingle runs one classic (or one-way) scrape. acquireSem=false when the caller
// already holds the process-wide CDP scrape gate (dynamic-destination multi-leg).
func (p *OtaScraperProvider) searchSingle(ctx context.Context, req SearchRequest, acquireSem bool) ([]ProviderResult, error) {
	key := p.cacheKey(req)
	if cached, stats, ok := p.cache.get(key); ok {
		// Restore the siteStats that were cached with this route. Previously we only
		// returned offers and left lastRun from a later PX failure on another route
		// (sess_dnfb82660fkr MAD cacheHit showed BCN's "skyscanner blocked").
		hitStats := markSiteStatsCacheHit(stats)
		p.setLastSiteStats(hitStats)
		log.Printf("[MULTISITE] cacheHit=true results=%d sites=%d", len(cached), len(hitStats))
		return cached, nil
	}

	if acquireSem {
		sem := otaScrapeSemaphore()
		select {
		case sem <- struct{}{}:
			defer func() { <-sem }()
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}

	body := otaScraperSearchRequest{
		Origin:        strings.ToUpper(strings.TrimSpace(req.Origin)),
		Destination:   strings.ToUpper(strings.TrimSpace(req.Destination)),
		DepartureDate: req.DepartureDate,
		ReturnDate:    req.ReturnDate,
		Adults:        req.Adults,
		Children:      req.Children,
		Infants:       req.Infants,
		Currency:      otaCurrency(req),
		CabinClass:    otaCabin(req),
		CheckedBags:   req.IncludeCheckedBag,
		Sites:         p.sites,
	}
	first, err := p.postScrape(ctx, body)
	if err != nil {
		return nil, err
	}
	parsed := *first
	p.setLastSiteStats(siteStatsFromScrapeResults(parsed.Sites))
	results := flattenOtaScraperResponse(parsed, req)
	for _, s := range parsed.Sites {
		log.Printf("[MULTISITE] site=%s offers=%d durationMs=%d err=%s",
			s.Site, len(s.Offers), s.DurationMs, truncateStr(s.Error, 160))
	}
	log.Printf("[MULTISITE] cacheHit=false results=%d sites=%d", len(results), len(parsed.Sites))

	// Sky governor may return queued/paced/quiet with 0 offers while a background
	// refresh is scheduled. Session COMPLETE used to freeze that snapshot — Ron's
	// long-idle proof then showed sky=0 even though the refresh later wrote a live
	// trace with offers. Wait for the deferral window and re-POST once so the
	// session includes the refreshed Sky payload.
	if waitMs, ok := skyGovernorDeferralWaitMs(parsed.Sites); ok {
		wait := time.Duration(waitMs)*time.Millisecond + 25*time.Second
		if wait < 30*time.Second {
			wait = 30 * time.Second
		}
		if wait > 4*time.Minute {
			wait = 4 * time.Minute
		}
		// Leave headroom for the retry scrape inside the multisite soft deadline.
		if deadline, hasDeadline := ctx.Deadline(); hasDeadline {
			remaining := time.Until(deadline)
			maxWait := remaining - 150*time.Second
			if maxWait < 15*time.Second {
				log.Printf("[MULTISITE] sky deferral skipped — only %s left on soft deadline", remaining.Round(time.Second))
				wait = 0
			} else if wait > maxWait {
				wait = maxWait
			}
		}
		if wait > 0 {
			log.Printf("[MULTISITE] sky governor deferral — waiting %s then retry scrape", wait.Round(time.Second))
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return nil, ctx.Err()
			case <-timer.C:
			}
			retryParsed, retryErr := p.postScrape(ctx, body)
			if retryErr != nil {
				log.Printf("[MULTISITE] sky deferral retry error: %v — keeping first payload", retryErr)
			} else {
				parsed = *retryParsed
				p.setLastSiteStats(siteStatsFromScrapeResults(parsed.Sites))
				results = flattenOtaScraperResponse(parsed, req)
				for _, s := range parsed.Sites {
					log.Printf("[MULTISITE] retry site=%s offers=%d durationMs=%d err=%s status=%s",
						s.Site, len(s.Offers), s.DurationMs, truncateStr(s.Error, 120), s.Status)
				}
				log.Printf("[MULTISITE] deferral retry results=%d sites=%d", len(results), len(parsed.Sites))
			}
		}
	}

	if len(results) == 0 {
		var errs []string
		for _, s := range parsed.Sites {
			if s.Error != "" {
				errs = append(errs, s.Site+": "+s.Error)
			} else if len(s.Offers) == 0 {
				errs = append(errs, s.Site+": no offers parsed")
			}
		}
		if len(errs) > 0 {
			return nil, fmt.Errorf("multisite scraper: no offers (%s)", strings.Join(errs, "; "))
		}
		return nil, fmt.Errorf("multisite scraper: no offers from configured sites")
	}
	stats := siteStatsFromScrapeResults(parsed.Sites)
	// Do not cache kiwi-only (or partial) successes when another configured site timed out /
	// hit PX — that made sess_dn9aimj47mrb look like a live Sky win and blocked UI retests.
	if len(results) > 0 && !otaScrapeHasIncompleteSites(parsed.Sites) {
		p.cache.set(key, results, stats)
	} else if otaScrapeHasIncompleteSites(parsed.Sites) {
		log.Printf("[MULTISITE] skip cache: incomplete site results (will retry sky/kiwi next search)")
		// Drop any older complete entry for this route so a prior success cannot
		// mask a fresh PX/empty until TTL — and so Hold-clear retests always live-scrape.
		if p.cache != nil {
			p.cache.delete(key)
		}
	}
	return results, nil
}

// skyGovernorDeferralWaitMs is the max waitMs among Sky sites that deferred with 0 offers.
func skyGovernorDeferralWaitMs(sites []otaScraperSiteResult) (int64, bool) {
	var maxWait int64
	found := false
	for _, s := range sites {
		site := strings.ToLower(strings.TrimSpace(s.Site))
		if site != "skyscanner" && site != "sky" {
			continue
		}
		if len(s.Offers) > 0 {
			continue
		}
		status := strings.ToLower(strings.TrimSpace(s.Status))
		if status != "paced" && status != "queued" && status != "quiet" && status != "cold_chrome" {
			continue
		}
		found = true
		if s.WaitMs > maxWait {
			maxWait = s.WaitMs
		}
	}
	return maxWait, found
}

// scraperConnRetryAttempts is the total tries for transport blips (compose
// recreate, brief restart). Keep small — search soft deadlines are tight.
const scraperConnRetryAttempts = 3

// isTransientScraperConnErr is true for connection drops to flight-scraper
// (EOF / refused / reset) that often succeed once the container is back.
func isTransientScraperConnErr(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "context canceled") || strings.Contains(msg, "context deadline") {
		return false
	}
	return strings.Contains(msg, "connection refused") ||
		strings.Contains(msg, "connection reset") ||
		strings.Contains(msg, "no such host") ||
		strings.Contains(msg, "network is unreachable") ||
		strings.Contains(msg, ": eof") ||
		strings.HasSuffix(msg, "eof") ||
		strings.Contains(msg, "broken pipe") ||
		strings.Contains(msg, "server closed idle connection") ||
		strings.Contains(msg, "connection closed")
}

// postScrape issues /v1/search and returns the parsed body.
// Transient connection errors retry briefly so a ship-time scraper restart
// does not surface as a raw "Post … EOF" chip.
func (p *OtaScraperProvider) postScrape(ctx context.Context, body otaScraperSearchRequest) (*otaScraperSearchResponse, error) {
	payload, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	var lastErr error
	for attempt := 1; attempt <= scraperConnRetryAttempts; attempt++ {
		if attempt > 1 {
			backoff := time.Duration(attempt-1) * 400 * time.Millisecond
			timer := time.NewTimer(backoff)
			select {
			case <-ctx.Done():
				timer.Stop()
				return nil, ctx.Err()
			case <-timer.C:
			}
			log.Printf("[MULTISITE] scraper connection retry %d/%d after: %v", attempt, scraperConnRetryAttempts, lastErr)
		}
		httpReq, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, p.baseURL+"/v1/search", bytes.NewReader(payload))
		if reqErr != nil {
			return nil, reqErr
		}
		httpReq.Header.Set("Content-Type", "application/json")
		if p.token != "" {
			httpReq.Header.Set("Authorization", "Bearer "+p.token)
		}
		resp, doErr := p.client.Do(httpReq)
		if doErr != nil {
			lastErr = doErr
			if isTransientScraperConnErr(doErr) && attempt < scraperConnRetryAttempts {
				continue
			}
			return nil, fmt.Errorf("multisite scraper request: %w", doErr)
		}
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
		resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, fmt.Errorf("multisite scraper status %d: %s", resp.StatusCode, truncateStr(string(raw), 200))
		}
		var parsed otaScraperSearchResponse
		if err := json.Unmarshal(raw, &parsed); err != nil {
			return nil, fmt.Errorf("multisite scraper parse: %w", err)
		}
		return &parsed, nil
	}
	if lastErr != nil {
		return nil, fmt.Errorf("multisite scraper request: %w", lastErr)
	}
	return nil, fmt.Errorf("multisite scraper request: unavailable")
}

// markSiteStatsCacheHit copies stats and marks each as a cache hit for UI notes.
func markSiteStatsCacheHit(stats []ProviderSiteStat) []ProviderSiteStat {
	if len(stats) == 0 {
		return nil
	}
	out := make([]ProviderSiteStat, len(stats))
	copy(out, stats)
	for i := range out {
		out[i].CacheHit = true
		if out[i].Status == "" || out[i].Status == "live" || out[i].Status == "error" {
			if out[i].Results > 0 {
				out[i].Status = "cached"
			}
		}
		out[i].Err = "" // never replay a prior failure string on a successful cached route
		if out[i].Results == 0 && out[i].Status == "cached" {
			out[i].Status = "cached"
		}
	}
	return out
}

// ClearStickySkyFailures drops in-memory lastRun PX/blocked notes and optionally the
// whole route cache. Called when sky-wall-cleared-gen advances (Hold PASS / clear).
func (p *OtaScraperProvider) ClearStickySkyFailures(clearRouteCache bool) {
	if p == nil {
		return
	}
	p.lastMu.Lock()
	cleaned := make([]ProviderSiteStat, 0, len(p.lastRun))
	for _, s := range p.lastRun {
		err := strings.ToLower(s.Err)
		if s.Provider == "skyscanner" && (strings.Contains(err, "perimeterx") ||
			strings.Contains(err, "captcha") ||
			strings.Contains(err, "blocked") ||
			strings.Contains(err, "empty") ||
			strings.Contains(err, "unmatched") ||
			strings.Contains(err, "refused")) {
			continue
		}
		cleaned = append(cleaned, s)
	}
	p.lastRun = cleaned
	p.lastMu.Unlock()
	if clearRouteCache && p.cache != nil {
		p.cache.clearAll()
		log.Printf("[MULTISITE] cleared route cache after Sky wall clear")
	}
}

func skyWallClearedGenPath() string {
	if v := strings.TrimSpace(os.Getenv("SCRAPER_SKY_WALL_CLEARED_GEN")); v != "" {
		return v
	}
	if v := strings.TrimSpace(os.Getenv("FLIGHT_SKY_WALL_CLEARED_GEN")); v != "" {
		return v
	}
	return "/var/lib/flight-scraper/sky-wall-cleared-gen"
}

// maybeInvalidateAfterSkyWallClear watches sky-wall-cleared-gen (Hold PASS /
// clearSkyscannerBlocked only). Wall-set / exhaust quiet must NOT wipe the route
// cache — that was wiping good MAD entries whenever a background refresh hit PX.
func (p *OtaScraperProvider) maybeInvalidateAfterSkyWallClear() {
	if p == nil {
		return
	}
	raw, err := os.ReadFile(skyWallClearedGenPath())
	if err != nil {
		return
	}
	gen, err := strconv.ParseInt(strings.TrimSpace(string(raw)), 10, 64)
	if err != nil || gen <= 0 {
		return
	}
	p.lastMu.Lock()
	prev := p.lastWallClearedGen
	if gen <= prev {
		p.lastMu.Unlock()
		return
	}
	p.lastWallClearedGen = gen
	p.lastMu.Unlock()
	log.Printf("[MULTISITE] sky wall-cleared-gen=%d — invalidate sticky Sky failures", gen)
	p.ClearStickySkyFailures(true)
}

// otaScrapeHasIncompleteSites is true when any site returned a retriable failure with 0 offers.
func otaScrapeHasIncompleteSites(sites []otaScraperSiteResult) bool {
	for _, s := range sites {
		if len(s.Offers) > 0 {
			continue
		}
		status := strings.ToLower(strings.TrimSpace(s.Status))
		// Governor deferral is intentional — not a scrape failure. Skip caching the
		// combined kiwi+sky payload so the next search can retry Sky, but do not
		// treat paced/queued/quiet as PX/timeout incomplete for error aggregation.
		if status == "paced" || status == "queued" || status == "quiet" || status == "cold_chrome" {
			return true
		}
		err := strings.ToLower(strings.TrimSpace(s.Error))
		if err == "" {
			continue
		}
		if strings.Contains(err, "budget exceeded") ||
			strings.Contains(err, "timeout") ||
			strings.Contains(err, "timed out") ||
			strings.Contains(err, "perimeterx") ||
			strings.Contains(err, "captcha") ||
			strings.Contains(err, "blocked") ||
			strings.Contains(err, "empty") ||
			strings.Contains(err, "unmatched") ||
			strings.Contains(err, "refused") ||
			strings.Contains(err, "no skyscanner offers") ||
			strings.Contains(err, "econnreset") ||
			strings.Contains(err, "navigation") {
			return true
		}
	}
	return false
}

func otaCurrency(req SearchRequest) string {
	c := strings.ToUpper(strings.TrimSpace(req.Currency))
	if c == "" {
		return "USD"
	}
	return c
}

func otaCabin(req SearchRequest) string {
	c := strings.ToUpper(strings.TrimSpace(req.CabinPreference))
	if c == "" {
		c = strings.ToUpper(strings.TrimSpace(req.CabinClass))
	}
	if c == "" {
		return "ECONOMY"
	}
	return c
}

func flattenOtaScraperResponse(resp otaScraperSearchResponse, req SearchRequest) []ProviderResult {
	var out []ProviderResult
	for _, site := range resp.Sites {
		if len(site.Offers) == 0 {
			continue
		}
		siteName := strings.ToLower(strings.TrimSpace(site.Site))
		if siteName == "" {
			siteName = "ota"
		}
		part := parseOtaOffers(site.Offers, req, siteName)
		out = append(out, part...)
	}
	// Classic RT: drop outbound-only shells (UI shows "return not loaded").
	if strings.TrimSpace(req.ReturnDate) != "" && !IsOpenJaw(req) && !HasExtraLegs(req) {
		filtered := out[:0]
		dropped := 0
		for _, pr := range out {
			if len(pr.Legs) < 2 {
				dropped++
				continue
			}
			filtered = append(filtered, pr)
		}
		if dropped > 0 {
			log.Printf("[MULTISITE] dropped %d outbound-only RT offers (missing return leg)", dropped)
		}
		out = filtered
	}
	return out
}

// OtaPartnerResolveRequest asks the scraper to open an OTA booking panel and
// extract seller checkout URLs (GF2 getBookingDetails analogue).
type OtaPartnerResolveRequest struct {
	Site          string                   `json:"site"`
	Origin        string                   `json:"origin"`
	Destination   string                   `json:"destination"`
	DepartureDate string                   `json:"departureDate"`
	ReturnDate    string                   `json:"returnDate,omitempty"`
	Adults        int                      `json:"adults"`
	Children      int                      `json:"children"`
	Infants       int                      `json:"infants"`
	Currency      string                   `json:"currency"`
	CabinClass    string                   `json:"cabinClass"`
	Price         float64                  `json:"price,omitempty"`
	ListingURL    string                   `json:"listingUrl,omitempty"`
	Segments      []map[string]interface{} `json:"segments,omitempty"`
	OutDepHm      string                   `json:"outDepHm,omitempty"`
	InDepHm       string                   `json:"inDepHm,omitempty"`
}

// OtaResolvedPartner is one seller checkout URL from an OTA booking panel.
type OtaResolvedPartner struct {
	URL      string  `json:"url"`
	Provider string  `json:"provider,omitempty"`
	Price    float64 `json:"price,omitempty"`
}

type otaPartnerResolveResponse struct {
	Site      string               `json:"site"`
	Partners  []OtaResolvedPartner `json:"partners"`
	Error     string               `json:"error,omitempty"`
	DurationMs int64               `json:"durationMs,omitempty"`
}

// ResolvePartners opens the OTA booking panel for a scraped itinerary and returns
// partner checkout URLs (same role as GF2 booking_token → getBookingURL).
func (p *OtaScraperProvider) ResolvePartners(ctx context.Context, req OtaPartnerResolveRequest) ([]OtaResolvedPartner, error) {
	if p == nil {
		return nil, fmt.Errorf("multisite scraper not configured")
	}
	site := strings.ToLower(strings.TrimSpace(req.Site))
	if site != "skyscanner" && site != "kiwi" {
		return nil, fmt.Errorf("unsupported OTA site %q", req.Site)
	}
	req.Site = site
	if req.Adults < 1 {
		req.Adults = 1
	}
	if req.Currency == "" {
		req.Currency = "USD"
	}
	if req.CabinClass == "" {
		req.CabinClass = "ECONOMY"
	}

	sem := otaScrapeSemaphore()
	select {
	case sem <- struct{}{}:
		defer func() { <-sem }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	payload, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	resolveCtx, cancel := context.WithTimeout(ctx, otaPartnerResolveHTTPTimeout)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(resolveCtx, http.MethodPost, p.baseURL+"/v1/resolve-partners", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	if p.token != "" {
		httpReq.Header.Set("Authorization", "Bearer "+p.token)
	}
	client := p.client
	if client == nil || client.Timeout > otaPartnerResolveHTTPTimeout {
		client = &http.Client{Timeout: otaPartnerResolveHTTPTimeout}
	}
	resp, err := client.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("ota resolve-partners request: %w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("ota resolve-partners status %d: %s", resp.StatusCode, truncateStr(string(raw), 200))
	}
	var parsed otaPartnerResolveResponse
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("ota resolve-partners parse: %w", err)
	}
	var out []OtaResolvedPartner
	for _, partner := range parsed.Partners {
		u := strings.TrimSpace(partner.URL)
		if u == "" {
			continue
		}
		// Seller checkout OR a Skyscanner transport_deeplink with itinerary
		// (Continue opens that redirect into the booking stage).
		if !isLikelyPartnerCheckoutURL(u) && !IsValidSkyscannerDeeplink(u) {
			continue
		}
		out = append(out, OtaResolvedPartner{
			URL:      u,
			Provider: firstNonEmpty(strings.TrimSpace(partner.Provider), providerFromURL(u)),
			Price:    partner.Price,
		})
	}
	if len(out) == 0 {
		if parsed.Error != "" {
			return nil, fmt.Errorf("ota resolve-partners: %s", parsed.Error)
		}
		return nil, fmt.Errorf("ota resolve-partners: no partner checkouts")
	}
	log.Printf("[MULTISITE] resolve-partners site=%s partners=%d durationMs=%d", site, len(out), parsed.DurationMs)
	return out, nil
}
