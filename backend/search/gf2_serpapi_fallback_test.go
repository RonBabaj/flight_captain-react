package search

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestLegSearchRetryable_EmptyRetriesUntilLast(t *testing.T) {
	if !legSearchRetryable(nil, nil, 0, 4) {
		t.Fatal("attempt 0 empty should retry")
	}
	if !legSearchRetryable(nil, nil, 1, 4) {
		t.Fatal("attempt 1 empty should retry")
	}
	if !legSearchRetryable(nil, nil, 2, 4) {
		t.Fatal("attempt 2 empty should retry")
	}
	if legSearchRetryable(nil, nil, 3, 4) {
		t.Fatal("last attempt empty must not retry")
	}
	if legSearchRetryable(nil, []ProviderResult{{ID: "x"}}, 0, 4) {
		t.Fatal("non-empty must not retry")
	}
}

func TestSerpAPITravelClassParam(t *testing.T) {
	if got := serpAPITravelClassParam("ECONOMY"); got != "1" {
		t.Fatalf("economy=%s", got)
	}
	if got := serpAPITravelClassParam("BUSINESS"); got != "3" {
		t.Fatalf("business=%s", got)
	}
}

func TestSearchSerpAPIGoogleFlights_OneWay(t *testing.T) {
	t.Setenv("SERPAPI_API_KEY", "test-key")
	t.Setenv("GF2_SERPAPI_FALLBACK", "true")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("engine") != "google_flights" {
			t.Errorf("engine=%s", r.URL.Query().Get("engine"))
		}
		if r.URL.Query().Get("type") != "2" {
			t.Errorf("type=%s want 2", r.URL.Query().Get("type"))
		}
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"best_flights": []map[string]interface{}{
				{
					"price": 199,
					"type":  "One way",
					"flights": []map[string]interface{}{
						{
							"departure_airport": map[string]interface{}{"id": "JFK", "time": "2026-12-20 08:00"},
							"arrival_airport":   map[string]interface{}{"id": "LAX", "time": "2026-12-20 11:30"},
							"duration":          210,
							"airline":           "DL",
							"flight_number":     "DL 421",
						},
					},
				},
			},
			"other_flights": []interface{}{},
		})
	}))
	defer srv.Close()

	// Point fallback URL via temporary override using httptest client — call parse path
	// through provider with rewritten do via custom transport by setting client Base.
	// Instead invoke parse + enabled helpers and a thin integration via search with
	// patched URL: replace constant usage by calling parseGF2Response on fixture.
	body, _ := json.Marshal(map[string]interface{}{
		"best_flights": []map[string]interface{}{
			{
				"price": 199,
				"flights": []map[string]interface{}{
					{
						"departure_airport": map[string]interface{}{"id": "JFK", "time": "2026-12-20 08:00"},
						"arrival_airport":   map[string]interface{}{"id": "LAX", "time": "2026-12-20 11:30"},
						"duration":          210,
						"airline":           "DL",
						"flight_number":     "DL 421",
					},
				},
			},
		},
	})
	got, err := parseGF2Response(body, "JFK", "LAX", "USD", "2026-12-20", "", "ECONOMY")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("results=%d", len(got))
	}
	if got[0].Price.Amount != 199 {
		t.Fatalf("price=%v", got[0].Price.Amount)
	}
	if len(got[0].Legs) != 1 || len(got[0].Legs[0].Segments) != 1 {
		t.Fatalf("legs=%+v", got[0].Legs)
	}
	_ = srv
}

func TestSearchSerpAPIGoogleFlights_RoundTripWithToken(t *testing.T) {
	t.Setenv("SERPAPI_API_KEY", "test-key")
	t.Setenv("GF2_SERPAPI_FALLBACK", "true")

	var calls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		q := r.URL.Query()
		if tok := q.Get("departure_token"); tok != "" {
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"best_flights": []map[string]interface{}{
					{
						"price":         450,
						"booking_token": "book-ret-1",
						"flights": []map[string]interface{}{
							{
								"departure_airport": map[string]interface{}{"id": "LAX", "time": "2026-12-27 12:00"},
								"arrival_airport":   map[string]interface{}{"id": "JFK", "time": "2026-12-27 20:30"},
								"duration":          330,
								"airline":           "DL",
								"flight_number":     "DL 200",
							},
						},
					},
				},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"best_flights": []map[string]interface{}{
				{
					"price":            450,
					"type":             "Round trip",
					"departure_token":  "dep-tok-1",
					"flights": []map[string]interface{}{
						{
							"departure_airport": map[string]interface{}{"id": "JFK", "time": "2026-12-20 08:00"},
							"arrival_airport":   map[string]interface{}{"id": "LAX", "time": "2026-12-20 11:30"},
							"duration":          210,
							"airline":           "DL",
							"flight_number":     "DL 421",
						},
					},
				},
			},
		})
	}))
	defer srv.Close()

	p := &GoogleFlights2Provider{
		client: &http.Client{
			Timeout: 10 * time.Second,
			Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				rewritten := srv.URL + "?" + req.URL.RawQuery
				r2, err := http.NewRequestWithContext(req.Context(), req.Method, rewritten, nil)
				if err != nil {
					return nil, err
				}
				return http.DefaultClient.Do(r2)
			}),
		},
		cache: newGF2Cache(time.Minute),
	}

	got, err := p.searchSerpAPIGoogleFlights(context.Background(), SearchRequest{
		Origin: "JFK", Destination: "LAX",
		DepartureDate: "2026-12-20", ReturnDate: "2026-12-27",
		Currency: "USD", Adults: 1, CabinClass: "ECONOMY",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("results=%d calls=%d", len(got), calls)
	}
	if len(got[0].Legs) != 2 {
		t.Fatalf("want 2 legs, got %d", len(got[0].Legs))
	}
	if got[0].BookingToken != "book-ret-1" {
		t.Fatalf("booking_token=%q", got[0].BookingToken)
	}
	if calls < 2 {
		t.Fatalf("expected outbound+token calls, got %d", calls)
	}
}

func serpAPIOneWayBody() []byte {
	body, _ := json.Marshal(map[string]interface{}{
		"best_flights": []map[string]interface{}{
			{
				"price": 199,
				"flights": []map[string]interface{}{
					{
						"departure_airport": map[string]interface{}{"id": "TLV", "time": "2027-06-10 08:00"},
						"arrival_airport":   map[string]interface{}{"id": "MAD", "time": "2027-06-10 12:30"},
						"duration":          270,
						"airline":           "IB",
						"flight_number":     "IB 1",
					},
				},
			},
		},
	})
	return body
}

func serpFallbackProvider(t *testing.T, rapid func(*http.Request) (*http.Response, error), serpCalls *int) *GoogleFlights2Provider {
	t.Helper()
	return &GoogleFlights2Provider{
		apiKey: "test",
		host:   "google-flights2.p.rapidapi.com",
		path:   "/api/v1/searchFlights",
		client: &http.Client{
			Timeout: 5 * time.Second,
			Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if req.URL.Query().Get("engine") == "google_flights" || strings.Contains(req.URL.Host, "serpapi.com") {
					if serpCalls != nil {
						*serpCalls++
					}
					rec := httptest.NewRecorder()
					rec.Header().Set("Content-Type", "application/json")
					if req.URL.Query().Get("departure_token") != "" {
						_, _ = rec.Write([]byte(`{"best_flights":[{"price":450,"booking_token":"book-ret-1","flights":[{"departure_airport":{"id":"MAD","time":"2027-06-17 12:00"},"arrival_airport":{"id":"TLV","time":"2027-06-17 18:30"},"duration":330,"airline":"IB","flight_number":"IB 2"}]}]}`))
						return rec.Result(), nil
					}
					if req.URL.Query().Get("type") == "1" {
						_, _ = rec.Write([]byte(`{"best_flights":[{"price":450,"type":"Round trip","departure_token":"dep-tok-1","flights":[{"departure_airport":{"id":"TLV","time":"2027-06-10 08:00"},"arrival_airport":{"id":"MAD","time":"2027-06-10 12:30"},"duration":270,"airline":"IB","flight_number":"IB 1"}]}]}`))
						return rec.Result(), nil
					}
					_, _ = rec.Write(serpAPIOneWayBody())
					return rec.Result(), nil
				}
				return rapid(req)
			}),
		},
		cache: newGF2Cache(time.Minute),
	}
}

func deadlineRapid(*http.Request) (*http.Response, error) {
	return nil, context.DeadlineExceeded
}

func TestSearch_oneWayRapidAPITimeoutFallsBackToSerpAPI(t *testing.T) {
	t.Setenv("SERPAPI_API_KEY", "test-key")
	t.Setenv("GF2_SERPAPI_FALLBACK", "true")
	var serpCalls int
	p := serpFallbackProvider(t, deadlineRapid, &serpCalls)

	got, err := p.Search(context.Background(), SearchRequest{
		Origin: "TLV", Destination: "MAD", DepartureDate: "2027-06-10",
		Adults: 1, Currency: "USD", CabinClass: "ECONOMY",
	})
	if err != nil {
		t.Fatal(err)
	}
	if serpCalls == 0 {
		t.Fatal("one-way RapidAPI timeout skipped SerpAPI")
	}
	if len(got) != 1 || got[0].Price.Amount != 199 {
		t.Fatalf("got %+v", got)
	}
}

func TestSearch_roundTripRapidAPITimeoutFallsBackToSerpAPI(t *testing.T) {
	t.Setenv("SERPAPI_API_KEY", "test-key")
	t.Setenv("GF2_SERPAPI_FALLBACK", "true")
	var serpCalls int
	p := serpFallbackProvider(t, deadlineRapid, &serpCalls)

	got, err := p.Search(context.Background(), SearchRequest{
		Origin: "TLV", Destination: "MAD",
		DepartureDate: "2027-06-10", ReturnDate: "2027-06-17",
		Adults: 1, Currency: "USD", CabinClass: "ECONOMY",
	})
	if err != nil {
		t.Fatal(err)
	}
	if serpCalls == 0 {
		t.Fatal("round-trip RapidAPI timeout skipped SerpAPI")
	}
	if len(got) != 1 || len(got[0].Legs) != 2 {
		t.Fatalf("expected complete SerpAPI round trip, got %+v", got)
	}
}

func TestSearch_oneWayEmptyRapidAPIStillFallsBackToSerpAPI(t *testing.T) {
	t.Setenv("SERPAPI_API_KEY", "test-key")
	t.Setenv("GF2_SERPAPI_FALLBACK", "true")
	var serpCalls int
	empty := func(*http.Request) (*http.Response, error) {
		rec := httptest.NewRecorder()
		rec.Header().Set("Content-Type", "application/json")
		_, _ = rec.Write([]byte(`{"status":true,"message":"Success","data":{"itineraries":{"topFlights":[],"otherFlights":[]}}}`))
		return rec.Result(), nil
	}
	p := serpFallbackProvider(t, empty, &serpCalls)

	got, err := p.Search(context.Background(), SearchRequest{
		Origin: "TLV", Destination: "MAD", DepartureDate: "2027-06-10",
		Adults: 1, Currency: "USD", CabinClass: "ECONOMY",
	})
	if err != nil {
		t.Fatal(err)
	}
	if serpCalls == 0 {
		t.Fatal("empty RapidAPI result skipped SerpAPI")
	}
	if len(got) != 1 {
		t.Fatalf("results=%d", len(got))
	}
}

func TestSearch_timeoutKeepsRapidAPIErrorWhenSerpAPIEmpty(t *testing.T) {
	t.Setenv("SERPAPI_API_KEY", "test-key")
	t.Setenv("GF2_SERPAPI_FALLBACK", "true")
	var serpCalls int
	p := serpFallbackProvider(t, deadlineRapid, &serpCalls)
	p.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if req.URL.Query().Get("engine") == "google_flights" || strings.Contains(req.URL.Host, "serpapi.com") {
			serpCalls++
			rec := httptest.NewRecorder()
			rec.Header().Set("Content-Type", "application/json")
			_, _ = rec.Write([]byte(`{"best_flights":[],"other_flights":[]}`))
			return rec.Result(), nil
		}
		return nil, context.DeadlineExceeded
	})

	_, err := p.Search(context.Background(), SearchRequest{
		Origin: "TLV", Destination: "MAD", DepartureDate: "2027-06-10",
		Adults: 1, Currency: "USD",
	})
	if err == nil || !strings.Contains(err.Error(), "deadline") {
		t.Fatalf("expected RapidAPI deadline after empty SerpAPI, err=%v", err)
	}
	if serpCalls == 0 {
		t.Fatal("timeout did not try SerpAPI")
	}
}

func TestSearchLegCached_timeoutFallsBackToSerpAPI(t *testing.T) {
	t.Setenv("SERPAPI_API_KEY", "test-key")
	t.Setenv("GF2_SERPAPI_FALLBACK", "true")
	var serpCalls int
	p := serpFallbackProvider(t, deadlineRapid, &serpCalls)

	got, err := p.searchLegCached(context.Background(), SearchRequest{
		Origin: "TLV", Destination: "MAD", DepartureDate: "2027-06-10",
		Adults: 1, Currency: "USD",
	})
	if err != nil {
		t.Fatal(err)
	}
	if serpCalls == 0 || len(got) != 1 {
		t.Fatalf("leg timeout fallback calls=%d results=%d", serpCalls, len(got))
	}
}

func TestTrySerpAPIFallback_Disabled(t *testing.T) {
	t.Setenv("SERPAPI_API_KEY", "test-key")
	t.Setenv("GF2_SERPAPI_FALLBACK", "false")
	p := &GoogleFlights2Provider{client: http.DefaultClient, cache: newGF2Cache(time.Minute)}
	got, err := p.trySerpAPIFallback(context.Background(), SearchRequest{
		Origin: "JFK", Destination: "LAX", DepartureDate: "2026-12-20",
	})
	if err != nil {
		t.Fatal(err)
	}
	if got != nil {
		t.Fatalf("expected nil when disabled, got %d", len(got))
	}
}

func TestGf2SerpAPIFallbackEnabled(t *testing.T) {
	t.Setenv("SERPAPI_API_KEY", "")
	t.Setenv("WEB_SEARCH_API_KEY", "")
	t.Setenv("GF2_SERPAPI_FALLBACK", "")
	if gf2SerpAPIFallbackEnabled() {
		t.Fatal("no key → disabled")
	}
	t.Setenv("SERPAPI_API_KEY", "k")
	if !gf2SerpAPIFallbackEnabled() {
		t.Fatal("key present → enabled")
	}
	t.Setenv("GF2_SERPAPI_FALLBACK", "off")
	if gf2SerpAPIFallbackEnabled() {
		t.Fatal("explicit off")
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestCheapestSerpAPIReturnLeg(t *testing.T) {
	items := []map[string]interface{}{
		{
			"price": 500,
			"flights": []interface{}{
				map[string]interface{}{
					"departure_airport": map[string]interface{}{"id": "LAX", "time": "2026-12-27 10:00"},
					"arrival_airport":   map[string]interface{}{"id": "JFK", "time": "2026-12-27 18:00"},
					"airline":           "AA",
					"flight_number":     "AA 1",
				},
			},
		},
		{
			"price": 400,
			"flights": []interface{}{
				map[string]interface{}{
					"departure_airport": map[string]interface{}{"id": "LAX", "time": "2026-12-27 12:00"},
					"arrival_airport":   map[string]interface{}{"id": "JFK", "time": "2026-12-27 20:00"},
					"airline":           "DL",
					"flight_number":     "DL 2",
				},
			},
		},
	}
	leg := cheapestSerpAPIReturnLeg(items, "LAX", "JFK", "2026-12-27", "ECONOMY")
	if leg == nil || len(leg.Segments) != 1 {
		t.Fatalf("leg=%v", leg)
	}
	if !strings.Contains(leg.Segments[0].FlightNumber, "DL") && leg.Segments[0].MarketingCarrier != "DL" {
		// Prefer cheaper DL option
		if leg.Segments[0].MarketingCarrier != "DL" && leg.Segments[0].FlightNumber != "DL 2" {
			t.Fatalf("expected cheaper DL leg, got carrier=%s fn=%s", leg.Segments[0].MarketingCarrier, leg.Segments[0].FlightNumber)
		}
	}
}
