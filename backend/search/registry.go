package search

import (
	"context"
	"errors"
	"log"
	"os"
	"strings"
	"sync"
	"time"
)

// ErrProviderSkipped marks providers that intentionally did not run for this request.
// SearchAll ignores these when deciding whether the overall search failed.
var ErrProviderSkipped = errors.New("provider skipped for this itinerary type")

// Registry holds enabled flight providers and runs multi-provider search.
type Registry struct {
	providers []Provider
}

// NewRegistryFromEnv builds providers based on FLIGHT_PROVIDERS and credentials.
// Default when unset: googleflights2 (preserves current production behavior).
// Examples:
//
//	FLIGHT_PROVIDERS=googleflights2
//	FLIGHT_PROVIDERS=multisite
//	FLIGHT_PROVIDERS=googleflights2,multisite
func NewRegistryFromEnv() *Registry {
	names := parseProviderNames(os.Getenv("FLIGHT_PROVIDERS"))
	if len(names) == 0 {
		names = []string{"googleflights2"}
	}
	names = FilterProviderNamesForBudget(names)
	if len(names) == 0 {
		log.Printf("[BUDGET] all providers filtered — falling back to googleflights2 only")
		names = []string{"googleflights2"}
	}
	var providers []Provider
	for _, name := range names {
		switch name {
		case "googleflights2", "gf2", "google":
			if p := NewGoogleFlights2Provider(); p != nil {
				providers = append(providers, p)
				log.Printf("[PROVIDERS] enabled: googleflights2")
			} else {
				log.Printf("[PROVIDERS] skipped googleflights2 (not configured)")
			}
		case "multisite", "ota", "metascraper", "kiwi", "kiwi_scraper":
			// Legacy env aliases (kiwi/kiwi_scraper) map to the same CDP multisite provider.
			if p := NewOtaScraperProvider(); p != nil {
				providers = append(providers, p)
				log.Printf("[PROVIDERS] enabled: multisite (sites=%v url=%s)", p.ConfiguredSites(), p.ScraperBaseURL())
			} else {
				log.Printf("[PROVIDERS] skipped multisite (set FLIGHT_SCRAPER_URL or FLIGHT_SCRAPER_ENABLED=1)")
			}
		default:
			log.Printf("[PROVIDERS] unknown provider %q (ignored)", name)
		}
	}
	return &Registry{providers: providers}
}

func parseProviderNames(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	var out []string
	seen := map[string]bool{}
	for _, p := range parts {
		n := strings.ToLower(strings.TrimSpace(p))
		if n == "" || seen[n] {
			continue
		}
		seen[n] = true
		out = append(out, n)
	}
	return out
}

// Names returns enabled provider names.
func (r *Registry) Names() []string {
	if r == nil {
		return nil
	}
	var names []string
	for _, p := range r.providers {
		names = append(names, p.Name())
	}
	return names
}

// HasAny reports whether at least one provider is configured.
func (r *Registry) HasAny() bool {
	return r != nil && len(r.providers) > 0
}

// ProviderCount returns how many providers will run in SearchAll.
func (r *Registry) ProviderCount() int {
	if r == nil {
		return 0
	}
	return len(r.providers)
}

// SearchProgressFunc is called as each provider finishes (and once when all are done).
// done/total are 1-based completion counts; stats is a snapshot of finished providers so far.
type SearchProgressFunc func(done, total int, stats []ProviderSearchStats)

// SearchPartialFunc is optional. It fires after each provider completes while others still run,
// with merged/deduped results from finished providers only (suitable for PARTIAL session drip).
type SearchPartialFunc func(done, total int, partial MultiSearchResult)

// MergeProviderResultsForPublish normalizes raw provider rows for a client-visible snapshot.
func MergeProviderResultsForPublish(accumulated []ProviderResult, req SearchRequest) []ProviderResult {
	if len(accumulated) == 0 {
		return nil
	}
	results := append([]ProviderResult(nil), accumulated...)
	convertResultsToCurrency(results, req.Currency)
	results = AttachCanonicalIdentityAll(results)
	results = DedupeProviderResults(results)
	return results
}

// Get returns a provider by name, or nil.
func (r *Registry) Get(name string) Provider {
	if r == nil {
		return nil
	}
	name = strings.ToLower(strings.TrimSpace(name))
	for _, p := range r.providers {
		if strings.EqualFold(p.Name(), name) {
			return p
		}
	}
	return nil
}

// GoogleFlights2 returns the GF2 provider if enabled (for deals/explore paths that still call it directly).
func (r *Registry) GoogleFlights2() *GoogleFlights2Provider {
	p := r.Get("googleflights2")
	if p == nil {
		return nil
	}
	gf, _ := p.(*GoogleFlights2Provider)
	return gf
}

// OtaScraper returns the multisite scraper provider if enabled (partner-panel resolve).
func (r *Registry) OtaScraper() *OtaScraperProvider {
	p := r.Get("multisite")
	if p == nil {
		return nil
	}
	ota, _ := p.(*OtaScraperProvider)
	return ota
}

func isFastProvider(name string) bool {
	return strings.EqualFold(name, "googleflights2")
}

func multisiteSoftTimeout() time.Duration {
	// Safety cap for hung CDP scrapes. Serial Skyscanner→Kiwi on VPS often needs 6–10 minutes behind proxy.
	soft := 360 * time.Second
	if raw := strings.TrimSpace(os.Getenv("FLIGHT_SCRAPER_SOFT_TIMEOUT_SEC")); raw != "" {
		if sec, err := time.ParseDuration(raw + "s"); err == nil && sec > 0 {
			soft = sec
		}
	}
	return soft
}

// multisiteSoftTimeoutFor stretches the soft deadline when dynamic destinations
// scrape multiple one-way legs (outbound + extras + return) under one Search call.
func multisiteSoftTimeoutFor(req SearchRequest) time.Duration {
	soft := multisiteSoftTimeout()
	// Serial Kiwi→Skyscanner on one Chrome needs ~2× the per-site budget or Skyscanner never runs.
	if envTruthy(os.Getenv("FLIGHT_SCRAPER_SERIAL_SITES")) || envTruthy(os.Getenv("SCRAPER_SERIAL_SITES")) {
		soft = soft * 2
		const serialCap = 12 * time.Minute
		if soft > serialCap {
			soft = serialCap
		}
	}
	if !IsOpenJaw(req) && !HasExtraLegs(req) {
		return soft
	}
	legs := 2 + len(CompleteExtraLegs(req.ExtraLegs))
	if legs < 2 {
		legs = 2
	}
	scaled := time.Duration(legs) * soft
	// Sequential one-way scrapes for DD/open-jaw need room for each leg; the old
	// 4m clamp starved later legs and left the UI PENDING until the client gave up.
	const maxSoft = 12 * time.Minute
	if scaled > maxSoft {
		return maxSoft
	}
	return scaled
}

// SearchAll queries every enabled provider in parallel, merges results, and never fails the whole
// search solely because one provider failed (unless all fail with zero results).
func (r *Registry) SearchAll(ctx context.Context, req SearchRequest) MultiSearchResult {
	return r.SearchAllWithProgress(ctx, req, nil, nil)
}

// SearchAllWithProgress is SearchAll plus optional per-provider completion callbacks.
func (r *Registry) SearchAllWithProgress(
	ctx context.Context,
	req SearchRequest,
	onProgress SearchProgressFunc,
	onPartial SearchPartialFunc,
) MultiSearchResult {
	out := MultiSearchResult{}
	if r == nil || len(r.providers) == 0 {
		return out
	}
	providers := r.providers
	if req.FastOnly {
		providers = nil
		for _, p := range r.providers {
			if isFastProvider(p.Name()) {
				providers = append(providers, p)
			}
		}
		if len(providers) == 0 {
			return out
		}
	}
	total := len(providers)
	type part struct {
		stats   ProviderSearchStats
		results []ProviderResult
	}
	ch := make(chan part, total)
	var wg sync.WaitGroup
	for _, p := range providers {
		wg.Add(1)
		go func(p Provider) {
			defer wg.Done()
			if isFastProvider(p.Name()) && total > 1 {
				if delay := UnifiedSearchFastProviderDelay(); delay > 0 {
					timer := time.NewTimer(delay)
					select {
					case <-ctx.Done():
						timer.Stop()
						return
					case <-timer.C:
					}
				}
			}
			start := time.Now()
			st := ProviderSearchStats{Provider: p.Name()}
			pctx := ctx
			var cancel context.CancelFunc
			if !isFastProvider(p.Name()) {
				soft := 20 * time.Second
				if strings.EqualFold(p.Name(), "multisite") {
					soft = multisiteSoftTimeoutFor(req)
				}
				// Detach from parent cancel so a short-lived HTTP create (PENDING ack)
				// does not kill the background unified SearchAll scrape.
				pctx, cancel = context.WithTimeout(context.WithoutCancel(ctx), soft)
				defer cancel()
			}
			results, err := p.Search(pctx, req)
			st.DurationMs = time.Since(start).Milliseconds()
			st.Results = len(results)
			if err != nil {
				st.Err = err.Error()
				st.Skipped = errors.Is(err, ErrProviderSkipped)
				log.Printf("[SEARCH] provider=%s failed durationMs=%d err=%v", p.Name(), st.DurationMs, err)
			} else {
				if st.Results == 0 && strings.EqualFold(p.Name(), "googleflights2") {
					st.Note = "gf2_empty_upstream"
				}
				if strings.EqualFold(p.Name(), "multisite") {
					if ms, ok := p.(*OtaScraperProvider); ok {
						st.SiteStats = ms.LastSiteStats()
						for _, ss := range st.SiteStats {
							if ss.CacheHit {
								st.CacheHit = true
								break
							}
						}
						if note := summarizeMultisiteSites(st.SiteStats); note != "" {
							st.Note = note
						}
					}
				}
				log.Printf("[SEARCH] provider=%s ok durationMs=%d results=%d", p.Name(), st.DurationMs, st.Results)
			}
			ch <- part{stats: st, results: results}
		}(p)
	}
	go func() {
		wg.Wait()
		close(ch)
	}()
	for p := range ch {
		out.Stats = append(out.Stats, p.stats)
		out.Results = append(out.Results, p.results...)
		done := len(out.Stats)
		snap := append([]ProviderSearchStats(nil), out.Stats...)
		if onProgress != nil {
			onProgress(done, total, snap)
		}
		if onPartial != nil && total > 1 && done < total {
			merged := MergeProviderResultsForPublish(out.Results, req)
			if len(merged) > 0 {
				onPartial(done, total, MultiSearchResult{Results: merged, Stats: snap})
			}
		}
	}
	out.Results = MergeProviderResultsForPublish(out.Results, req)
	return out
}

// PriceConverter converts an amount between ISO currencies using live rates; set by the API.
// ok=false when a rate is unknown.
var PriceConverter func(amount float64, from, to string) (converted float64, ok bool)

// Scraped sites price in their own market currency (EUR from the VPS); dedupe keeps the
// cheapest copy by raw amount, so every result must be in the requested currency first.
func convertResultsToCurrency(results []ProviderResult, currency string) {
	target := strings.ToUpper(strings.TrimSpace(currency))
	if target == "" || PriceConverter == nil {
		return
	}
	for i := range results {
		p := &results[i].Price
		from := strings.ToUpper(strings.TrimSpace(p.Currency))
		if from == "" || from == target || p.Amount <= 0 {
			continue
		}
		converted, ok := PriceConverter(p.Amount, from, target)
		if !ok || converted <= 0 {
			continue
		}
		ratio := converted / p.Amount
		p.Amount = converted
		p.Currency = target
		for j := range results[i].LegPrices {
			results[i].LegPrices[j] *= ratio
		}
	}
}

// AllFailed returns true when every provider that actually ran reported an error and there are no results.
func (m MultiSearchResult) AllFailed() bool {
	if len(m.Results) > 0 {
		return false
	}
	if len(m.Stats) == 0 {
		return true
	}
	attempted := 0
	failed := 0
	for _, s := range m.Stats {
		if isSkippedProviderErr(s) {
			continue
		}
		attempted++
		if s.Err != "" {
			failed++
		}
	}
	if attempted == 0 {
		return true
	}
	return failed == attempted
}

func isSkippedProviderErr(s ProviderSearchStats) bool {
	return s.Skipped
}

// IsTransientFailure reports whether all provider errors look retryable (rate limit, timeout, gateway).
func (m MultiSearchResult) IsTransientFailure() bool {
	if len(m.Results) > 0 {
		return false
	}
	attempted := 0
	transient := 0
	for _, s := range m.Stats {
		if s.Err == "" || isSkippedProviderErr(s) {
			continue
		}
		attempted++
		if IsTransientSearchErrMsg(s.Err) {
			transient++
		}
	}
	if attempted == 0 {
		return true
	}
	return transient == attempted
}

// IsTransientSearchErrMsg classifies provider error strings that often succeed on retry.
func IsTransientSearchErrMsg(errMsg string) bool {
	if errMsg == "" {
		return false
	}
	msg := strings.ToLower(errMsg)
	if strings.Contains(msg, "rate limit") ||
		strings.Contains(msg, "try again") ||
		strings.Contains(msg, "timed out") ||
		strings.Contains(msg, "timeout") ||
		strings.Contains(msg, "gateway") ||
		strings.Contains(msg, "temporarily unavailable") ||
		strings.Contains(msg, "status 5") {
		return true
	}
	// Scraper container restart / compose recreate during ship.
	if strings.Contains(msg, "connection refused") ||
		strings.Contains(msg, "connection reset") ||
		strings.Contains(msg, ": eof") ||
		strings.HasSuffix(msg, "eof") ||
		strings.Contains(msg, "broken pipe") ||
		strings.Contains(msg, "restarting") {
		return true
	}
	// Empty or blipped GF2 leg responses during open-jaw combine — not a true "no flights" outcome.
	if strings.Contains(msg, "outbound search failed") {
		return true
	}
	return false
}

// FailureMessage returns a user-facing error when SearchAll produced no results.
func (m MultiSearchResult) FailureMessage() string {
	if m.IsTransientFailure() {
		return "Flight search is temporarily unavailable. Please try again."
	}
	for _, s := range m.Stats {
		if s.Err == "" || isSkippedProviderErr(s) {
			continue
		}
		if strings.Contains(s.Err, "no flights found for") {
			return s.Err
		}
		if strings.Contains(s.Err, "outbound search failed") {
			return "No flights found for the outbound leg. Try different dates or airports."
		}
		if strings.Contains(s.Err, "rate limited") {
			return "Flight search is temporarily rate limited. Please try again in a minute."
		}
	}
	for _, s := range m.Stats {
		if s.Err != "" && !isSkippedProviderErr(s) {
			return SanitizeProviderErrorForUser(s.Err)
		}
	}
	return "Flight search is temporarily unavailable. Please try again."
}

// SanitizeProviderErrorForUser maps billing/auth failures to messages safe for end users.
func SanitizeProviderErrorForUser(errMsg string) string {
	if errMsg == "" {
		return "Flight search is temporarily unavailable. Please try again."
	}
	lower := strings.ToLower(errMsg)
	if strings.Contains(lower, "status 403") ||
		strings.Contains(lower, "forbidden") && strings.Contains(lower, "rapid") ||
		strings.Contains(lower, "subscription") && strings.Contains(lower, "rapid") {
		return "Flight search is unavailable right now (provider access). The site operator needs to renew the flight API subscription."
	}
	if strings.Contains(lower, "payment required") {
		return "Extra flight sources are paused (usage limits). Try again later or use a simpler route."
	}
	// Never surface raw Go net/http transport strings (Post "http://…": EOF).
	if strings.Contains(lower, "multisite scraper request") ||
		strings.Contains(lower, "connection refused") ||
		strings.Contains(lower, "connection reset") ||
		strings.Contains(lower, ": eof") ||
		strings.HasSuffix(lower, "eof") ||
		strings.Contains(lower, "broken pipe") ||
		(strings.Contains(lower, "post \"") && strings.Contains(lower, "flight-scraper")) {
		return "Kiwi and World Airfares are restarting. Please try again in a moment."
	}
	return errMsg
}
