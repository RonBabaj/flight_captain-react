package search

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestItineraryFingerprintStable(t *testing.T) {
	dep := time.Date(2026, 8, 10, 10, 0, 0, 0, time.UTC)
	arr := time.Date(2026, 8, 10, 18, 0, 0, 0, time.UTC)
	a := ProviderResult{
		Price:  Monetary{Currency: "USD", Amount: 100},
		Source: "googleflights2",
		Legs: []Leg{{Segments: []Segment{{
			From: "TLV", To: "HND", DepartureTime: dep, ArrivalTime: arr,
			MarketingCarrier: "LY", FlightNumber: "LY081",
		}}}},
	}
	b := a
	b.Price.Amount = 90
	b.Source = "kiwi"
	if ItineraryFingerprint(a) != ItineraryFingerprint(b) {
		t.Fatal("fingerprint should ignore price/source")
	}
}

func TestDedupeKeepsCheaper(t *testing.T) {
	dep := time.Date(2026, 8, 10, 10, 0, 0, 0, time.UTC)
	arr := time.Date(2026, 8, 10, 18, 0, 0, 0, time.UTC)
	legs := []Leg{{Segments: []Segment{{
		From: "TLV", To: "HND", DepartureTime: dep, ArrivalTime: arr,
		MarketingCarrier: "LY", FlightNumber: "LY081",
	}}}}
	in := []ProviderResult{
		{ID: "a", Price: Monetary{Currency: "USD", Amount: 400}, Source: "googleflights2", Legs: legs},
		{ID: "b", Price: Monetary{Currency: "USD", Amount: 350}, Source: "kiwi", Legs: legs, SelfTransfer: true},
	}
	out := DedupeProviderResults(in)
	if len(out) != 1 {
		t.Fatalf("len=%d", len(out))
	}
	if out[0].Price.Amount != 350 {
		t.Fatalf("expected cheaper kiwi price, got %.0f", out[0].Price.Amount)
	}
	if !out[0].SelfTransfer {
		t.Fatal("self-transfer flag should survive merge")
	}
}

func TestParseOtaOffersSolidcodeShape(t *testing.T) {
	item := map[string]interface{}{
		"originCode":      "PRG",
		"destinationCode": "JFK",
		"price":           612.0,
		"currency":        "USD",
		"durationHours":   11.25,
		"selfTransfer":    true,
		"bookingUrl":      "https://www.kiwi.com/en/booking?token=test",
		"segments": []interface{}{
			map[string]interface{}{
				"leg": "outbound", "fromCode": "PRG", "toCode": "LHR",
				"departureTime": "2026-07-15T10:25:00", "arrivalTime": "2026-07-15T11:40:00",
				"airlineCode": "BA", "flightNumber": "BA851", "durationHours": 2.25,
			},
			map[string]interface{}{
				"leg": "outbound", "fromCode": "LHR", "toCode": "JFK",
				"departureTime": "2026-07-15T13:00:00", "arrivalTime": "2026-07-15T16:00:00",
				"airlineCode": "BA", "flightNumber": "BA117", "durationHours": 8.0,
			},
			map[string]interface{}{
				"leg": "inbound", "fromCode": "JFK", "toCode": "PRG",
				"departureTime": "2026-07-22T20:15:00", "arrivalTime": "2026-07-23T10:00:00",
				"airlineCode": "BA", "flightNumber": "BA112", "durationHours": 8.0,
			},
		},
	}
	out := parseOtaOffers([]map[string]interface{}{item}, SearchRequest{Origin: "PRG", Destination: "JFK", Currency: "USD"}, "kiwi")
	if len(out) != 1 {
		t.Fatalf("len=%d", len(out))
	}
	if !out[0].SelfTransfer {
		t.Fatal("expected self-transfer")
	}
	if out[0].Source != "kiwi" {
		t.Fatalf("source=%s", out[0].Source)
	}
	if len(out[0].Legs) != 2 {
		t.Fatalf("legs=%d", len(out[0].Legs))
	}
	if out[0].DeepLink == "" {
		t.Fatal("expected booking url")
	}
}

func TestParseOtaOffers_dropsSkyscannerMetaDeepLink(t *testing.T) {
	item := map[string]interface{}{
		"price":      390.0,
		"currency":   "USD",
		"bookingUrl": "https://www.skyscanner.net/transport/flights/tlv/ber/260401/",
		"segments": []interface{}{
			map[string]interface{}{
				"leg": "outbound", "fromCode": "TLV", "toCode": "BER",
				"departureTime": "2026-04-01T10:00:00", "arrivalTime": "2026-04-01T14:00:00",
				"airlineCode": "LY", "flightNumber": "LY385", "durationHours": 4.0,
			},
		},
	}
	out := parseOtaOffers([]map[string]interface{}{item}, SearchRequest{Origin: "TLV", Destination: "BER", Currency: "USD"}, "skyscanner")
	if len(out) != 1 {
		t.Fatalf("len=%d", len(out))
	}
	if out[0].DeepLink != "" {
		t.Fatalf("meta-search DeepLink must be cleared, got %q", out[0].DeepLink)
	}
	if out[0].ListingURL == "" || !strings.Contains(out[0].ListingURL, "skyscanner") {
		t.Fatalf("ListingURL should preserve meta page for partner-panel resolve, got %q", out[0].ListingURL)
	}
}

func TestParseOtaOffers_keepsSkyscannerTransportDeeplink(t *testing.T) {
	raw := "https://www.skyscanner.net/transport_deeplink/4.0/FR/fr/EUR/air/airli/flights?itinerary=tlv-vie"
	item := map[string]interface{}{
		"price":      279.0,
		"currency":   "USD",
		"bookingUrl": raw,
		"segments": []interface{}{
			map[string]interface{}{
				"leg": "outbound", "fromCode": "TLV", "toCode": "VIE",
				"departureTime": "2027-01-07T13:40:00", "arrivalTime": "2027-01-07T17:25:00",
				"airlineCode": "Austrian", "durationHours": 4.75,
			},
		},
	}
	out := parseOtaOffers([]map[string]interface{}{item}, SearchRequest{Origin: "TLV", Destination: "VIE", Currency: "USD"}, "skyscanner")
	if len(out) != 1 {
		t.Fatalf("len=%d", len(out))
	}
	if out[0].DeepLink != raw {
		t.Fatalf("session deeplink must stay bookable, got %q", out[0].DeepLink)
	}
	if out[0].PrimaryDisplayCarrier != "OS" {
		t.Fatalf("airline from the card must be kept, got %q", out[0].PrimaryDisplayCarrier)
	}
}

func TestParseOtaOffersEmptyAndInvalid(t *testing.T) {
	if got := parseOtaOffers(nil, SearchRequest{}, "kiwi"); len(got) != 0 {
		t.Fatal("nil items")
	}
	if got := parseOtaOffers([]map[string]interface{}{{"price": 0}}, SearchRequest{}, "kiwi"); len(got) != 0 {
		t.Fatal("zero price")
	}
}

func TestDetectSelfTransfer(t *testing.T) {
	if !detectSelfTransfer(map[string]interface{}{"virtualInterlining": true}) {
		t.Fatal("vi")
	}
	if detectSelfTransfer(map[string]interface{}{"price": 10}) {
		t.Fatal("should be false")
	}
}

func TestRegistrySearchAllPartialFailure(t *testing.T) {
	ok := &stubProvider{name: "ok", results: []ProviderResult{{
		ID: "1", Price: Monetary{Currency: "USD", Amount: 100}, Source: "ok",
		Legs: []Leg{{Segments: []Segment{{From: "A", To: "B", MarketingCarrier: "X", FlightNumber: "1"}}}},
	}}}
	bad := &stubProvider{name: "bad", err: context.DeadlineExceeded}
	r := &Registry{providers: []Provider{ok, bad}}
	res := r.SearchAll(context.Background(), SearchRequest{Origin: "A", Destination: "B", DepartureDate: "2026-08-01"})
	if len(res.Results) != 1 {
		t.Fatalf("results=%d", len(res.Results))
	}
	if res.AllFailed() {
		t.Fatal("should not all-fail when one provider succeeds")
	}
}

func TestRegistrySearchAllWithProgress(t *testing.T) {
	slow := &stubProvider{name: "slow", results: []ProviderResult{{
		ID: "1", Price: Monetary{Currency: "USD", Amount: 100}, Source: "slow",
		Legs: []Leg{{Segments: []Segment{{From: "TLV", To: "VIE", MarketingCarrier: "OS", FlightNumber: "OS1"}}}},
	}}}
	fast := &stubProvider{name: "fast", results: []ProviderResult{{
		ID: "2", Price: Monetary{Currency: "USD", Amount: 90}, Source: "fast",
		Legs: []Leg{{Segments: []Segment{{From: "TLV", To: "VIE", MarketingCarrier: "LY", FlightNumber: "LY2"}}}},
	}}}
	r := &Registry{providers: []Provider{slow, fast}}
	var ticks []int
	res := r.SearchAllWithProgress(
		context.Background(),
		SearchRequest{Origin: "A", Destination: "B", DepartureDate: "2026-08-01"},
		func(done, total int, _ []ProviderSearchStats) {
			ticks = append(ticks, done)
			if total != 2 {
				t.Fatalf("total=%d", total)
			}
		},
		nil,
	)
	if len(res.Results) != 2 {
		t.Fatalf("results=%d", len(res.Results))
	}
	if len(ticks) != 2 || ticks[0] != 1 || ticks[1] != 2 {
		t.Fatalf("progress ticks=%v", ticks)
	}
}

func TestRegistrySearchAll_fastOnlySkipsScraper(t *testing.T) {
	gf2 := &stubProvider{name: "googleflights2", results: []ProviderResult{{
		ID: "1", Price: Monetary{Currency: "USD", Amount: 80}, Source: "googleflights2",
		Legs: []Leg{{Segments: []Segment{{From: "TLV", To: "ATH", MarketingCarrier: "A3", FlightNumber: "A3929"}}}},
	}}}
	scraper := &stubProvider{name: "multisite", delay: time.Hour}
	r := &Registry{providers: []Provider{gf2, scraper}}
	done := make(chan MultiSearchResult, 1)
	go func() {
		done <- r.SearchAll(context.Background(), SearchRequest{
			Origin: "TLV", Destination: "ATH", DepartureDate: "2027-01-07", FastOnly: true,
		})
	}()
	select {
	case res := <-done:
		if len(res.Stats) != 1 || res.Stats[0].Provider != "googleflights2" {
			t.Fatalf("stats=%+v", res.Stats)
		}
		if len(res.Results) != 1 {
			t.Fatalf("results=%d", len(res.Results))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("fastOnly search waited on the scraper")
	}
}

func TestRegistrySearchAll_dedupeComparesInRequestedCurrency(t *testing.T) {
	prev := PriceConverter
	PriceConverter = func(amount float64, from, to string) (float64, bool) {
		if from == "EUR" && to == "USD" {
			return amount * 1.2, true
		}
		return 0, false
	}
	defer func() { PriceConverter = prev }()
	leg := []Leg{{Segments: []Segment{{From: "TLV", To: "ATH", MarketingCarrier: "A3", FlightNumber: "A3927",
		DepartureTime: time.Date(2027, 3, 3, 19, 10, 0, 0, time.UTC)}}}}
	gf2 := &stubProvider{name: "googleflights2", results: []ProviderResult{{
		ID: "g", Price: Monetary{Currency: "USD", Amount: 120}, Source: "googleflights2", Legs: leg,
	}}}
	scraped := &stubProvider{name: "multisite", results: []ProviderResult{{
		ID: "s", Price: Monetary{Currency: "EUR", Amount: 107}, Source: "skyscanner", Legs: leg,
	}}}
	r := &Registry{providers: []Provider{gf2, scraped}}
	res := r.SearchAll(context.Background(), SearchRequest{
		Origin: "TLV", Destination: "ATH", DepartureDate: "2027-03-03", Currency: "USD",
	})
	if len(res.Results) != 1 {
		t.Fatalf("results=%d", len(res.Results))
	}
	got := res.Results[0]
	if got.Source != "googleflights2" || got.Price.Currency != "USD" || got.Price.Amount != 120 {
		t.Fatalf("kept %s %.2f %s; €107 is $128.40 so the $120 copy must win", got.Source, got.Price.Amount, got.Price.Currency)
	}
}

func TestRegistrySearchAll_openJawGF2FailNotMaskedByKiwiSkip(t *testing.T) {
	gf2 := &stubProvider{name: "googleflights2", err: fmt.Errorf("no flights found for return SZG→TLV")}
	kiwi := &stubProvider{name: "kiwi", err: ErrProviderSkipped}
	r := &Registry{providers: []Provider{gf2, kiwi}}
	req := SearchRequest{
		Origin: "TLV", Destination: "VIE",
		DepartureDate: "2027-01-07", ReturnDate: "2027-01-14",
		ReturnOrigin: "SZG", ReturnDestination: "TLV",
	}
	res := r.SearchAll(context.Background(), req)
	if len(res.Results) != 0 {
		t.Fatalf("results=%d", len(res.Results))
	}
	if !res.AllFailed() {
		t.Fatal("GF2 failure must not be masked by Kiwi skip")
	}
	msg := res.FailureMessage()
	if !strings.Contains(msg, "SZG") {
		t.Fatalf("expected leg detail in message, got %q", msg)
	}
}

func TestRegistryFailureMessage_transientOutbound(t *testing.T) {
	res := MultiSearchResult{
		Stats: []ProviderSearchStats{{
			Provider: "googleflights2",
			Err:      "outbound search failed: flight search rate limited; try again in a minute",
		}},
	}
	if !res.IsTransientFailure() {
		t.Fatal("expected transient outbound failure")
	}
	msg := res.FailureMessage()
	if strings.Contains(msg, "No flights found for the outbound leg") {
		t.Fatalf("transient failure must not claim no flights, got %q", msg)
	}
	if !strings.Contains(msg, "try again") {
		t.Fatalf("expected retry hint, got %q", msg)
	}
}

func TestOtaScraperProviderSearch(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/search" && r.Method == http.MethodPost {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"sites": []map[string]any{{
					"site": "kiwi",
					"offers": []map[string]any{{
						"originCode": "PRG", "destinationCode": "JFK", "price": 400.0, "currency": "USD",
						"segments": []map[string]any{{
							"leg": "outbound", "fromCode": "PRG", "toCode": "JFK",
							"departureTime": "2026-08-01T10:00:00Z", "arrivalTime": "2026-08-01T18:00:00Z",
							"airlineCode": "BA", "flightNumber": "BA117",
						}},
					}},
				}},
			})
			return
		}
		w.WriteHeader(404)
	}))
	defer srv.Close()

	p := &OtaScraperProvider{
		baseURL: srv.URL,
		sites:   []string{"kiwi"},
		client:  srv.Client(),
		cache:   &otaScraperCache{items: map[string]otaScraperCacheEntry{}},
	}
	out, err := p.Search(context.Background(), SearchRequest{Origin: "PRG", Destination: "JFK", DepartureDate: "2026-08-01"})
	if err != nil {
		t.Fatal(err)
	}
	if len(out) != 1 || out[0].Source != "kiwi" {
		t.Fatalf("got %+v", out)
	}
}

func TestRegistrySearchAll_multisiteSiteStats(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/search" && r.Method == http.MethodPost {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"sites": []map[string]any{
					{
						"site": "kiwi",
						"offers": []map[string]any{{
							"originCode": "TLV", "destinationCode": "VIE", "price": 180.0, "currency": "USD",
							"segments": []map[string]any{{
								"leg": "outbound", "fromCode": "TLV", "toCode": "VIE",
								"departureTime": "2027-01-07T10:00:00Z", "arrivalTime": "2027-01-07T14:00:00Z",
								"airlineCode": "FR", "flightNumber": "FR123",
							}},
						}},
					},
					{
						"site":       "skyscanner",
						"offers":     []map[string]any{},
						"error":      "skyscanner blocked (perimeterx captcha)",
						"durationMs": 1200,
					},
				},
			})
			return
		}
		w.WriteHeader(404)
	}))
	defer srv.Close()

	p := &OtaScraperProvider{
		baseURL: srv.URL,
		sites:   []string{"kiwi", "skyscanner"},
		client:  srv.Client(),
		cache:   &otaScraperCache{items: map[string]otaScraperCacheEntry{}},
	}
	r := &Registry{providers: []Provider{p}}
	res := r.SearchAll(context.Background(), SearchRequest{
		Origin: "TLV", Destination: "VIE", DepartureDate: "2027-01-07", Currency: "USD",
	})
	if len(res.Results) != 1 {
		t.Fatalf("results=%d", len(res.Results))
	}
	if len(res.Stats) != 1 {
		t.Fatalf("stats=%d", len(res.Stats))
	}
	got := res.Stats[0]
	if got.Provider != "multisite" {
		t.Fatalf("provider=%q", got.Provider)
	}
	if len(got.SiteStats) != 2 {
		t.Fatalf("siteStats=%+v", got.SiteStats)
	}
	if got.SiteStats[0].Provider != "kiwi" || got.SiteStats[0].Results != 1 {
		t.Fatalf("kiwi stats=%+v", got.SiteStats[0])
	}
	if got.SiteStats[1].Provider != "skyscanner" || got.SiteStats[1].Err == "" {
		t.Fatalf("skyscanner stats=%+v", got.SiteStats[1])
	}
	if !strings.Contains(got.Note, "kiwi:1") || !strings.Contains(strings.ToLower(got.Note), "skyscanner:0") {
		t.Fatalf("note=%q", got.Note)
	}
}

type stubProvider struct {
	name    string
	results []ProviderResult
	err     error
	delay   time.Duration
}

func (s *stubProvider) Name() string { return s.name }
func (s *stubProvider) Search(ctx context.Context, req SearchRequest) ([]ProviderResult, error) {
	if s.delay > 0 {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(s.delay):
		}
	}
	return s.results, s.err
}
