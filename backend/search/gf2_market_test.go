package search

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestGf2CountryCodeForRequest(t *testing.T) {
	if gf2CountryCodeForRequest(SearchRequest{Origin: "TLV", Destination: "JFK"}) != "IL" {
		t.Fatal("TLV origin expects IL market")
	}
	if gf2CountryCodeForRequest(SearchRequest{Origin: "JFK", Destination: "TLV", Locale: "en"}) != "US" {
		t.Fatal("US origin expects US")
	}
	if gf2CountryCodeForRequest(SearchRequest{Origin: "JFK", Locale: "he"}) != "IL" {
		t.Fatal("he locale expects IL")
	}
}

func TestGf2LanguageCodeForRequest_hebrewUsesEnUS(t *testing.T) {
	if got := gf2LanguageCodeForRequest(SearchRequest{Locale: "he", Origin: "TLV"}); got != "en-US" {
		t.Fatalf("GF2 API language=%q want en-US", got)
	}
}

func TestGf2CountryCodeFallbacks(t *testing.T) {
	got := gf2CountryCodeFallbacks("IL", "TLV", "VIE")
	if len(got) < 2 || got[0] != "AT" || got[1] != "US" {
		t.Fatalf("TLV→VIE IL fallbacks=%v want AT then US…", got)
	}
	got = gf2CountryCodeFallbacks("US", "VIE", "TLV")
	if len(got) < 1 || got[0] != "AT" {
		t.Fatalf("VIE→TLV US fallbacks=%v want AT first (origin market)", got)
	}
	for _, cc := range got {
		if cc == "US" {
			t.Fatal("fallback list must not include primary")
		}
	}
	got = gf2CountryCodeFallbacks("US", "ATH", "TLV")
	if len(got) < 1 || got[0] != "GR" {
		t.Fatalf("ATH→TLV US fallbacks=%v want GR first (origin market)", got)
	}
	if got[1] != "IL" {
		t.Fatalf("ATH→TLV US fallbacks=%v want IL second (dest market)", got)
	}
}

func TestDoSearchOne_marketFallbackOnEmptyIL(t *testing.T) {
	emptyBody := []byte(`{"status":true,"message":"Success","data":{"itineraries":{"topFlights":[],"otherFlights":[]}}}`)
	okBody := []byte(`{
		"status": true,
		"message": "Success",
		"data": {
			"itineraries": {
				"topFlights": [{
					"departure_time": "19-12-2026 03:40 PM",
					"arrival_time": "19-12-2026 06:25 PM",
					"duration": {"raw": 225, "text": "3 hr 45 min"},
					"price": 144,
					"stops": 0,
					"flights": [{
						"departure_airport": {"airport_code": "TLV", "time": "2026-12-19 15:40"},
						"arrival_airport": {"airport_code": "VIE", "time": "2026-12-19 18:25"},
						"airline": "Austrian",
						"flight_number": "OS 80",
						"duration": {"raw": 225}
					}]
				}]
			}
		}
	}`)

	var markets []string
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cc := r.URL.Query().Get("country_code")
		markets = append(markets, cc)
		w.Header().Set("Content-Type", "application/json")
		if cc == "IL" {
			_, _ = w.Write(emptyBody)
			return
		}
		_, _ = w.Write(okBody)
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

	got, err := p.doSearchOne(context.Background(), SearchRequest{
		Origin: "TLV", Destination: "VIE",
		DepartureDate: "2026-12-19",
		Adults:        1, Currency: "USD",
	}, "TLV", "VIE")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].Price.Amount != 144 {
		t.Fatalf("expected US-market result, got %+v", got)
	}
	if len(markets) < 2 || markets[0] != "IL" || markets[1] != "AT" {
		t.Fatalf("expected IL then dest-market AT probes, got %v", markets)
	}
}

func TestSearch_classicRTEmptyFallsBackToDecomposed(t *testing.T) {
	emptyRT := []byte(`{"status":true,"message":"Success","data":{"itineraries":{"topFlights":[],"otherFlights":[]}}}`)
	owBody := func(from, to string, price float64) []byte {
		payload := map[string]interface{}{
			"status":  true,
			"message": "Success",
			"data": map[string]interface{}{
				"itineraries": map[string]interface{}{
					"topFlights": []map[string]interface{}{{
						"departure_time": "19-12-2026 03:40 PM",
						"arrival_time":   "19-12-2026 06:25 PM",
						"duration":       map[string]interface{}{"raw": 225},
						"price":          price,
						"stops":          0,
						"flights": []map[string]interface{}{{
							"departure_airport": map[string]interface{}{"airport_code": from, "time": "2026-12-19 15:40"},
							"arrival_airport":   map[string]interface{}{"airport_code": to, "time": "2026-12-19 18:25"},
							"airline":           "Austrian",
							"flight_number":     "OS 80",
							"duration":          map[string]interface{}{"raw": 225},
						}},
					}},
				},
			},
		}
		b, _ := json.Marshal(payload)
		return b
	}

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		w.Header().Set("Content-Type", "application/json")
		if q.Get("return_date") != "" {
			_, _ = w.Write(emptyRT)
			return
		}
		from := q.Get("departure_id")
		to := q.Get("arrival_id")
		price := 144.0
		if from == "VIE" {
			price = 200
		}
		// Market fallback: IL empty for outbound TLV→VIE; US populated.
		if from == "TLV" && to == "VIE" && q.Get("country_code") == "IL" {
			_, _ = w.Write(emptyRT)
			return
		}
		_, _ = w.Write(owBody(from, to, price))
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

	got, err := p.Search(context.Background(), SearchRequest{
		Origin: "TLV", Destination: "VIE",
		DepartureDate: "2026-12-19", ReturnDate: "2026-12-26",
		Adults: 1, Currency: "USD",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) == 0 {
		t.Fatal("expected decomposed RT results after native empty")
	}
	if len(got[0].Legs) < 2 {
		t.Fatalf("expected both legs, got %+v", got[0].Legs)
	}
}