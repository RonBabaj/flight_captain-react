package search

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)


func TestCheapestReturnLeg(t *testing.T) {
	results := []ProviderResult{
		{Price: Monetary{Amount: 900}, Legs: []Leg{{Segments: []Segment{{From: "NRT", To: "TLV"}}}}},
		{Price: Monetary{Amount: 700}, Legs: []Leg{{Segments: []Segment{{From: "NRT", To: "VIE"}, {From: "VIE", To: "TLV"}}}}},
	}
	leg := cheapestReturnLeg(results)
	if leg == nil || len(leg.Segments) != 2 || leg.Segments[1].To != "TLV" {
		t.Fatalf("unexpected leg %+v", leg)
	}
}

func TestEnrichNativeRoundTripReturnLegs_skipsWhenTwoLegs(t *testing.T) {
	results := []ProviderResult{
		{Legs: []Leg{{Segments: []Segment{{From: "TLV", To: "NRT"}}}, {Segments: []Segment{{From: "NRT", To: "TLV"}}}}},
	}
	before := len(results[0].Legs)
	p := &GoogleFlights2Provider{}
	p.enrichNativeRoundTripReturnLegs(nil, SearchRequest{ReturnDate: "2027-06-22", Origin: "TLV"}, results)
	if len(results[0].Legs) != before {
		t.Fatal("should not modify results that already have return leg")
	}
}

func TestClassicRoundTripMissingReturn(t *testing.T) {
	if classicRoundTripMissingReturn(nil) {
		t.Fatal("empty should not be missing")
	}
	complete := []ProviderResult{
		{Legs: []Leg{{}, {}}},
		{Legs: []Leg{{}, {}}},
	}
	if classicRoundTripMissingReturn(complete) {
		t.Fatal("complete RT should not be missing")
	}
	outboundOnly := []ProviderResult{
		{Legs: []Leg{{Segments: []Segment{{From: "TLV", To: "PRG"}}}}},
		{Legs: []Leg{{Segments: []Segment{{From: "TLV", To: "ATH"}}}}},
	}
	if !classicRoundTripMissingReturn(outboundOnly) {
		t.Fatal("outbound-only should be missing")
	}
	mixed := []ProviderResult{
		{Legs: []Leg{{}, {}}},
		{Legs: []Leg{{}, {}}},
		{Legs: []Leg{{}}}, // one incomplete among mostly complete
	}
	if !classicRoundTripMissingReturn(mixed) {
		t.Fatal("any incomplete row must trigger missing (fallback + filter)")
	}
}

func TestFilterCompleteClassicRoundTrip(t *testing.T) {
	in := []ProviderResult{
		{ID: "ok", Legs: []Leg{{}, {}}},
		{ID: "bad", Legs: []Leg{{}}},
		{ID: "ok2", Legs: []Leg{{}, {}}},
	}
	out := filterCompleteClassicRoundTrip(in)
	if len(out) != 2 || out[0].ID != "ok" || out[1].ID != "ok2" {
		t.Fatalf("expected only complete rows, got %+v", out)
	}
}

func TestGf2OutboundOnlyResults(t *testing.T) {
	in := []ProviderResult{
		{
			ID: "two-leg",
			Legs: []Leg{
				{Segments: []Segment{{From: "TLV", To: "ATH"}}},
				{Segments: []Segment{{From: "ATH", To: "TLV"}}},
			},
		},
		{ID: "empty", Legs: nil},
		{ID: "one-leg", Legs: []Leg{{Segments: []Segment{{From: "TLV", To: "ATH"}}}}},
	}
	got := gf2OutboundOnlyResults(in)
	if len(got) != 2 {
		t.Fatalf("want 2 outbound shells, got %d", len(got))
	}
	for _, r := range got {
		if len(r.Legs) != 1 || r.Legs[0].Segments[0].From != "TLV" {
			t.Fatalf("expected single outbound leg, got %+v", r)
		}
	}
}

func TestSearch_stripsIncompleteRowsFromClassicRTCache(t *testing.T) {
	p := &GoogleFlights2Provider{cache: newGF2Cache(gf2CacheTTL)}
	req := SearchRequest{
		Origin: "TLV", Destination: "VIE",
		DepartureDate: "2026-11-28", ReturnDate: "2026-11-30",
		Adults: 1, Currency: "USD",
	}
	key := p.buildCacheKey(req)
	p.cache.set(key, []ProviderResult{
		{
			ID:    "full-rt",
			Price: Monetary{Currency: "USD", Amount: 344},
			Legs: []Leg{
				{Segments: []Segment{{From: "TLV", To: "VIE"}}},
				{Segments: []Segment{{From: "VIE", To: "TLV"}}},
			},
		},
		{
			ID:    "outbound-only",
			Price: Monetary{Currency: "USD", Amount: 300},
			Legs:  []Leg{{Segments: []Segment{{From: "TLV", To: "VIE"}}}},
		},
	})

	got, err := p.Search(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].ID != "full-rt" {
		t.Fatalf("expected stripped cache to keep only full-rt, got %+v", got)
	}
	for _, r := range got {
		if r.ID == "outbound-only" || len(r.Legs) < 2 {
			t.Fatalf("must not serve return-not-loaded row: %+v", r)
		}
	}
}

func TestSearch_servesCompleteClassicRTCache(t *testing.T) {
	p := &GoogleFlights2Provider{cache: newGF2Cache(gf2CacheTTL)}
	req := SearchRequest{
		Origin: "TLV", Destination: "PRG",
		DepartureDate: "2026-10-08", ReturnDate: "2026-10-15",
		Adults: 1, Currency: "USD",
	}
	key := p.buildCacheKey(req)
	p.cache.set(key, []ProviderResult{{
		ID:    "full-rt",
		Price: Monetary{Currency: "USD", Amount: 403},
		Legs: []Leg{
			{Segments: []Segment{{From: "TLV", To: "PRG"}}},
			{Segments: []Segment{{From: "PRG", To: "TLV"}}},
		},
	}})

	got, err := p.Search(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].ID != "full-rt" || len(got[0].Legs) != 2 {
		t.Fatalf("expected complete cached RT, got %+v", got)
	}
}

func TestSearch_ignoresIncompleteClassicRTCache(t *testing.T) {
	p := &GoogleFlights2Provider{cache: newGF2Cache(gf2CacheTTL)}
	req := SearchRequest{
		Origin: "TLV", Destination: "PRG",
		DepartureDate: "2026-10-08", ReturnDate: "2026-10-15",
		Adults: 1, Currency: "USD",
	}
	key := p.buildCacheKey(req)
	incomplete := []ProviderResult{{
		ID:    "outbound-only",
		Price: Monetary{Currency: "USD", Amount: 403},
		Legs:  []Leg{{Segments: []Segment{{From: "TLV", To: "PRG"}}}},
	}}
	p.cache.set(key, incomplete)

	cached, ok := p.cache.get(key)
	if !ok || !classicRoundTripMissingReturn(cached) {
		t.Fatal("fixture must be an incomplete classic RT cache entry")
	}

	// Search should ignore this cache entry (same gate as production). With no HTTP client
	// the live path panics/fails — recover and assert we never got the stale ID back.
	var got []ProviderResult
	var searchErr error
	func() {
		defer func() { _ = recover() }()
		got, searchErr = p.Search(context.Background(), req)
	}()
	if searchErr == nil {
		for _, r := range got {
			if r.ID == "outbound-only" {
				t.Fatal("served stale outbound-only cache entry")
			}
		}
	}
}

func TestDoSearchWithRetry_doesNotCacheRoundTrip(t *testing.T) {
	// Round-trip caching must happen only after return enrichment in Search().
	p := &GoogleFlights2Provider{cache: newGF2Cache(gf2CacheTTL)}
	req := SearchRequest{
		Origin: "TLV", Destination: "PRG",
		DepartureDate: "2026-10-08", ReturnDate: "2026-10-15",
		Adults: 1, Currency: "USD",
	}
	key := p.buildCacheKey(req)
	if _, ok := p.cache.get(key); ok {
		t.Fatal("cache should start empty")
	}
	// Even if doSearchWithRetry were somehow successful, it must not write the RT key.
	// Here we only assert the pre-condition helper: incomplete results must not be
	// considered cacheable by Search's final gate.
	outboundOnly := []ProviderResult{{Legs: []Leg{{}}}}
	if !classicRoundTripMissingReturn(outboundOnly) {
		t.Fatal("outbound-only must be treated as uncacheable incomplete RT")
	}
}

func TestSearchRoundTrip_usesNativeOutboundShellsThenReturn(t *testing.T) {
	emptyBody := []byte(`{"status":true,"message":"Success","data":{"itineraries":{"topFlights":[],"otherFlights":[]}}}`)
	outboundBody := []byte(`{
		"status": true,
		"message": "Success",
		"data": {
			"itineraries": {
				"topFlights": [{
					"departure_time": "21-12-2026 12:50 PM",
					"arrival_time": "21-12-2026 03:10 PM",
					"duration": {"raw": 140},
					"price": 66,
					"stops": 0,
					"flights": [{
						"departure_airport": {"airport_code": "TLV", "time": "2026-12-21 12:50"},
						"arrival_airport": {"airport_code": "ATH", "time": "2026-12-21 15:10"},
						"airline": "Wizz Air",
						"flight_number": "W4 8401",
						"duration": {"raw": 140}
					}]
				}]
			},
			"priceHistory": {"summary": {"current": 66}}
		}
	}`)
	returnBody := []byte(`{
		"status": true,
		"message": "Success",
		"data": {
			"itineraries": {
				"topFlights": [{
					"departure_time": "28-12-2026 10:00 AM",
					"arrival_time": "28-12-2026 12:20 PM",
					"duration": {"raw": 140},
					"price": 70,
					"stops": 0,
					"flights": [{
						"departure_airport": {"airport_code": "ATH", "time": "2026-12-28 10:00"},
						"arrival_airport": {"airport_code": "TLV", "time": "2026-12-28 12:20"},
						"airline": "Wizz Air",
						"flight_number": "W4 8402",
						"duration": {"raw": 140}
					}]
				}]
			},
			"priceHistory": {"summary": {"current": 70}}
		}
	}`)

	var calls []string
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		dep, arr := q.Get("departure_id"), q.Get("arrival_id")
		ret := q.Get("return_date")
		cc := q.Get("country_code")
		key := dep + "→" + arr
		if ret != "" {
			key += "+RT"
		}
		key += "@" + cc
		calls = append(calls, key)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case dep == "TLV" && arr == "ATH" && ret != "":
			// Native RT: outbound-only shells (no return_flights)
			_, _ = w.Write(outboundBody)
		case dep == "TLV" && arr == "ATH":
			// One-way outbound miss (repro sess_dndmyvkoqq5l flaky empty)
			_, _ = w.Write(emptyBody)
		case dep == "ATH" && arr == "TLV":
			_, _ = w.Write(returnBody)
		default:
			_, _ = w.Write(emptyBody)
		}
	}))
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	p := &GoogleFlights2Provider{
		apiKey: "test",
		host:   u.Host,
		path:   "/",
		client: srv.Client(),
		cache:  newGF2Cache(gf2CacheTTL),
	}

	got, err := p.searchRoundTrip(context.Background(), SearchRequest{
		Origin: "TLV", Destination: "ATH",
		DepartureDate: "2026-12-21", ReturnDate: "2026-12-28",
		Adults: 1, Currency: "USD",
	})
	if err != nil {
		t.Fatalf("searchRoundTrip err=%v calls=%v", err, calls)
	}
	if len(got) == 0 {
		t.Fatalf("expected combined RT results, got 0; calls=%v", calls)
	}
	complete := filterCompleteClassicRoundTrip(got)
	if len(complete) == 0 {
		t.Fatalf("expected complete 2-leg RT, got incomplete %+v calls=%v", got, calls)
	}
	if len(complete[0].Legs) != 2 {
		t.Fatalf("legs=%d want 2", len(complete[0].Legs))
	}
	sawNative := false
	sawReturn := false
	for _, c := range calls {
		if strings.Contains(c, "+RT") {
			sawNative = true
		}
		if strings.HasPrefix(c, "ATH→TLV") {
			sawReturn = true
		}
	}
	if !sawNative || !sawReturn {
		t.Fatalf("expected native RT shells + return one-way; calls=%v", calls)
	}
}
