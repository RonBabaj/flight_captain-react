package main

import (
	"log"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"flightcaptainweb/search"
)

const (
	ProviderTypeAirline = "airline"
	ProviderTypeOTA     = "ota"
)

// Provider is a booking target (airline or OTA).
// URLTpl may contain {origin}, {destination}, {departureDate}, {returnDate}, {cabin}, {aff_id}, {subid}.
type Provider struct {
	Code   string `json:"code"`
	Name   string `json:"name"`
	Type   string `json:"type"` // "airline" | "ota"
	URLTpl string `json:"-"`   // template placeholders filled at link build time
}

// ClickRecord stores one outbound click for revenue tracking.
type ClickRecord struct {
	ID           string    `json:"id"`
	SessionID    string    `json:"sessionId"`
	OptionID     string    `json:"optionId"`
	ProviderCode string    `json:"providerCode"`
	ProviderName string    `json:"providerName"`
	ProviderType string    `json:"providerType"`
	RedirectURL  string    `json:"redirectUrl,omitempty"`
	CreatedAt    time.Time `json:"createdAt"`
}

// OutboundLinkResponse is the JSON response for GET /api/affiliate/outbound-link.
type OutboundLinkResponse struct {
	RedirectURL string   `json:"redirectUrl"`
	Provider    Provider `json:"provider"`
	ClickID     string   `json:"clickId"`
}

// ProviderResponse is the JSON response for GET /api/affiliate/provider (no click recorded).
type ProviderResponse struct {
	Provider Provider `json:"provider"`
}

// ClicksSummaryResponse is the JSON response for GET /api/affiliate/clicks/summary.
type ClicksSummaryResponse struct {
	From   string                  `json:"from"`
	To     string                  `json:"to"`
	Total  int                     `json:"total"`
	ByProvider []ClicksByProvider  `json:"byProvider"`
}

type ClicksByProvider struct {
	ProviderCode string `json:"providerCode"`
	ProviderName string `json:"providerName"`
	Count        int    `json:"count"`
}

var (
	// providerRegistry maps carrier IATA code (or "OTA") to provider config.
	providerRegistry   map[string]*Provider
	providerRegistryMu sync.RWMutex

	// affiliateIDDefault is the default affiliate ID (AFFILIATE_ID env). Used when per-provider is not set.
	affiliateIDDefault string
	// affiliateIDByProvider maps provider code to optional affiliate ID (e.g. AFF_ID_LY). Loaded at init.
	affiliateIDByProvider map[string]string
	affiliateIDMu         sync.RWMutex

	// clickStore holds all recorded clicks (in-memory MVP).
	clickStore   []ClickRecord
	clickStoreMu sync.RWMutex
)

func init() {
	// Load affiliate IDs from env (do not commit real values).
	affiliateIDDefault = strings.TrimSpace(os.Getenv("AFFILIATE_ID"))
	affiliateIDByProvider = map[string]string{
		"OTA": strings.TrimSpace(os.Getenv("AFF_ID_OTA")),
		"LY":  strings.TrimSpace(os.Getenv("AFF_ID_LY")),
		"UA":  strings.TrimSpace(os.Getenv("AFF_ID_UA")),
		"AA":  strings.TrimSpace(os.Getenv("AFF_ID_AA")),
		"BA":  strings.TrimSpace(os.Getenv("AFF_ID_BA")),
		"LH":  strings.TrimSpace(os.Getenv("AFF_ID_LH")),
		"TK":  strings.TrimSpace(os.Getenv("AFF_ID_TK")),
		"EK":  strings.TrimSpace(os.Getenv("AFF_ID_EK")),
		"DL":  strings.TrimSpace(os.Getenv("AFF_ID_DL")),
	}

	providerRegistry = map[string]*Provider{
		// OTA fallback: used when no airline template or as default. {aff_id} and {subid} for tracking.
		"OTA": {
			Code:   "GOOGLE_FLIGHTS",
			Name:   "Google Flights",
			Type:   ProviderTypeOTA,
			URLTpl: "https://www.google.com/travel/flights?q=Flights%20to%20{destination}%20from%20{origin}%20on%20{departureDate}&aff_id={aff_id}&subid={subid}",
		},
		"LY": {
			Code:   "LY",
			Name:   "El Al",
			Type:   ProviderTypeAirline,
			URLTpl: "https://booking.elal.com/en/booking/flights?origin={origin}&destination={destination}&departureDate={departureDate}&cabin={cabin}",
		},
		"6H": {
			Code:   "6H",
			Name:   "Israir",
			Type:   ProviderTypeAirline,
			URLTpl: "https://booking.israir.co.il/en/booking/flights?origin={origin}&destination={destination}&departureDate={departureDate}&cabin={cabin}",
		},
		"IZ": {
			Code:   "IZ",
			Name:   "Arkia",
			Type:   ProviderTypeAirline,
			// Official search results (route+date). Not a priced checkout for a selected flight.
			URLTpl: "https://www.arkia.co.il/flights-results?CC=FL&IS_BACK_N_FORTH=false&OB_DEP_STATION={origin}&OB_ARV_STATION={destination}&OB_DATE={departureDateCompact}&ADULTS={adults}",
		},
		"W4": {
			Code:   "W4",
			Name:   "Wizz Air Malta",
			Type:   ProviderTypeAirline,
			// Path (not hash) URLs — `#/booking/...` is ignored by the server and lands on homepage.
			URLTpl: "https://www.wizzair.com/en-gb/booking/select-flight/{origin}/{destination}/{departureDate}/{returnDate}/{adults}/0/0/null",
		},
		"W6": {
			Code:   "W6",
			Name:   "Wizz Air",
			Type:   ProviderTypeAirline,
			URLTpl: "https://www.wizzair.com/en-gb/booking/select-flight/{origin}/{destination}/{departureDate}/{returnDate}/{adults}/0/0/null",
		},
		"U8": {
			Code:   "U8",
			Name:   "Tus Airways",
			Type:   ProviderTypeAirline,
			URLTpl: "https://www.tusairways.com/",
		},
		"UA": {
			Code:   "UA",
			Name:   "United Airlines",
			Type:   ProviderTypeAirline,
			URLTpl: "https://www.united.com/en/us/book-flight?f={origin}&t={destination}&d={departureDate}&r={returnDate}&aff_id={aff_id}&subid={subid}",
		},
		"AA": {
			Code:   "AA",
			Name:   "American Airlines",
			Type:   ProviderTypeAirline,
			URLTpl: "https://www.aa.com/booking/find-flights?origin={origin}&destination={destination}&departureDate={departureDate}&returnDate={returnDate}&aff_id={aff_id}&subid={subid}",
		},
		// BA — flightList?onds=ORIGIN-DEST_YYYY-MM-DD (buildBASearchURL).
		// Old travel/book/public/en_us?eId=…&from=… 404s ("Page not found").
		"BA": {
			Code: "BA",
			Name: "British Airways",
			Type: ProviderTypeAirline,
		},
		// LH-group (LH/OS/LX): public flightbooking / flight-search (buildLHGroupSearchURL).
		// Do NOT use /booking/search-flights (404) or /deeplink/partner without partner encryption.
		"LH": {
			Code: "LH",
			Name: "Lufthansa",
			Type: ProviderTypeAirline,
		},
		"OS": {
			Code: "OS",
			Name: "Austrian Airlines",
			Type: ProviderTypeAirline,
		},
		"LX": {
			Code: "LX",
			Name: "Swiss",
			Type: ProviderTypeAirline,
		},
		"AF": {
			Code:   "AF",
			Name:   "Air France",
			Type:   ProviderTypeAirline,
			URLTpl: "https://wwws.airfrance.fr/search/offers?origin={origin}&destination={destination}&departureDate={departureDate}&aff_id={aff_id}&subid={subid}",
		},
		"KL": {
			Code:   "KL",
			Name:   "KLM",
			Type:   ProviderTypeAirline,
			URLTpl: "https://www.klm.com/search/offers?origin={origin}&destination={destination}&departureDate={departureDate}&aff_id={aff_id}&subid={subid}",
		},
		"TK": {
			Code:   "TK",
			Name:   "Turkish Airlines",
			Type:   ProviderTypeAirline,
			URLTpl: "https://www.turkishairlines.com/book/flights?from={origin}&to={destination}&departure={departureDate}&return={returnDate}&aff_id={aff_id}&subid={subid}",
		},
		"EK": {
			Code:   "EK",
			Name:   "Emirates",
			Type:   ProviderTypeAirline,
			URLTpl: "https://www.emirates.com/book/flights?from={origin}&to={destination}&departure={departureDate}&return={returnDate}&aff_id={aff_id}&subid={subid}",
		},
		"DL": {
			Code:   "DL",
			Name:   "Delta",
			Type:   ProviderTypeAirline,
			URLTpl: "https://www.delta.com/flight-search?from={origin}&to={destination}&departure={departureDate}&return={returnDate}&aff_id={aff_id}&subid={subid}",
		},
		// Condor — TCA search uses YYYYMMDD (handled in buildCondorSearchURL, not URLTpl).
		"DE": {
			Code: "DE",
			Name: "Condor",
			Type: ProviderTypeAirline,
		},
	}
	registerExtraAirlineProviders()
}

// ResolveProvider returns the provider for the given option (PrimaryDisplayCarrier / marketing or OTA fallback).
func ResolveProvider(option *FlightOption) *Provider {
	if option == nil {
		return getOTAProvider()
	}
	carrierCode := search.LookupAirlineIATA(option.PrimaryDisplayCarrier)
	if carrierCode == "" && len(option.Legs) > 0 && len(option.Legs[0].Segments) > 0 {
		carrierCode = search.LookupAirlineIATA(option.Legs[0].Segments[0].MarketingCarrier.Code)
	}
	if carrierCode == "" {
		return getOTAProvider()
	}
	providerRegistryMu.RLock()
	defer providerRegistryMu.RUnlock()
	if p, ok := providerRegistry[carrierCode]; ok && p.URLTpl != "" {
		return p
	}
	return getOTAProvider()
}

func getOTAProvider() *Provider {
	providerRegistryMu.RLock()
	defer providerRegistryMu.RUnlock()
	if p, ok := providerRegistry["OTA"]; ok {
		return p
	}
	return &Provider{Code: "OTA", Name: "Partner site", Type: ProviderTypeOTA, URLTpl: "https://www.google.com/travel/flights"}
}

// getAffiliateID returns the affiliate ID for the given provider code (per-provider env or default). Never hardcoded.
func getAffiliateID(providerCode string) string {
	affiliateIDMu.RLock()
	defer affiliateIDMu.RUnlock()
	if id := affiliateIDByProvider[providerCode]; id != "" {
		return id
	}
	return affiliateIDDefault
}

// BuildRedirectURL fills the provider's URL template with session/option data and optional affiliate tracking.
// sessionID and optionID are used for {subid} (e.g. sessionId_optionId) for click/conversion tracking.
func BuildRedirectURL(session *SearchSession, option *FlightOption, provider *Provider, sessionID, optionID string) string {
	if session == nil || provider == nil {
		return ""
	}
	params := session.Params
	origin := strings.ToUpper(params.Origin)
	destination := strings.ToUpper(params.Destination)
	departureDate := params.DepartureDate
	returnDate := params.ReturnDate
	if returnDate == "" {
		returnDate = departureDate
	}
	cabin := params.CabinPreference
	if cabin == "" {
		cabin = params.CabinClass
	}
	if cabin == "" {
		cabin = "ECONOMY"
	}

	affID := getAffiliateID(provider.Code)
	subid := sessionID + "_" + optionID
	if subid == "_" {
		subid = ""
	}

	adults := 1
	if params.Adults > 0 {
		adults = params.Adults
	}

	s := provider.URLTpl
	s = strings.ReplaceAll(s, "{origin}", url.QueryEscape(origin))
	s = strings.ReplaceAll(s, "{destination}", url.QueryEscape(destination))
	s = strings.ReplaceAll(s, "{departureDate}", url.QueryEscape(departureDate))
	s = strings.ReplaceAll(s, "{departureDateCompact}", url.QueryEscape(compactYYYYMMDD(departureDate)))
	s = strings.ReplaceAll(s, "{returnDate}", url.QueryEscape(returnDate))
	s = strings.ReplaceAll(s, "{adults}", strconv.Itoa(adults))
	s = strings.ReplaceAll(s, "{cabin}", url.QueryEscape(cabin))
	s = strings.ReplaceAll(s, "{aff_id}", url.QueryEscape(affID))
	s = strings.ReplaceAll(s, "{subid}", url.QueryEscape(subid))
	return stripEmptyQueryParams(s)
}

func stripEmptyQueryParams(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	q := parsed.Query()
	for k, vals := range q {
		empty := len(vals) == 0
		if !empty {
			empty = true
			for _, v := range vals {
				if strings.TrimSpace(v) != "" {
					empty = false
					break
				}
			}
		}
		if empty {
			q.Del(k)
		}
	}
	parsed.RawQuery = q.Encode()
	return parsed.String()
}

// BuildLegAirlineDirectURL builds a one-way airline booking URL for a single leg when GF2 only surfaced OTAs.
func BuildLegAirlineDirectURL(session *SearchSession, option *FlightOption, legIndex, segmentIndex int, sessionID, optionID string) string {
	if option == nil || legIndex < 0 || legIndex >= len(option.Legs) {
		return ""
	}
	carrier := strings.ToUpper(strings.TrimSpace(marketingCarrierForScope(option, legIndex, segmentIndex)))
	if carrier == "" {
		return ""
	}
	providerRegistryMu.RLock()
	provider, ok := providerRegistry[carrier]
	providerRegistryMu.RUnlock()
	if !ok || provider.Type != ProviderTypeAirline {
		return ""
	}

	leg := option.Legs[legIndex]
	var origin, dest, dep string
	if segmentIndex >= 0 && segmentIndex < len(leg.Segments) {
		origin, dest, dep = routeFromFlightSegment(leg.Segments[segmentIndex])
	} else {
		origin, dest, dep = routeFromFlightLeg(leg)
	}
	if origin == "" || dest == "" || dep == "" {
		return ""
	}

	cabin := "ECONOMY"
	adults := 1
	returnDate := ""
	if session != nil {
		if c := session.Params.CabinPrefOrDefault(); c != "" {
			cabin = c
		} else if c := session.Params.CabinClass; c != "" {
			cabin = c
		}
		if session.Params.Adults > 0 {
			adults = session.Params.Adults
		}
		// Full outbound leg of a multi-leg trip: include session return date when present
		// (Wizz path URLs use literal "null" for one-way).
		if legIndex == 0 && segmentIndex < 0 && option != nil && len(option.Legs) > 1 {
			returnDate = strings.TrimSpace(session.Params.ReturnDate)
		}
	}

	if carrier == "DE" {
		return buildCondorSearchURL(origin, dest, dep, returnDate)
	}
	if carrier == "OS" || carrier == "LH" || carrier == "LX" {
		return buildLHGroupSearchURL(carrier, origin, dest, dep, returnDate, adults)
	}
	if carrier == "BA" {
		return buildBASearchURL(origin, dest, dep, returnDate, adults)
	}
	if carrier == "LO" {
		return buildLOTSearchURL(origin, dest, dep, returnDate, adults)
	}

	if strings.TrimSpace(provider.URLTpl) == "" {
		return ""
	}

	affID := getAffiliateID(provider.Code)
	subid := sessionID + "_" + optionID
	if subid == "_" {
		subid = ""
	}

	// Wizz path URLs require the literal token "null" for one-way; other airlines
	// omit an empty return (a literal "null" query value 404s on Austrian/LH).
	retToken := returnDate
	if retToken == "" && strings.Contains(provider.URLTpl, "wizzair.com") {
		retToken = "null"
	}

	s := provider.URLTpl
	s = strings.ReplaceAll(s, "{origin}", url.QueryEscape(origin))
	s = strings.ReplaceAll(s, "{destination}", url.QueryEscape(dest))
	s = strings.ReplaceAll(s, "{departureDate}", url.QueryEscape(dep))
	s = strings.ReplaceAll(s, "{departureDateCompact}", url.QueryEscape(compactYYYYMMDD(dep)))
	s = strings.ReplaceAll(s, "{returnDate}", url.QueryEscape(retToken))
	s = strings.ReplaceAll(s, "{adults}", strconv.Itoa(adults))
	s = strings.ReplaceAll(s, "{cabin}", url.QueryEscape(cabin))
	s = strings.ReplaceAll(s, "{aff_id}", url.QueryEscape(affID))
	s = strings.ReplaceAll(s, "{subid}", url.QueryEscape(subid))
	return stripEmptyQueryParams(s)
}

func compactYYYYMMDD(isoDate string) string {
	d := strings.TrimSpace(isoDate)
	if len(d) == 10 && d[4] == '-' && d[7] == '-' {
		return d[0:4] + d[5:7] + d[8:10]
	}
	return strings.ReplaceAll(d, "-", "")
}

// buildLOTSearchURL opens LOT Polish Airlines book/availability with route/dates
// prefilled. Fare is not guaranteed — SPA search form, not a priced checkout.
func buildLOTSearchURL(origin, dest, dep, returnDate string, adults int) string {
	origin = strings.ToUpper(strings.TrimSpace(origin))
	dest = strings.ToUpper(strings.TrimSpace(dest))
	dep = strings.TrimSpace(dep)
	if origin == "" || dest == "" || dep == "" {
		return ""
	}
	if adults < 1 {
		adults = 1
	}
	q := url.Values{}
	ret := strings.TrimSpace(returnDate)
	if ret != "" {
		q.Set("tripType", "R")
		q.Set("returnDate", ret)
	} else {
		q.Set("tripType", "O")
	}
	q.Set("origin", origin)
	q.Set("destination", dest)
	q.Set("departureDate", dep)
	q.Set("adults", strconv.Itoa(adults))
	return "https://www.lot.com/us/en/book/availability?" + q.Encode()
}

// buildBASearchURL opens British Airways flightList with route/dates prefilled.
// Fare is not guaranteed — user picks the matching flight on ba.com.
// Never emit the legacy /travel/book/public/en_us?eId=…&from=… URL (404).
func buildBASearchURL(origin, dest, dep, returnDate string, adults int) string {
	origin = strings.ToUpper(strings.TrimSpace(origin))
	dest = strings.ToUpper(strings.TrimSpace(dest))
	dep = strings.TrimSpace(dep)
	if origin == "" || dest == "" || dep == "" {
		return ""
	}
	if adults < 1 {
		adults = 1
	}
	onds := origin + "-" + dest + "_" + dep
	ret := strings.TrimSpace(returnDate)
	if ret != "" {
		onds = onds + "," + dest + "-" + origin + "_" + ret
	}
	q := url.Values{}
	q.Set("onds", onds)
	q.Set("ad", strconv.Itoa(adults))
	q.Set("yad", "0")
	q.Set("ch", "0")
	q.Set("inf", "0")
	q.Set("cabin", "M")
	q.Set("flex", "LOWEST")
	q.Set("ond", "1")
	return "https://www.britishairways.com/travel/book/public/en_us/flightList?" + q.Encode()
}

// buildLHGroupSearchURL opens Austrian / Lufthansa / Swiss public flight search
// with route and dates in the query string (fare not guaranteed — user confirms on site).
//
// /booking/search-flights?origin1=… now 404s on austrian.com / lufthansa.com / swiss.com
// (verified 2026-12). Use the live FLM / flight-search paths instead:
//   OS → /us/en/flightbooking
//   LH → /us/en/flight-search
//   LX → /us/en/book-and-manage (search lives on the book hub; /flightbooking 404s)
// Never emit /deeplink/partner (needs encrypted partner key) or /booking/search-flights.
func buildLHGroupSearchURL(carrier, origin, dest, dep, returnDate string, adults int) string {
	origin = strings.ToUpper(strings.TrimSpace(origin))
	dest = strings.ToUpper(strings.TrimSpace(dest))
	dep = strings.TrimSpace(dep)
	if origin == "" || dest == "" || dep == "" {
		return ""
	}
	host := ""
	switch strings.ToUpper(strings.TrimSpace(carrier)) {
	case "OS":
		host = "https://www.austrian.com/us/en/flightbooking"
	case "LH":
		host = "https://www.lufthansa.com/us/en/flight-search"
	case "LX":
		host = "https://www.swiss.com/us/en/book-and-manage"
	default:
		return ""
	}
	if adults < 1 {
		adults = 1
	}
	q := url.Values{}
	q.Set("origin1", origin)
	q.Set("destination1", dest)
	q.Set("departuredate1", dep)
	q.Set("adults", strconv.Itoa(adults))
	q.Set("children", "0")
	q.Set("infants", "0")
	ret := strings.TrimSpace(returnDate)
	if ret != "" {
		q.Set("origin2", dest)
		q.Set("destination2", origin)
		q.Set("departuredate2", ret)
	}
	return host + "?" + q.Encode()
}

// buildCondorSearchURL opens Condor's flight search with route and dates prefilled.
// Fare is not guaranteed — user picks the matching flight on condor.com.
func buildCondorSearchURL(origin, dest, dep, returnDate string) string {
	origin = strings.ToUpper(strings.TrimSpace(origin))
	dest = strings.ToUpper(strings.TrimSpace(dest))
	outbound := compactYYYYMMDD(dep)
	if origin == "" || dest == "" || outbound == "" {
		return ""
	}
	q := url.Values{}
	q.Set("action", "search")
	q.Set("compartment", "Y")
	q.Set("currency", "EUR")
	q.Set("origin", origin)
	q.Set("destination", dest)
	q.Set("outboundDate", outbound)
	q.Set("preselect", "false")
	inbound := compactYYYYMMDD(returnDate)
	if inbound != "" {
		q.Set("inboundDate", inbound)
		q.Set("oneway", "false")
	} else {
		q.Set("oneway", "true")
	}
	return "https://www.condor.com/tca/en/flight/search?" + q.Encode()
}

const maxClickStoreRecords = 100_000

// RecordClick stores a click and returns its ID. Call before returning redirect or outbound-link.
func RecordClick(sessionID, optionID string, provider *Provider, redirectURL string) string {
	id := randomID("click_")
	rec := ClickRecord{
		ID:           id,
		SessionID:    sessionID,
		OptionID:     optionID,
		ProviderCode: provider.Code,
		ProviderName: provider.Name,
		ProviderType: provider.Type,
		RedirectURL:  redirectURL,
		CreatedAt:    time.Now().UTC(),
	}
	clickStoreMu.Lock()
	clickStore = append(clickStore, rec)
	if len(clickStore) > maxClickStoreRecords {
		drop := len(clickStore) - maxClickStoreRecords
		clickStore = clickStore[drop:]
	}
	clickStoreMu.Unlock()

	log.Printf("[affiliate] click recorded clickId=%s sessionId=%s optionId=%s provider=%s", id, sessionID, optionID, provider.Code)
	return id
}

// GetClicksSummary returns counts by provider and total for the given date range (inclusive).
func GetClicksSummary(from, to time.Time) ClicksSummaryResponse {
	now := time.Now().UTC()
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	if from.IsZero() && to.IsZero() {
		to = today
		from = to.AddDate(0, 0, -30)
	} else if from.IsZero() {
		from = to.AddDate(0, 0, -30)
	} else if to.IsZero() {
		to = today
	}
	if from.After(to) {
		from, to = to, from
	}

	clickStoreMu.RLock()
	defer clickStoreMu.RUnlock()

	var total int
	byProvider := make(map[string]ClicksByProvider)

	for _, c := range clickStore {
		day := c.CreatedAt.UTC().Format("2006-01-02")
		fromDay := from.Format("2006-01-02")
		toDay := to.Format("2006-01-02")
		if day < fromDay || day > toDay {
			continue
		}
		total++
		key := c.ProviderCode
		entry := byProvider[key]
		entry.ProviderCode = c.ProviderCode
		entry.ProviderName = c.ProviderName
		entry.Count++
		byProvider[key] = entry
	}

	slice := make([]ClicksByProvider, 0, len(byProvider))
	for _, v := range byProvider {
		slice = append(slice, v)
	}
	return ClicksSummaryResponse{
		From:        from.Format("2006-01-02"),
		To:          to.Format("2006-01-02"),
		Total:       total,
		ByProvider:  slice,
	}
}

// ParseOptionIndex extracts option index from optionId (e.g. "opt_0" -> 0). Returns -1 if invalid.
func ParseOptionIndex(optionID string) int {
	if !strings.HasPrefix(optionID, "opt_") {
		return -1
	}
	i, err := strconv.Atoi(strings.TrimPrefix(optionID, "opt_"))
	if err != nil || i < 0 {
		return -1
	}
	return i
}

// GetSessionAndOption looks up session and option by sessionId and optionId.
// Returns (nil, nil) if the session is missing or expired; (*resp, nil) if the session exists but optionId does not match any result; otherwise both non-nil.
// Tries index first (opt_N -> Results[N]), then finds by option ID in case of reordering.
func GetSessionAndOption(sessionID, optionID string) (*SearchSessionResultsResponse, *FlightOption) {
	resp, ok := loadSearchSession(sessionID)
	if !ok {
		return nil, nil
	}
	idx := ParseOptionIndex(optionID)
	if idx >= 0 && idx < len(resp.Results) && resp.Results[idx].ID == optionID {
		out := resp
		return &out, &out.Results[idx]
	}
	for i := range resp.Results {
		if resp.Results[i].ID == optionID {
			out := resp
			return &out, &out.Results[i]
		}
	}
	out := resp
	return &out, nil
}
