package search

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	serpAPIGoogleFlightsURL         = "https://serpapi.com/search.json"
	serpAPIGoogleFlightsTimeout     = 45 * time.Second
	serpAPIFallbackMaxReturnEnrich  = 6
	serpAPIFallbackEnvDisableValues = "0,false,off,no"
)

// gf2SerpAPIFallbackEnabled is on by default when SERPAPI_API_KEY (or WEB_SEARCH_API_KEY)
// is set. Set GF2_SERPAPI_FALLBACK=false to disable. Used when RapidAPI google-flights2
// returns Success with empty itineraries (quota-ok silent empty) so GF2 does not report 0
// while Google Flights still has inventory.
func gf2SerpAPIFallbackEnabled() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("GF2_SERPAPI_FALLBACK")))
	for _, off := range strings.Split(serpAPIFallbackEnvDisableValues, ",") {
		if v == off {
			return false
		}
	}
	return serpAPIKeyFromEnv() != ""
}

func serpAPIKeyFromEnv() string {
	for _, k := range []string{"SERPAPI_API_KEY", "WEB_SEARCH_API_KEY"} {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			return v
		}
	}
	return ""
}

func serpAPITravelClassParam(cabin string) string {
	switch strings.ToUpper(strings.TrimSpace(cabin)) {
	case "PREMIUM_ECONOMY", "PREMIUM", "PREMIUMECONOMY":
		return "2"
	case "BUSINESS":
		return "3"
	case "FIRST":
		return "4"
	default:
		return "1"
	}
}

// searchSerpAPIGoogleFlights queries SerpAPI engine=google_flights (Google Flights page
// data) and returns ProviderResults shaped like RapidAPI GF2 hits. For classic RT it
// follows departure_token to attach return legs so cards are complete.
func (p *GoogleFlights2Provider) searchSerpAPIGoogleFlights(ctx context.Context, req SearchRequest) ([]ProviderResult, error) {
	if p == nil || !gf2SerpAPIFallbackEnabled() {
		return nil, nil
	}
	key := serpAPIKeyFromEnv()
	if key == "" {
		return nil, nil
	}

	origin := strings.ToUpper(strings.TrimSpace(req.Origin))
	dest := strings.ToUpper(strings.TrimSpace(req.Destination))
	if origin == "" || dest == "" || strings.TrimSpace(req.DepartureDate) == "" {
		return nil, fmt.Errorf("serpapi google_flights: missing origin/destination/date")
	}

	cabin := req.CabinPreference
	if cabin == "" {
		cabin = req.CabinClass
	}
	currency := req.Currency
	if currency == "" {
		currency = "USD"
	}
	adults := req.Adults
	if adults < 1 {
		adults = 1
	}

	params := url.Values{
		"engine":        {"google_flights"},
		"departure_id":  {origin},
		"arrival_id":    {dest},
		"outbound_date": {req.DepartureDate},
		"currency":      {currency},
		"hl":            {"en"},
		"api_key":       {key},
		"adults":        {strconv.Itoa(adults)},
		"travel_class":  {serpAPITravelClassParam(cabin)},
	}
	if req.ReturnDate != "" {
		params.Set("return_date", req.ReturnDate)
		params.Set("type", "1")
	} else {
		params.Set("type", "2")
	}
	if req.Children > 0 {
		params.Set("children", strconv.Itoa(req.Children))
	}
	if req.Infants > 0 {
		params.Set("infants_in_seat", strconv.Itoa(req.Infants))
	}

	body, err := p.doSerpAPIGoogleFlightsGET(ctx, params)
	if err != nil {
		return nil, err
	}

	results, err := parseGF2Response(body, origin, dest, currency, req.DepartureDate, req.ReturnDate, cabin)
	if err != nil {
		return nil, err
	}
	if len(results) == 0 {
		log.Printf("[GF2] SerpAPI google_flights empty route=%s→%s", origin, dest)
		return nil, nil
	}

	if req.ReturnDate != "" {
		p.enrichSerpAPIRoundTripReturnLegs(ctx, req, body, results, key, cabin, currency)
		before := len(results)
		results = filterCompleteClassicRoundTrip(results)
		if dropped := before - len(results); dropped > 0 {
			log.Printf("[GF2] SerpAPI RT dropped %d outbound-only after token enrich (kept %d)", dropped, len(results))
		}
	}

	for i := range results {
		results[i].Source = "googleflights2"
		if results[i].ID == "" || strings.HasPrefix(results[i].ID, "gf2_") {
			results[i].ID = fmt.Sprintf("gf2_serp_%d", i)
		}
	}

	log.Printf("[GF2] SerpAPI google_flights fallback results=%d route=%s→%s rt=%t",
		len(results), origin, dest, req.ReturnDate != "")
	return results, nil
}

func (p *GoogleFlights2Provider) doSerpAPIGoogleFlightsGET(ctx context.Context, params url.Values) ([]byte, error) {
	reqURL := serpAPIGoogleFlightsURL + "?" + params.Encode()
	ctx, cancel := context.WithTimeout(ctx, serpAPIGoogleFlightsTimeout)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return nil, err
	}
	client := p.client
	if client == nil {
		client = &http.Client{Timeout: serpAPIGoogleFlightsTimeout}
	} else if client.Timeout > 0 && client.Timeout < serpAPIGoogleFlightsTimeout {
		// Bump timeout for SerpAPI without dropping a custom Transport (tests / proxies).
		client = &http.Client{Timeout: serpAPIGoogleFlightsTimeout, Transport: client.Transport}
	}
	resp, err := client.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("serpapi google_flights status %d: %s", resp.StatusCode, truncateGF2(string(body), 200))
	}
	var probe map[string]interface{}
	if err := json.Unmarshal(body, &probe); err == nil {
		if errMsg, ok := probe["error"].(string); ok && strings.TrimSpace(errMsg) != "" {
			return nil, fmt.Errorf("serpapi google_flights: %s", errMsg)
		}
	}
	return body, nil
}

func collectSerpAPIFlightItems(raw map[string]interface{}) []map[string]interface{} {
	if raw == nil {
		return nil
	}
	var out []map[string]interface{}
	for _, key := range []string{"best_flights", "other_flights"} {
		arr, _ := raw[key].([]interface{})
		for _, a := range arr {
			if m, ok := a.(map[string]interface{}); ok {
				out = append(out, m)
			}
		}
	}
	return out
}

// enrichSerpAPIRoundTripReturnLegs uses each outbound's departure_token to fetch return
// options from SerpAPI and attach the cheapest return leg. Aligns with parseGF2Response
// order (best_flights then other_flights).
func (p *GoogleFlights2Provider) enrichSerpAPIRoundTripReturnLegs(
	ctx context.Context,
	req SearchRequest,
	outboundBody []byte,
	results []ProviderResult,
	apiKey, cabin, currency string,
) {
	if len(results) == 0 || req.ReturnDate == "" {
		return
	}
	var raw map[string]interface{}
	if err := json.Unmarshal(outboundBody, &raw); err != nil {
		return
	}
	items := collectSerpAPIFlightItems(raw)
	enriched := 0
	limit := serpAPIFallbackMaxReturnEnrich
	for i := range results {
		if len(results[i].Legs) >= 2 {
			continue
		}
		if enriched >= limit {
			break
		}
		if i >= len(items) {
			break
		}
		token, _ := items[i]["departure_token"].(string)
		token = strings.TrimSpace(token)
		if token == "" {
			continue
		}
		params := url.Values{
			"engine":          {"google_flights"},
			"departure_id":    {strings.ToUpper(strings.TrimSpace(req.Origin))},
			"arrival_id":      {strings.ToUpper(strings.TrimSpace(req.Destination))},
			"outbound_date":   {req.DepartureDate},
			"return_date":     {req.ReturnDate},
			"currency":        {currency},
			"hl":              {"en"},
			"api_key":         {apiKey},
			"type":            {"1"},
			"travel_class":    {serpAPITravelClassParam(cabin)},
			"departure_token": {token},
		}
		body, err := p.doSerpAPIGoogleFlightsGET(ctx, params)
		if err != nil {
			log.Printf("[GF2] SerpAPI departure_token enrich failed idx=%d: %v", i, err)
			continue
		}
		var retRaw map[string]interface{}
		if err := json.Unmarshal(body, &retRaw); err != nil {
			continue
		}
		retItems := collectSerpAPIFlightItems(retRaw)
		retLeg := cheapestSerpAPIReturnLeg(retItems, req.Destination, req.Origin, req.ReturnDate, cabin)
		if retLeg == nil {
			continue
		}
		results[i].Legs = append(results[i].Legs, *retLeg)
		// Prefer a real booking_token from the return option when present.
		if tok := firstSerpAPIBookingToken(retItems); tok != "" && results[i].BookingToken == "" {
			results[i].BookingToken = tok
		}
		enriched++
	}
	if enriched > 0 {
		log.Printf("[GF2] SerpAPI RT departure_token enrich attached=%d", enriched)
	}
}

func cheapestSerpAPIReturnLeg(items []map[string]interface{}, from, to, returnDate, cabin string) *Leg {
	var best *Leg
	var bestPrice float64
	for _, item := range items {
		flights, _ := item["flights"].([]interface{})
		if len(flights) == 0 {
			continue
		}
		leg := extractGF2LegFromFlightsArray(flights, strings.ToUpper(from), strings.ToUpper(to), returnDate, cabin)
		if leg == nil {
			continue
		}
		price := extractGF2Price(item)
		if best == nil || (price > 0 && (bestPrice <= 0 || price < bestPrice)) {
			cp := *leg
			best = &cp
			bestPrice = price
		}
	}
	return best
}

func firstSerpAPIBookingToken(items []map[string]interface{}) string {
	for _, item := range items {
		if tok := extractGF2BookingToken(item); tok != "" {
			return tok
		}
	}
	return ""
}

// serpAPIAfterTransientRapidAPI runs the existing SerpAPI fallback after a RapidAPI
// timeout or other transient search error. recovered is true only when SerpAPI
// returned usable results. A failed or empty fallback leaves the original error
// for the caller. Non-transient errors do not call SerpAPI.
func (p *GoogleFlights2Provider) serpAPIAfterTransientRapidAPI(ctx context.Context, req SearchRequest, rapidErr error) ([]ProviderResult, bool) {
	if rapidErr == nil || !isTransientGF2SearchErr(rapidErr) {
		return nil, false
	}
	if ctx.Err() != nil {
		return nil, false
	}
	log.Printf("[GF2] RapidAPI failed; trying SerpAPI google_flights fallback route=%s→%s err=%v", req.Origin, req.Destination, rapidErr)
	fb, fbErr := p.trySerpAPIFallback(ctx, req)
	if fbErr == nil && len(fb) > 0 {
		return fb, true
	}
	return nil, false
}

// trySerpAPIFallback runs after RapidAPI returns no usable results, including
// after a transient RapidAPI failure when the caller asks for that fallback.
func (p *GoogleFlights2Provider) trySerpAPIFallback(ctx context.Context, req SearchRequest) ([]ProviderResult, error) {
	if !gf2SerpAPIFallbackEnabled() {
		return nil, nil
	}
	fb, err := p.searchSerpAPIGoogleFlights(ctx, req)
	if err != nil {
		log.Printf("[GF2] SerpAPI google_flights fallback failed route=%s→%s: %v", req.Origin, req.Destination, err)
		return nil, err
	}
	if len(fb) > 0 {
		log.Printf("[GF2] SerpAPI google_flights recovered %d results route=%s→%s",
			len(fb), req.Origin, req.Destination)
	}
	return fb, nil
}
