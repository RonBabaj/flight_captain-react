package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"flightcaptainweb/bookingmatch"
	"flightcaptainweb/search"
)

const bookingResolveTimeout = 45 * time.Second

// Booking resolve status codes exposed to clients.
const (
	BookingResolveVerified          = "verified"
	BookingResolveNotFound          = "not_found"
	BookingResolveSearchUnavailable = "search_unavailable"
	BookingResolveTimeout           = "timeout"
	BookingResolveInvalidItinerary  = "invalid_itinerary"
)

// BookingResolveRequest identifies a flight option to match via web search.
type BookingResolveRequest struct {
	SessionID    string `json:"sessionId"`
	OptionID     string `json:"optionId"`
	LegIndex     *int   `json:"legIndex,omitempty"`
	SegmentIndex *int   `json:"segmentIndex,omitempty"`
	Force        bool   `json:"force,omitempty"`
}

// PublicBookingOffer is the client-facing verified booking offer (no internal search details).
type PublicBookingOffer struct {
	Provider        string   `json:"provider"`
	Domain          string   `json:"domain"`
	URL             string   `json:"url"`
	URLType         string   `json:"urlType"`
	Price           *float64 `json:"price,omitempty"`
	Currency        string   `json:"currency,omitempty"`
	MatchConfidence int      `json:"matchConfidence"`
	PriceLabel      string   `json:"priceLabel,omitempty"`
	CheckedAt       string   `json:"checkedAt"`
}

// BookingResolveResponse is returned by POST /api/booking/resolve.
type BookingResolveResponse struct {
	Found                bool                       `json:"found"`
	Status               string                     `json:"status"`
	ItineraryFingerprint string                     `json:"itineraryFingerprint,omitempty"`
	Offer                *PublicBookingOffer        `json:"offer,omitempty"`
	CheapestOta          *PublicBookingOffer        `json:"cheapestOta,omitempty"`
	AirlineDirect        *PublicBookingOffer        `json:"airlineDirect,omitempty"`
	Message              string                     `json:"message,omitempty"`
	QuotedPrice          *float64                   `json:"quotedPrice,omitempty"`
	QuotedCurrency       string                     `json:"quotedCurrency,omitempty"`
	PriceMismatch        bool                       `json:"priceMismatch,omitempty"`
	CandidatesConsidered int                        `json:"candidatesConsidered,omitempty"`
	Alternatives         []PublicBookingAlternative `json:"alternatives,omitempty"`
}

// PublicBookingAlternative is a runner-up verified checkout (for transparency).
type PublicBookingAlternative struct {
	Provider string   `json:"provider"`
	Domain   string   `json:"domain"`
	URL      string   `json:"url,omitempty"`
	Price    *float64 `json:"price,omitempty"`
	Currency string   `json:"currency,omitempty"`
}

type bookingResolveCacheEntry struct {
	resp      BookingResolveResponse
	expiresAt time.Time
}

type bookingResolveLogEvent struct {
	Event                string `json:"event"`
	SessionID            string `json:"sessionId,omitempty"`
	OptionID             string `json:"optionId,omitempty"`
	LegIndex             *int   `json:"legIndex,omitempty"`
	SegmentIndex         *int   `json:"segmentIndex,omitempty"`
	LegRoute             string `json:"legRoute,omitempty"`
	SegmentCount         int    `json:"segmentCount,omitempty"`
	ItineraryFingerprint string `json:"itineraryFingerprint,omitempty"`
	Status               string `json:"status,omitempty"`
	Provider             string `json:"provider,omitempty"`
	DurationMs           int64  `json:"durationMs,omitempty"`
	CacheHit             bool   `json:"cacheHit,omitempty"`
	CandidateCount       int    `json:"candidateCount,omitempty"`
	FailureReason        string `json:"failureReason,omitempty"`
}

type inflightResolveEntry struct {
	done chan struct{}
	resp *BookingResolveResponse
}

var (
	bookingResolveCache       sync.Map
	bookingResolveInflight    sync.Map // cacheKey -> *inflightResolveEntry
	bookingResolveCacheTTL    = 30 * time.Minute
	bookingResolveNegativeTTL = 5 * time.Minute
	bookingResolveSem         chan struct{}
	bookingMatchRunner        = defaultBookingMatchRunner
	bookingGF2OffersResolver  = resolveGF2PartnerOffers
	// bookingOTAOffersResolver is declared in booking_ota_resolve.go
)

func init() {
	bookingResolveSem = make(chan struct{}, bookingResolveMaxConcurrentFromEnv())
	if v := envDurationMinutes("BOOKING_RESOLVE_CACHE_TTL_MIN", 30); v > 0 {
		bookingResolveCacheTTL = v
	}
	if v := envDurationMinutes("BOOKING_RESOLVE_NEGATIVE_CACHE_TTL_MIN", 5); v > 0 {
		bookingResolveNegativeTTL = v
	}
	cfg := bookingmatch.DefaultConfig()
	if cfg.Enabled && cfg.SerpAPIKey != "" {
		log.Printf("[BOOKING_RESOLVE] web search matcher enabled (engine=%s)", cfg.SerpAPIEngine)
	} else {
		log.Printf("[BOOKING_RESOLVE] web search matcher disabled — set SERPAPI_API_KEY to race OTAs for cheapest checkout")
	}
}

func envDurationMinutes(key string, def int) time.Duration {
	s := strings.TrimSpace(os.Getenv(key))
	if s == "" {
		return time.Duration(def) * time.Minute
	}
	n, err := strconv.Atoi(s)
	if err != nil || n <= 0 {
		return time.Duration(def) * time.Minute
	}
	return time.Duration(n) * time.Minute
}

func bookingResolveMaxConcurrentFromEnv() int {
	s := strings.TrimSpace(os.Getenv("BOOKING_RESOLVE_MAX_CONCURRENT"))
	if s == "" {
		return 5
	}
	n, err := strconv.Atoi(s)
	if err != nil || n <= 0 {
		return 5
	}
	return n
}

func logBookingResolve(ev bookingResolveLogEvent) {
	b, err := json.Marshal(ev)
	if err != nil {
		log.Printf("[BOOKING_RESOLVE] event=%s status=%s", ev.Event, ev.Status)
		return
	}
	log.Printf("[BOOKING_RESOLVE] %s", string(b))
}

func defaultBookingMatchRunner(ctx context.Context, it search.CanonicalItinerary) (*bookingmatch.MatchResult, error) {
	cfg := bookingmatch.DefaultConfig()
	if !cfg.Enabled || cfg.SerpAPIKey == "" {
		return nil, errBookingSearchUnavailable
	}
	cfg.PriceNormalizer = bookingMatchPriceNormalizer()
	return bookingmatch.NewResolver(cfg).Match(ctx, it)
}

func webBookingMatchEnabled() bool {
	cfg := bookingmatch.DefaultConfig()
	return cfg.Enabled && cfg.SerpAPIKey != ""
}

func collectVerifiedBookingOffers(gf2 []bookingmatch.BookingOffer, match *bookingmatch.MatchResult) []bookingmatch.BookingOffer {
	byURL := map[string]bookingmatch.BookingOffer{}
	normalize := bookingMatchPriceNormalizer()
	merge := func(o bookingmatch.BookingOffer) {
		if o.VerificationStatus != bookingmatch.StatusVerifiedExact {
			return
		}
		if o.URLType == bookingmatch.URLTypeGenericSearch {
			return
		}
		if o.URLType == bookingmatch.URLTypeExactSearch {
			return
		}
		if bookingmatch.IsNonBookableDomain(o.Domain) || bookingmatch.IsNonBookableDomain(o.Provider) {
			return
		}
		if err := bookingmatch.ValidateBookingURL(o.URL); err != nil {
			return
		}
		key := strings.ToLower(strings.TrimSpace(o.URL))
		if key == "" {
			return
		}
		existing, ok := byURL[key]
		if !ok {
			byURL[key] = o
			return
		}
		// Prefer checkout-extracted price (web) over GF2 partner URL metadata.
		if existing.Price == nil && o.Price != nil {
			byURL[key] = o
			return
		}
		if existing.Price != nil && o.Price == nil {
			return
		}
		if existing.Price != nil && o.Price != nil {
			exNorm, exOk := normalizedGF2OfferPrice(existing, normalize)
			oNorm, oOk := normalizedGF2OfferPrice(o, normalize)
			if exOk && oOk {
				if oNorm < exNorm {
					byURL[key] = o
				}
				return
			}
		}
		if o.MatchScore > existing.MatchScore {
			byURL[key] = o
		}
	}
	if match != nil {
		for _, o := range match.Offers {
			merge(o)
		}
		if match.BestOffer != nil {
			merge(*match.BestOffer)
		}
	}
	for _, o := range gf2 {
		merge(o)
	}
	out := make([]bookingmatch.BookingOffer, 0, len(byURL))
	for _, o := range byURL {
		out = append(out, o)
	}
	return out
}

func gf2CheckoutOffers(gf2 []bookingmatch.BookingOffer) []bookingmatch.BookingOffer {
	var out []bookingmatch.BookingOffer
	for _, o := range gf2 {
		if o.VerificationStatus != bookingmatch.StatusVerifiedExact {
			continue
		}
		if o.URLType == bookingmatch.URLTypeGenericSearch || o.URLType == bookingmatch.URLTypeExactSearch {
			continue
		}
		if bookingmatch.IsNonBookableDomain(o.Domain) || bookingmatch.IsNonBookableDomain(o.Provider) {
			continue
		}
		if err := bookingmatch.ValidateBookingURL(o.URL); err != nil {
			continue
		}
		out = append(out, o)
	}
	return out
}

func buildDualBookingResolveResponse(
	primaryPick, cheapestOtaPick, airlineDirectPick *bookingmatch.BookingOffer,
	gf2Offers []bookingmatch.BookingOffer,
	allOffers []bookingmatch.BookingOffer,
	matchResult *bookingmatch.MatchResult,
	hadMultiple bool,
	session *SearchSession,
	option *FlightOption,
	legIndex, segmentIndex int,
	fp string,
) (BookingResolveResponse, string, bool) {
	if primaryPick == nil {
		return BookingResolveResponse{}, "", false
	}
	normalize := bookingMatchPriceNormalizer()
	fromGF2 := bookingOfferInGF2Sources(primaryPick, gf2Offers)
	var extractedBeforeQuote *float64
	if primaryPick.Price != nil {
		p := *primaryPick.Price
		extractedBeforeQuote = &p
	}

	offer := publicBookingOfferFromPick(primaryPick, gf2Offers, "cheapest_ota", hadMultiple)
	if offer != nil && cheapestOtaPick == nil && airlineDirectPick != nil {
		label := "airline_direct"
		if isAffiliateTemplateBookingURL(airlineDirectPick.URL) {
			label = "airline_direct_prefill"
		}
		offer = publicBookingOfferFromPick(primaryPick, gf2Offers, label, false)
	}
	if offer == nil {
		return BookingResolveResponse{}, "", false
	}

	var cheapestOta *PublicBookingOffer
	if cheapestOtaPick != nil {
		cheapestOta = publicBookingOfferFromPick(cheapestOtaPick, gf2Offers, "cheapest_ota", hadMultiple)
	}
	var airlineDirect *PublicBookingOffer
	if airlineDirectPick != nil {
		label := "airline_direct"
		if isAffiliateTemplateBookingURL(airlineDirectPick.URL) {
			label = "airline_direct_prefill"
		}
		airlineDirect = publicBookingOfferFromPick(airlineDirectPick, gf2Offers, label, false)
	}

	candidateCount := len(allOffers)
	if matchResult != nil && matchResult.CandidatesConsidered > candidateCount {
		candidateCount = matchResult.CandidatesConsidered
	}
	if len(gf2Offers) > candidateCount {
		candidateCount = len(gf2Offers)
	}

	var alternatives []PublicBookingAlternative
	if cheapestOtaPick != nil {
		carrier := marketingCarrierForScope(option, legIndex, segmentIndex)
		otaPool := offersExcludingAirlineDirect(allOffers, carrier)
		alternatives = publicAlternativesFromOffers(otaPool, cheapestOtaPick, normalize, 4)
	}

	event := "resolve_verified"
	if cheapestOta != nil && airlineDirect != nil {
		event = "resolve_verified_dual"
	} else if hadMultiple {
		event = "resolve_verified_cheapest"
	} else if fromGF2 {
		event = "resolve_verified_gf2"
	}
	resp := BookingResolveResponse{
		Found:                true,
		Status:               BookingResolveVerified,
		ItineraryFingerprint: fp,
		Offer:                offer,
		CheapestOta:          cheapestOta,
		AirlineDirect:        airlineDirect,
		CandidatesConsidered: candidateCount,
		Alternatives:         alternatives,
	}
	resp = attachQuotedPriceMeta(resp, session, option, legIndex, extractedBeforeQuote)
	reconcileDualBookingOffers(&resp, session, option, legIndex)
	return resp, event, true
}

// reconcileDualBookingOffers fixes dual-compare UX: airline template pricing vs verified OTAs,
// and drops broken Skyscanner deeplinks.
func reconcileDualBookingOffers(resp *BookingResolveResponse, session *SearchSession, option *FlightOption, legIndex int) {
	if resp == nil || option == nil {
		return
	}
	applyAirlinePrefillPricing(resp, session, option, legIndex)
	if resp.CheapestOta != nil && resp.CheapestOta.URL != "" {
		if search.IsTransportDeeplink(resp.CheapestOta.URL) && !search.IsValidSkyscannerDeeplink(resp.CheapestOta.URL) {
			resp.CheapestOta.URL = ""
		}
	}
	if resp.CheapestOta != nil && resp.CheapestOta.URL == "" {
		resp.CheapestOta = nil
	}
	if resp.CheapestOta == nil && resp.Offer != nil && resp.Offer.URL == "" && resp.AirlineDirect != nil {
		resp.Offer = resp.AirlineDirect
	}
}

// applyAirlinePrefillPricing labels airline search-form URLs as airline_direct_prefill and
// attaches the itinerary/session search quote when no airline-scraped fare is present.
// Prefill is not a verified airline checkout — UI badges treat it as non-comparable — but
// the search quote is a real fare for this itinerary and must not render as "—".
func applyAirlinePrefillPricing(resp *BookingResolveResponse, session *SearchSession, option *FlightOption, legIndex int) {
	if resp == nil || resp.AirlineDirect == nil || strings.TrimSpace(resp.AirlineDirect.URL) == "" {
		return
	}
	if !isAffiliateTemplateBookingURL(resp.AirlineDirect.URL) && resp.AirlineDirect.PriceLabel != "airline_direct_prefill" {
		return
	}
	resp.AirlineDirect.PriceLabel = "airline_direct_prefill"
	if resp.AirlineDirect.Price != nil && *resp.AirlineDirect.Price > 0 && strings.TrimSpace(resp.AirlineDirect.Currency) != "" {
		return
	}
	q := quoteBindingFromOption(session, option, legIndex)
	if q.Amount <= 0 || strings.TrimSpace(q.Currency) == "" {
		return
	}
	amt := q.Amount
	resp.AirlineDirect.Price = &amt
	resp.AirlineDirect.Currency = q.Currency
}

func pickDualBookingOffers(
	sourceOffers []bookingmatch.BookingOffer,
	gf2Offers []bookingmatch.BookingOffer,
	matchResult *bookingmatch.MatchResult,
	session *SearchSession,
	option *FlightOption,
	legIndex, segmentIndex int,
	fp string,
	normalize bookingmatch.PriceNormalizer,
) (primary, cheapestOta, airlineDirect *bookingmatch.BookingOffer) {
	cheapestOta = pickCheapestOTAOffer(sourceOffers, matchResult, session, option, legIndex, segmentIndex, normalize)
	airlineDirect = pickAirlineDirectOffer(sourceOffers, gf2Offers, session, option, legIndex, segmentIndex, fp, normalize)
	switch {
	case cheapestOta != nil:
		primary = cheapestOta
	case airlineDirect != nil:
		primary = airlineDirect
	default:
		primary = selectBestBookingOffer(sourceOffers, matchResult, session, option, legIndex, normalize)
	}
	return primary, cheapestOta, airlineDirect
}

func webVerifiedBookingOffers(all []bookingmatch.BookingOffer, match *bookingmatch.MatchResult) []bookingmatch.BookingOffer {
	if match == nil || len(all) == 0 {
		return nil
	}
	webURL := map[string]struct{}{}
	addWeb := func(o bookingmatch.BookingOffer) {
		if o.VerificationStatus != bookingmatch.StatusVerifiedExact {
			return
		}
		if u := strings.ToLower(strings.TrimSpace(o.URL)); u != "" {
			webURL[u] = struct{}{}
		}
	}
	for _, o := range match.Offers {
		addWeb(o)
	}
	if match.BestOffer != nil {
		addWeb(*match.BestOffer)
	}
	if len(webURL) == 0 {
		return nil
	}
	var out []bookingmatch.BookingOffer
	for _, o := range all {
		if _, ok := webURL[strings.ToLower(strings.TrimSpace(o.URL))]; ok {
			out = append(out, o)
		}
	}
	return out
}

func normalizedBookingOfferPrice(o bookingmatch.BookingOffer, normalize bookingmatch.PriceNormalizer) (float64, bool) {
	if normalize == nil {
		normalize = bookingMatchPriceNormalizer()
	}
	if o.Price == nil || *o.Price <= 0 {
		return 0, false
	}
	from := o.Currency
	if from == "" {
		from = bookingmatch.DefaultCompareCurrency
	}
	amount, cur := normalize(*o.Price, from, bookingmatch.DefaultCompareCurrency)
	if amount <= 0 {
		return 0, false
	}
	if cur == "" {
		cur = bookingmatch.DefaultCompareCurrency
	}
	return amount, true
}

// selectBestFromVerifiedOffers prefers web-extracted checkout prices over GF2 listing metadata,
// then quote-matching fares, then the lowest verified price.
func selectBestFromVerifiedOffers(all []bookingmatch.BookingOffer, match *bookingmatch.MatchResult, session *SearchSession, option *FlightOption, legIndex int, normalize bookingmatch.PriceNormalizer) *bookingmatch.BookingOffer {
	if len(all) == 0 {
		return nil
	}
	quote := quoteBindingForMatch(session, option, legIndex)

	webOffers := webVerifiedBookingOffers(all, match)
	var webBest, gf2Best, overallBest *bookingmatch.BookingOffer
	if len(webOffers) > 0 {
		webBest = bookingmatch.SelectBestOffer(webOffers, normalize, quote)
	}
	gf2Only := filterOffersNotIn(webOffers, all)
	if len(gf2Only) > 0 {
		gf2Best = bookingmatch.SelectBestOffer(gf2Only, normalize, quote)
	}
	overallBest = bookingmatch.SelectBestOffer(all, normalize, quote)

	switch {
	case webBest != nil && gf2Best != nil:
		wNorm, wOk := normalizedBookingOfferPrice(*webBest, normalize)
		gNorm, gOk := normalizedBookingOfferPrice(*gf2Best, normalize)
		if wOk && gOk {
			if gNorm < wNorm {
				return gf2Best
			}
			return webBest
		}
		if wOk {
			return webBest
		}
		if gOk {
			return gf2Best
		}
		return webBest
	case webBest != nil:
		return webBest
	case gf2Best != nil:
		return gf2Best
	default:
		return overallBest
	}
}

// selectBestBookingOffer picks the best verified offer and may swap in airline direct when it
// beats a marked-up OTA (legacy single-offer path).
func selectBestBookingOffer(all []bookingmatch.BookingOffer, match *bookingmatch.MatchResult, session *SearchSession, option *FlightOption, legIndex int, normalize bookingmatch.PriceNormalizer) *bookingmatch.BookingOffer {
	best := selectBestFromVerifiedOffers(all, match, session, option, legIndex, normalize)
	if best == nil {
		return nil
	}
	q := quoteBindingFromOption(session, option, legIndex)
	carrier := marketingCarrierForLegIndex(option, legIndex)
	return preferAirlineDirectWhenCheaperThanMarkedUpOTA(best, all, q, carrier, normalize)
}

func offersExcludingAirlineDirect(all []bookingmatch.BookingOffer, carrier string) []bookingmatch.BookingOffer {
	if carrier == "" {
		return all
	}
	out := make([]bookingmatch.BookingOffer, 0, len(all))
	for _, o := range all {
		if airlineDomainForCarrier(o.Domain, carrier) || airlineDomainForCarrier(o.Provider, carrier) {
			continue
		}
		out = append(out, o)
	}
	return out
}

func pickCheapestOTAOffer(all []bookingmatch.BookingOffer, match *bookingmatch.MatchResult, session *SearchSession, option *FlightOption, legIndex, segmentIndex int, normalize bookingmatch.PriceNormalizer) *bookingmatch.BookingOffer {
	carrier := marketingCarrierForScope(option, legIndex, segmentIndex)
	otaOffers := offersExcludingAirlineDirect(all, carrier)
	return selectBestFromVerifiedOffers(otaOffers, match, session, option, legIndex, normalize)
}

func pickAirlineDirectOffer(verified []bookingmatch.BookingOffer, gf2Raw []bookingmatch.BookingOffer, session *SearchSession, option *FlightOption, legIndex, segmentIndex int, fp string, normalize bookingmatch.PriceNormalizer) *bookingmatch.BookingOffer {
	carrier := marketingCarrierForScope(option, legIndex, segmentIndex)
	if carrier == "" {
		return nil
	}
	var airlineVerified []bookingmatch.BookingOffer
	collect := func(o bookingmatch.BookingOffer) {
		if !airlineDomainForCarrier(o.Domain, carrier) && !airlineDomainForCarrier(o.Provider, carrier) {
			return
		}
		if isAffiliateTemplateBookingURL(o.URL) {
			return
		}
		if o.VerificationStatus != bookingmatch.StatusVerifiedExact {
			return
		}
		if err := bookingmatch.ValidateBookingURL(o.URL); err != nil {
			return
		}
		airlineVerified = append(airlineVerified, o)
	}
	for _, o := range verified {
		collect(o)
	}
	// GF2 may attach airline checkout URLs that were filtered from verified set.
	for _, o := range gf2Raw {
		collect(o)
	}
	if len(airlineVerified) > 0 {
		quote := quoteBindingForMatch(session, option, legIndex)
		return bookingmatch.SelectBestOffer(airlineVerified, normalize, quote)
	}
	tplLeg := legIndex
	if tplLeg < 0 {
		tplLeg = 0
	}
	if u := BuildLegAirlineDirectURL(session, option, tplLeg, segmentIndex, "", ""); u != "" {
		quote := quoteBindingFromOption(session, option, legIndex)
		if offer := gf2PartnerOfferFromQuoteURL(u, fp, quote); offer != nil {
			offer.URLType = bookingmatch.URLTypeExactSearch
			applySearchQuoteToOffer(offer, quote)
			return offer
		}
	}
	return nil
}

func publicBookingOfferFromPick(o *bookingmatch.BookingOffer, gf2 []bookingmatch.BookingOffer, semanticLabel string, hadMultiple bool) *PublicBookingOffer {
	if o == nil {
		return nil
	}
	offer := publicOfferFromMatch(o, hadMultiple)
	if offer == nil {
		return nil
	}
	fromGF2 := bookingOfferInGF2Sources(o, gf2)
	switch semanticLabel {
	case "cheapest_ota":
		if fromGF2 && offer.Price != nil {
			offer.PriceLabel = "google_flights_partner"
		} else if offer.Price != nil {
			if hadMultiple {
				offer.PriceLabel = "cheapest_matching_offer"
			} else {
				offer.PriceLabel = "partner_checkout_price"
			}
		} else {
			offer.PriceLabel = semanticLabel
		}
	default:
		offer.PriceLabel = semanticLabel
	}
	return offer
}

func filterOffersNotIn(subset, all []bookingmatch.BookingOffer) []bookingmatch.BookingOffer {
	inSubset := map[string]struct{}{}
	for _, o := range subset {
		if u := strings.ToLower(strings.TrimSpace(o.URL)); u != "" {
			inSubset[u] = struct{}{}
		}
	}
	var out []bookingmatch.BookingOffer
	for _, o := range all {
		u := strings.ToLower(strings.TrimSpace(o.URL))
		if u == "" {
			continue
		}
		if _, ok := inSubset[u]; !ok {
			out = append(out, o)
		}
	}
	return out
}

func bookingOfferInGF2Sources(offer *bookingmatch.BookingOffer, gf2 []bookingmatch.BookingOffer) bool {
	if offer == nil {
		return false
	}
	for i := range gf2 {
		if bookingOfferSameURL(offer, &gf2[i]) {
			return true
		}
	}
	return false
}

func bookingOfferSameURL(a, b *bookingmatch.BookingOffer) bool {
	if a == nil || b == nil {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(a.URL), strings.TrimSpace(b.URL))
}

var errBookingSearchUnavailable = errors.New("web search not configured")

func canonicalItineraryForOption(option *FlightOption, legIndex int, segmentIndex int) (search.CanonicalItinerary, error) {
	if option == nil {
		return search.CanonicalItinerary{}, fmt.Errorf("missing option")
	}
	if legIndex >= 0 && segmentIndex >= 0 {
		if legIndex >= len(option.Legs) {
			return search.CanonicalItinerary{}, fmt.Errorf("legIndex out of range")
		}
		segs := option.Legs[legIndex].Segments
		if segmentIndex >= len(segs) {
			return search.CanonicalItinerary{}, fmt.Errorf("segmentIndex out of range")
		}
		single := &FlightOption{
			Legs:   []FlightLeg{{Segments: []FlightSegment{segs[segmentIndex]}}},
			Source: option.Source,
			Price:  option.Price,
		}
		pr := providerResultFromFlightOption(single)
		sub := search.BuildCanonicalItinerary(pr)
		if len(sub.Segments) == 0 {
			return search.CanonicalItinerary{}, fmt.Errorf("segment has no identity")
		}
		sub.StopsCount = 0
		return sub, nil
	}
	// Always rebuild from leg segments so booking uses corrected flight identity
	// (stored canonicalItinerary may predate carrier/name normalization fixes).
	pr := providerResultFromFlightOption(option)
	base := search.BuildCanonicalItinerary(pr)
	if len(base.Segments) == 0 {
		return search.CanonicalItinerary{}, fmt.Errorf("itinerary has no segments")
	}
	if legIndex < 0 {
		return base, nil
	}
	if legIndex >= len(base.Legs) {
		return search.CanonicalItinerary{}, fmt.Errorf("legIndex out of range")
	}
	leg := base.Legs[legIndex]
	if len(leg.Segments) == 0 {
		return search.CanonicalItinerary{}, fmt.Errorf("leg has no segments")
	}
	sub := search.CanonicalItinerary{
		Legs:   []search.CanonicalLeg{leg},
		Source: base.Source,
		Price:  base.Price,
	}
	sub.Segments = append([]search.CanonicalSegment(nil), leg.Segments...)
	sub.StopsCount = leg.StopsCount
	if sub.StopsCount == 0 && len(sub.Segments) > 1 {
		sub.StopsCount = len(sub.Segments) - 1
	}
	return sub, nil
}

func bookingResolveCacheKey(fp string, legIndex int, segmentIndex int) string {
	if legIndex < 0 {
		return fp
	}
	if segmentIndex >= 0 {
		return fmt.Sprintf("%s:leg:%d:seg:%d", fp, legIndex, segmentIndex)
	}
	return fmt.Sprintf("%s:leg:%d", fp, legIndex)
}

func getCachedBookingResolve(key string) (BookingResolveResponse, bool) {
	if key == "" {
		return BookingResolveResponse{}, false
	}
	if v, ok := bookingResolveCache.Load(key); ok {
		e := v.(bookingResolveCacheEntry)
		if time.Now().Before(e.expiresAt) {
			return e.resp, true
		}
		bookingResolveCache.Delete(key)
	}
	return BookingResolveResponse{}, false
}

func setCachedBookingResolve(key string, resp BookingResolveResponse, ttl time.Duration) {
	if key == "" || ttl <= 0 {
		return
	}
	bookingResolveCache.Store(key, bookingResolveCacheEntry{
		resp:      resp,
		expiresAt: time.Now().Add(ttl),
	})
}

func cacheTTLForStatus(status string) time.Duration {
	switch status {
	case BookingResolveVerified:
		if webBookingMatchEnabled() {
			return 5 * time.Minute
		}
		return bookingResolveCacheTTL
	case BookingResolveNotFound:
		// Do not cache misses. Try again must re-resolve; a 5-minute negative
		// cache made booking look permanently broken after the first failure.
		return 0
	default:
		return 0
	}
}

func publicOfferFromMatch(o *bookingmatch.BookingOffer, hadMultipleVerified bool) *PublicBookingOffer {
	if o == nil {
		return nil
	}
	if err := bookingmatch.ValidateBookingURL(o.URL); err != nil {
		return nil
	}
	provider := strings.TrimSpace(o.Domain)
	if provider == "" {
		provider = strings.TrimSpace(o.Provider)
	}
	priceLabel := ""
	if o.Price != nil {
		if hadMultipleVerified {
			priceLabel = "cheapest_matching_offer"
		} else {
			priceLabel = "best_matching_price"
		}
	}
	return &PublicBookingOffer{
		Provider:        provider,
		Domain:          o.Domain,
		URL:             o.URL,
		URLType:         string(o.URLType),
		Price:           o.Price,
		Currency:        o.Currency,
		MatchConfidence: o.MatchScore,
		PriceLabel:      priceLabel,
		CheckedAt:       o.CheckedAt.UTC().Format(time.RFC3339),
	}
}

func sameBookingURL(a, b string) bool {
	return strings.EqualFold(strings.TrimSpace(a), strings.TrimSpace(b))
}

// scopedCarriersUniform is true when every segment in the booking scope shares one carrier.
func scopedCarriersUniform(option *FlightOption, legIndex, segmentIndex int) bool {
	if option == nil {
		return false
	}
	var codes []string
	consider := func(leg FlightLeg, onlySeg int) {
		for i, seg := range leg.Segments {
			if onlySeg >= 0 && i != onlySeg {
				continue
			}
			if c := search.LookupAirlineIATA(seg.MarketingCarrier.Code); c != "" {
				codes = append(codes, c)
			}
		}
	}
	if legIndex >= 0 && legIndex < len(option.Legs) {
		consider(option.Legs[legIndex], segmentIndex)
	} else {
		for _, leg := range option.Legs {
			consider(leg, -1)
		}
	}
	if len(codes) == 0 {
		return false
	}
	first := codes[0]
	for _, c := range codes[1:] {
		if c != first {
			return false
		}
	}
	return true
}

// publicAirlineDirectPrefillOffer builds an airline calendar/search URL offer when
// partner checkout is unavailable (route+dates only — fare not guaranteed).
func publicAirlineDirectPrefillOffer(
	session *SearchSession,
	option *FlightOption,
	legIndex, segmentIndex int,
	fp string,
) *PublicBookingOffer {
	// One airline site cannot sell a mix (e.g. Austrian out + Bluebird back).
	if !scopedCarriersUniform(option, legIndex, segmentIndex) {
		return nil
	}
	prefill := bookingPrefillURL(session, option, legIndex, segmentIndex)
	if prefill == "" || !isAffiliateTemplateBookingURL(prefill) || search.IsMetaSearchAggregatorURL(prefill) {
		return nil
	}
	raw := gf2PartnerOfferFromURL(prefill, fp)
	offer := publicOfferFromMatch(raw, false)
	if offer == nil {
		return nil
	}
	offer.PriceLabel = "airline_direct_prefill"
	offer.MatchConfidence = 0
	fillPublicOfferSearchQuote(offer, session, option, legIndex)
	return offer
}

// fillPublicOfferSearchQuote copies the itinerary/session fare onto a public offer when
// the offer has no price yet (airline prefill / search-form links).
func fillPublicOfferSearchQuote(offer *PublicBookingOffer, session *SearchSession, option *FlightOption, legIndex int) {
	if offer == nil {
		return
	}
	if offer.Price != nil && *offer.Price > 0 && strings.TrimSpace(offer.Currency) != "" {
		return
	}
	q := quoteBindingFromOption(session, option, legIndex)
	if q.Amount <= 0 || strings.TrimSpace(q.Currency) == "" {
		return
	}
	amt := q.Amount
	offer.Price = &amt
	offer.Currency = q.Currency
}

func acquireBookingResolveSlot(ctx context.Context) error {
	select {
	case bookingResolveSem <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func releaseBookingResolveSlot() {
	select {
	case <-bookingResolveSem:
	default:
	}
}

func resolveBookingOffer(ctx context.Context, session *SearchSession, option *FlightOption, legIndex int, segmentIndex int, force bool) BookingResolveResponse {
	it, err := canonicalItineraryForOption(option, legIndex, segmentIndex)
	if err != nil {
		return BookingResolveResponse{
			Found:   false,
			Status:  BookingResolveInvalidItinerary,
			Message: "Could not build itinerary identity for this flight.",
		}
	}
	fp := search.CanonicalItineraryFingerprint(it)
	cacheKey := bookingResolveCacheKey(fp, legIndex, segmentIndex)
	if !force {
		if cached, ok := getCachedBookingResolve(cacheKey); ok {
			return cached
		}
	}

	waitEntry, leader := beginInflightResolve(cacheKey)
	if !leader {
		select {
		case <-waitEntry.done:
		case <-ctx.Done():
			return BookingResolveResponse{
				Found:                false,
				Status:               BookingResolveTimeout,
				ItineraryFingerprint: fp,
				Message:              "Booking search timed out. Please try again.",
			}
		}
		if waitEntry.resp != nil {
			return *waitEntry.resp
		}
		if !force {
			if cached, ok := getCachedBookingResolve(cacheKey); ok {
				return cached
			}
		}
		return BookingResolveResponse{
			Found:                false,
			Status:               BookingResolveSearchUnavailable,
			ItineraryFingerprint: fp,
			Message:              "Booking search is temporarily unavailable.",
		}
	}

	defer finishInflightResolve(cacheKey, waitEntry)

	if err := acquireBookingResolveSlot(ctx); err != nil {
		resp := BookingResolveResponse{
			Found:                false,
			Status:               BookingResolveTimeout,
			ItineraryFingerprint: fp,
			Message:              "Booking search timed out. Please try again.",
		}
		waitEntry.resp = &resp
		return resp
	}
	defer releaseBookingResolveSlot()

	if !force {
		if cached, ok := getCachedBookingResolve(cacheKey); ok {
			waitEntry.resp = &cached
			return cached
		}
	}

	resp := runBookingMatch(ctx, session, option, it, fp, legIndex, segmentIndex)
	waitEntry.resp = &resp
	if ttl := cacheTTLForStatus(resp.Status); ttl > 0 {
		setCachedBookingResolve(cacheKey, resp, ttl)
	}
	return resp
}

func beginInflightResolve(key string) (*inflightResolveEntry, bool) {
	entry := &inflightResolveEntry{done: make(chan struct{})}
	actual, loaded := bookingResolveInflight.LoadOrStore(key, entry)
	if loaded {
		return actual.(*inflightResolveEntry), false
	}
	return entry, true
}

func finishInflightResolve(key string, entry *inflightResolveEntry) {
	close(entry.done)
	bookingResolveInflight.Delete(key)
}

// storedSessionBookingURL is the seller redirect captured while the results page
// was open. Google rematch cannot see these cards: the scrape often has times and
// no carrier, so the fingerprint never hits a Google itinerary.
func storedSessionBookingURL(option *FlightOption, legIndex int) string {
	if option == nil || !isOTAScrapedSource(option.Source) {
		return ""
	}
	cands := make([]string, 0, 3)
	if legIndex >= 0 {
		if u := legDeepLink(option, legIndex); u != "" {
			cands = append(cands, u)
		}
	}
	cands = append(cands, option.DeepLink, option.BookingURL)
	for _, c := range cands {
		u := strings.TrimSpace(c)
		if u == "" {
			continue
		}
		if search.IsTransportDeeplink(u) || search.IsLikelyPartnerCheckoutURL(u) {
			return u
		}
	}
	return ""
}

func sessionBookingResponse(session *SearchSession, option *FlightOption, fp, rawURL string, legIndex, segmentIndex int) (BookingResolveResponse, bool) {
	raw := gf2PartnerOfferFromURL(rawURL, fp)
	offer := publicOfferFromMatch(raw, false)
	if offer == nil {
		return BookingResolveResponse{}, false
	}
	if option != nil && option.Price.Amount > 0 {
		p := option.Price.Amount
		offer.Price = &p
		offer.Currency = option.Price.Currency
	}
	if option != nil {
		if v := strings.TrimSpace(option.VendorName); v != "" && !strings.EqualFold(v, option.Source) && !strings.EqualFold(v, "skyscanner") {
			offer.Provider = v
		}
	}
	fillPublicOfferSearchQuote(offer, session, option, legIndex)
	label, message := sessionBookingHandoffMeta(rawURL)
	offer.PriceLabel = label
	ota := *offer
	resp := BookingResolveResponse{
		Found:                true,
		Status:               BookingResolveVerified,
		ItineraryFingerprint: fp,
		Offer:                &ota,
		CheapestOta:          &ota,
		Message:              message,
	}
	return resp, true
}

// sessionBookingHandoffMeta labels scrape/MCP deep links honestly: Kiwi /u/ opens a
// booking cart; World Airfares /r/ opens their itinerary search handoff (not checkout).
func sessionBookingHandoffMeta(rawURL string) (priceLabel, message string) {
	u := strings.ToLower(strings.TrimSpace(rawURL))
	switch {
	case strings.Contains(u, "mcp.worldairfares.com/r/") || strings.Contains(u, "worldairfares.com/flights/search"):
		return "itinerary_handoff", "Opens World Airfares with this itinerary selected — confirm the fare before you pay (not a final checkout page)."
	case strings.Contains(u, "kiwi.com/u/") || (strings.Contains(u, "kiwi.com") && strings.Contains(u, "/booking")):
		return "partner_checkout_price", "Opens the Kiwi booking page for this itinerary with the search price."
	default:
		return "partner_checkout_price", "Opens the booking page from the site that showed this fare."
	}
}

func isAirlineOnlyPrefillLabel(label string) bool {
	switch strings.ToLower(strings.TrimSpace(label)) {
	case "airline_direct", "airline_direct_prefill":
		return true
	default:
		return false
	}
}

func isPartnerHandoffLabel(label string) bool {
	switch strings.ToLower(strings.TrimSpace(label)) {
	case "partner_checkout_price", "itinerary_handoff", "cheapest_ota", "cheapest_matching_offer",
		"google_flights_partner", "best_matching_price", "session_booking", "search_prefill":
		return true
	default:
		return false
	}
}

// normalizePartnerSlotForDual sets cheapestOta from Offer when the API returned a single partner handoff.
func normalizePartnerSlotForDual(resp *BookingResolveResponse) {
	if resp == nil || resp.CheapestOta != nil || resp.Offer == nil {
		return
	}
	if isAirlineOnlyPrefillLabel(resp.Offer.PriceLabel) {
		return
	}
	cp := *resp.Offer
	if cp.PriceLabel == "" || cp.PriceLabel == "session_booking" || isPartnerHandoffLabel(cp.PriceLabel) {
		if cp.PriceLabel == "" || cp.PriceLabel == "session_booking" {
			cp.PriceLabel = "cheapest_ota"
		}
	}
	resp.CheapestOta = &cp
}

// reclassifyAirlineMasqueradingAsOTA moves airline-domain "partners" (e.g. arkia.co.il
// returned by GF2) into airlineDirect so dual Book can attach real OTAs beside them.
func reclassifyAirlineMasqueradingAsOTA(resp *BookingResolveResponse, option *FlightOption, legIndex, segmentIndex int) {
	if resp == nil || option == nil || resp.CheapestOta == nil {
		return
	}
	carrier := marketingCarrierForScope(option, legIndex, segmentIndex)
	if carrier == "" {
		return
	}
	if !airlineDomainForCarrier(resp.CheapestOta.Domain, carrier) && !airlineDomainForCarrier(resp.CheapestOta.Provider, carrier) {
		return
	}
	ad := *resp.CheapestOta
	if isAffiliateTemplateBookingURL(ad.URL) {
		ad.PriceLabel = "airline_direct_prefill"
	} else {
		ad.PriceLabel = "airline_direct"
	}
	resp.AirlineDirect = &ad
	resp.CheapestOta = nil
	if resp.Offer != nil && sameBookingURL(resp.Offer.URL, ad.URL) {
		cp := ad
		resp.Offer = &cp
	}
}

// ensureDualBookingCompanion attaches airline-direct (registry prefill, then GF2) whenever we
// already have a partner/OTA offer and a single-carrier itinerary. Also the reverse: when we
// only have airline-direct, attach a third-party OTA so the UI can show dual Book options.
func ensureDualBookingCompanion(
	ctx context.Context,
	session *SearchSession,
	option *FlightOption,
	it search.CanonicalItinerary,
	fp string,
	legIndex, segmentIndex int,
	resp *BookingResolveResponse,
) {
	if resp == nil || !resp.Found {
		return
	}
	reclassifyAirlineMasqueradingAsOTA(resp, option, legIndex, segmentIndex)
	normalizePartnerSlotForDual(resp)
	if !scopedCarriersUniform(option, legIndex, segmentIndex) {
		ensureOTACompanionWhenAirlineOnly(ctx, session, option, it, fp, legIndex, segmentIndex, resp)
		return
	}
	if resp.CheapestOta == nil {
		ensureOTACompanionWhenAirlineOnly(ctx, session, option, it, fp, legIndex, segmentIndex, resp)
		return
	}
	if resp.AirlineDirect == nil {
		if prefill := publicAirlineDirectPrefillOffer(session, option, legIndex, segmentIndex, fp); prefill != nil && !sameBookingURL(prefill.URL, resp.CheapestOta.URL) {
			resp.AirlineDirect = prefill
			resp.Message = "Compare the partner price with booking on the airline site (route prefilled — verify the fare)."
		}
	}
	supplementAirlineDirectFromGF2(ctx, session, option, it, fp, legIndex, segmentIndex, resp)
	if resp.AirlineDirect != nil && resp.CheapestOta != nil {
		if resp.Message == "Opens the booking page from the site that showed this fare." ||
			strings.HasPrefix(resp.Message, "Opens the partner site") {
			resp.Message = "Compare the partner price with booking on the airline site."
		}
	}
	applyAirlinePrefillPricing(resp, session, option, legIndex)
}

// ensureOTACompanionWhenAirlineOnly restores dual Book when resolve only found airline-direct
// (common on per-hop segment booking after GF2 OTA was empty on the first pass).
func ensureOTACompanionWhenAirlineOnly(
	ctx context.Context,
	session *SearchSession,
	option *FlightOption,
	it search.CanonicalItinerary,
	fp string,
	legIndex, segmentIndex int,
	resp *BookingResolveResponse,
) {
	if resp == nil || resp.CheapestOta != nil {
		return
	}
	if resp.AirlineDirect == nil {
		if resp.Offer != nil && isAirlineOnlyPrefillLabel(resp.Offer.PriceLabel) {
			cp := *resp.Offer
			resp.AirlineDirect = &cp
		} else if resp.Offer != nil && option != nil {
			// GF2 sometimes returns the airline domain as the only "partner" — reclassify.
			carrier := marketingCarrierForScope(option, legIndex, segmentIndex)
			if airlineDomainForCarrier(resp.Offer.Domain, carrier) || airlineDomainForCarrier(resp.Offer.Provider, carrier) {
				cp := *resp.Offer
				if isAffiliateTemplateBookingURL(cp.URL) {
					cp.PriceLabel = "airline_direct_prefill"
				} else {
					cp.PriceLabel = "airline_direct"
				}
				resp.AirlineDirect = &cp
				resp.Offer = &cp
			} else {
				return
			}
		} else {
			return
		}
	}
	airlineURL := resp.AirlineDirect.URL
	normalize := bookingMatchPriceNormalizer()

	// Same itinerary booked via another source (Kiwi / World Airfares) is attached at
	// merge time as SellerOptions — prefer those deep links over rematching GF2.
	if attachSellerOptionOTAs(option, resp, airlineURL, session, legIndex) {
		applyAirlinePrefillPricing(resp, session, option, legIndex)
		return
	}

	// Prefer the scrape-attached booking-stage handoff (Skyscanner transport_deeplink,
	// Kiwi /booking, Trip.com, …) over airline search prefills. For true multi-carrier
	// separate tickets, scopedCarriersUniform(option,-1,-1) is false and we skip the
	// full-trip URL on a single hop. Same-carrier RT / uniform itineraries keep the
	// session deeplink even when the UI resolves per direction (GF2 hop cards).
	trySession := func(li, si int) bool {
		u := storedSessionBookingURL(option, li)
		if u == "" || sameBookingURL(u, airlineURL) {
			return false
		}
		sessResp, ok := sessionBookingResponse(session, option, fp, u, li, si)
		if !ok || sessResp.CheapestOta == nil {
			return false
		}
		resp.CheapestOta = sessResp.CheapestOta
		resp.Offer = sessResp.CheapestOta
		resp.Message = "Compare the partner price with booking on the airline site."
		return true
	}
	if legIndex < 0 && segmentIndex < 0 {
		if trySession(-1, -1) {
			return
		}
	} else if scopedCarriersUniform(option, -1, -1) {
		if trySession(legIndex, segmentIndex) || trySession(-1, -1) {
			return
		}
	}

	gf2Offers, err := bookingGF2OffersResolver(ctx, session, option, it, legIndex, segmentIndex)
	if err == nil && len(gf2Offers) > 0 {
		ota := pickCheapestOTAOffer(gf2CheckoutOffers(gf2Offers), nil, session, option, legIndex, segmentIndex, normalize)
		if ota != nil {
			pub := publicBookingOfferFromPick(ota, gf2Offers, "cheapest_ota", false)
			if pub != nil && !sameBookingURL(pub.URL, airlineURL) {
				resp.CheapestOta = pub
				resp.Offer = pub
				resp.Message = "Compare the partner price with booking on the airline site."
				applyAirlinePrefillPricing(resp, session, option, legIndex)
				return
			}
		}
	}

	// Last resort: honest Kiwi (or listing) search handoff so airline-only GF rows
	// still show a third-party option with the search quote as a price preview.
	if handoff := publicPartnerSearchHandoffOffer(session, option, legIndex, segmentIndex, fp); handoff != nil &&
		!sameBookingURL(handoff.URL, airlineURL) {
		resp.CheapestOta = handoff
		resp.Offer = handoff
		resp.Message = "Compare booking on the airline site with a third-party search (confirm the fare — checkout price may differ)."
		applyAirlinePrefillPricing(resp, session, option, legIndex)
	}
}

// publicPartnerSearchHandoffOffer builds a free third-party search URL (Kiwi results,
// or the option's own seller listing) when no matched OTA checkout exists. Price is the
// itinerary search quote — not a guaranteed checkout fare.
func publicPartnerSearchHandoffOffer(
	session *SearchSession,
	option *FlightOption,
	legIndex, segmentIndex int,
	fp string,
) *PublicBookingOffer {
	var rawURL string
	if listing := otaListingPrefillURL(option, legIndex); listing != "" {
		rawURL = listing
	}
	if rawURL == "" {
		origin, dest, dep, ret := partnerHandoffRoute(session, option, legIndex, segmentIndex)
		rawURL = buildKiwiSearchHandoffURL(origin, dest, dep, ret)
	}
	if rawURL == "" {
		return nil
	}
	if err := bookingmatch.ValidateBookingURL(rawURL); err != nil {
		return nil
	}
	if search.IsMetaSearchAggregatorURL(rawURL) {
		return nil
	}
	raw := gf2PartnerOfferFromURL(rawURL, fp)
	offer := publicOfferFromMatch(raw, false)
	if offer == nil {
		return nil
	}
	offer.PriceLabel = "search_prefill"
	offer.MatchConfidence = 0
	if strings.Contains(strings.ToLower(rawURL), "kiwi.com") {
		offer.Provider = "Kiwi"
		offer.Domain = "kiwi.com"
	}
	fillPublicOfferSearchQuote(offer, session, option, legIndex)
	return offer
}

// partnerHandoffRoute picks origin/dest/dates for a third-party search handoff.
func partnerHandoffRoute(session *SearchSession, option *FlightOption, legIndex, segmentIndex int) (origin, dest, dep, ret string) {
	if legIndex >= 0 && option != nil && legIndex < len(option.Legs) {
		leg := option.Legs[legIndex]
		if segmentIndex >= 0 && segmentIndex < len(leg.Segments) {
			origin, dest, dep = routeFromFlightSegment(leg.Segments[segmentIndex])
		} else {
			origin, dest, dep = routeFromFlightLeg(leg)
		}
		return origin, dest, dep, ""
	}
	return bookingRouteFromSessionOption(session, option)
}

// attachSellerOptionOTAs promotes cross-source booking URLs (from codeshare/source merge)
// into cheapestOta + alternatives so airline-only GF2 rows still show top OTAs.
func attachSellerOptionOTAs(
	option *FlightOption,
	resp *BookingResolveResponse,
	airlineURL string,
	session *SearchSession,
	legIndex int,
) bool {
	if option == nil || resp == nil || len(option.SellerOptions) == 0 {
		return false
	}
	type cand struct {
		offer PublicBookingOffer
		price float64
	}
	var cands []cand
	for _, s := range option.SellerOptions {
		u := strings.TrimSpace(s.BookingURL)
		if u == "" || sameBookingURL(u, airlineURL) {
			continue
		}
		if err := bookingmatch.ValidateBookingURL(u); err != nil {
			continue
		}
		if search.IsMetaSearchAggregatorURL(u) {
			continue
		}
		carrier := marketingCarrierForScope(option, legIndex, -1)
		host := providerDomainFromURL(u)
		if airlineDomainForCarrier(host, carrier) {
			continue
		}
		label, _ := sessionBookingHandoffMeta(u)
		provider := strings.TrimSpace(s.VendorName)
		if provider == "" {
			provider = strings.TrimSpace(s.Provider)
		}
		if provider == "" {
			provider = host
		}
		offer := PublicBookingOffer{
			Provider:        provider,
			Domain:          host,
			URL:             u,
			URLType:         string(bookingmatch.URLTypeExactBooking),
			MatchConfidence: 90,
			PriceLabel:      label,
			CheckedAt:       time.Now().UTC().Format(time.RFC3339),
		}
		if s.Price.Amount > 0 {
			p := s.Price.Amount
			offer.Price = &p
			offer.Currency = s.Price.Currency
		}
		fillPublicOfferSearchQuote(&offer, session, option, legIndex)
		price := 0.0
		if offer.Price != nil {
			price = *offer.Price
		}
		cands = append(cands, cand{offer: offer, price: price})
	}
	if len(cands) == 0 {
		return false
	}
	sort.SliceStable(cands, func(i, j int) bool {
		a, b := cands[i], cands[j]
		if a.price > 0 && b.price > 0 && a.price != b.price {
			return a.price < b.price
		}
		if (a.price > 0) != (b.price > 0) {
			return a.price > 0
		}
		return strings.ToLower(a.offer.Provider) < strings.ToLower(b.offer.Provider)
	})
	best := cands[0].offer
	resp.CheapestOta = &best
	resp.Offer = &best
	resp.Message = "Compare third-party booking options with the airline site."
	if len(cands) > 1 {
		limit := 2
		if len(cands)-1 < limit {
			limit = len(cands) - 1
		}
		alts := make([]PublicBookingAlternative, 0, limit)
		for _, c := range cands[1 : 1+limit] {
			alt := PublicBookingAlternative{
				Provider: c.offer.Provider,
				Domain:   c.offer.Domain,
				URL:      c.offer.URL,
				Currency: c.offer.Currency,
			}
			if c.offer.Price != nil {
				p := *c.offer.Price
				alt.Price = &p
			}
			alts = append(alts, alt)
		}
		resp.Alternatives = alts
	}
	resp.CandidatesConsidered = dualBookingOptionCount(*resp) + len(option.SellerOptions)
	return true
}

// supplementAirlineDirectFromGF2 fills airlineDirect when a scrape session already has
// a seller handoff but no airline search template (e.g. Austrian has no public URL).
func dualBookingOptionCount(resp BookingResolveResponse) int {
	n := 0
	if resp.CheapestOta != nil {
		n++
	}
	if resp.AirlineDirect != nil {
		n++
	}
	return n
}

func supplementAirlineDirectFromGF2(
	ctx context.Context,
	session *SearchSession,
	option *FlightOption,
	it search.CanonicalItinerary,
	fp string,
	legIndex, segmentIndex int,
	resp *BookingResolveResponse,
) {
	if resp == nil || resp.AirlineDirect != nil || resp.CheapestOta == nil {
		return
	}
	if !scopedCarriersUniform(option, legIndex, segmentIndex) {
		return
	}
	gf2Offers, err := bookingGF2OffersResolver(ctx, session, option, it, legIndex, segmentIndex)
	if err != nil || len(gf2Offers) == 0 {
		return
	}
	normalize := bookingMatchPriceNormalizer()
	ad := pickAirlineDirectOffer(nil, gf2Offers, session, option, legIndex, segmentIndex, fp, normalize)
	if ad == nil {
		return
	}
	airline := publicBookingOfferFromPick(ad, gf2Offers, "airline_direct", false)
	if airline == nil || sameBookingURL(airline.URL, resp.CheapestOta.URL) {
		return
	}
	resp.AirlineDirect = airline
	resp.Message = "Compare the partner price with booking on the airline site."
	applyAirlinePrefillPricing(resp, session, option, legIndex)
}

func runBookingMatch(ctx context.Context, session *SearchSession, option *FlightOption, it search.CanonicalItinerary, fp string, legIndex int, segmentIndex int) (resp BookingResolveResponse) {
	start := time.Now()
	legRoute := legRouteLabel(it)
	normalize := bookingMatchPriceNormalizer()

	defer func() {
		if resp.Found {
			ensureDualBookingCompanion(ctx, session, option, it, fp, legIndex, segmentIndex, &resp)
		}
	}()

	if u := storedSessionBookingURL(option, legIndex); u != "" {
		if sessionResp, ok := sessionBookingResponse(session, option, fp, u, legIndex, segmentIndex); ok {
			resp = sessionResp
			event := "resolve_session_booking"
			if resp.CheapestOta != nil && resp.AirlineDirect != nil {
				event = "resolve_session_booking_dual"
			}
			logBookingResolve(bookingResolveLogEvent{
				Event:                event,
				ItineraryFingerprint: fp,
				LegIndex:             intPtrOrNil(legIndex),
				LegRoute:             legRoute,
				Status:               resp.Status,
				Provider:             resp.Offer.Provider,
				CandidateCount:       dualBookingOptionCount(resp),
				DurationMs:           time.Since(start).Milliseconds(),
			})
			return resp
		}
	}

	var (
		gf2Offers   []bookingmatch.BookingOffer
		gf2Err      error
		otaOffers   []bookingmatch.BookingOffer
		otaErr      error
		matchResult *bookingmatch.MatchResult
		matchErr    error
		wg          sync.WaitGroup
	)

	// Scrape-sourced cards skip the web matcher, but still need GF2 for airline-direct
	// checkout and for dual Book options (cheapest OTA vs airline).
	otaSourced := option != nil && isOTAScrapedSource(option.Source)
	wg.Add(1)
	go func() {
		defer wg.Done()
		gf2Offers, gf2Err = bookingGF2OffersResolver(ctx, session, option, it, legIndex, segmentIndex)
	}()

	if otaSourced {
		wg.Add(1)
		go func() {
			defer wg.Done()
			otaOffers, otaErr = bookingOTAOffersResolver(ctx, session, option, it, legIndex, segmentIndex)
		}()
	}

	if !otaSourced && webBookingMatchEnabled() {
		wg.Add(1)
		go func() {
			defer wg.Done()
			matchResult, matchErr = bookingMatchRunner(ctx, it)
		}()
	}

	wg.Wait()
	_ = otaErr

	// Prefer native OTA partner checkouts when present; still merge GF2 / web.
	mergedGF2 := append([]bookingmatch.BookingOffer{}, otaOffers...)
	mergedGF2 = append(mergedGF2, gf2Offers...)
	gf2Offers = mergedGF2

	offers := collectVerifiedBookingOffers(gf2Offers, matchResult)
	tryResolve := func(sourceOffers []bookingmatch.BookingOffer) (BookingResolveResponse, string, bool) {
		if len(sourceOffers) == 0 && legIndex < 0 {
			return BookingResolveResponse{}, "", false
		}
		hadMultiple := len(sourceOffers) > 1
		primaryPick, cheapestOtaPick, airlineDirectPick := pickDualBookingOffers(
			sourceOffers, gf2Offers, matchResult, session, option, legIndex, segmentIndex, fp, normalize,
		)
		return buildDualBookingResolveResponse(
			primaryPick, cheapestOtaPick, airlineDirectPick,
			gf2Offers, sourceOffers, matchResult, hadMultiple, session, option, legIndex, segmentIndex, fp,
		)
	}

	if resolved, event, ok := tryResolve(offers); ok {
		resp = resolved
		logBookingResolve(bookingResolveLogEvent{
			Event:                event,
			ItineraryFingerprint: fp,
			LegIndex:             intPtrOrNil(legIndex),
			LegRoute:             legRoute,
			Status:               resp.Status,
			Provider:             resp.Offer.Provider,
			CandidateCount:       resp.CandidatesConsidered,
			DurationMs:           time.Since(start).Milliseconds(),
		})
		return resp
	}

	// GF2 partner checkout and airline templates before search prefill (Skyscanner by default).
	if gf2Only := gf2CheckoutOffers(gf2Offers); len(gf2Only) > 0 || legIndex >= 0 {
		source := gf2Only
		if len(source) == 0 {
			source = nil
		}
		if resolved, event, ok := tryResolve(source); ok {
			resp = resolved
			logBookingResolve(bookingResolveLogEvent{
				Event:                event,
				ItineraryFingerprint: fp,
				LegIndex:             intPtrOrNil(legIndex),
				LegRoute:             legRoute,
				Status:               resp.Status,
				Provider:             resp.Offer.Provider,
				CandidateCount:       resp.CandidatesConsidered,
				DurationMs:           time.Since(start).Milliseconds(),
			})
			return resp
		}
	}

	// Prefer verified per-leg GF2 partner checkout over airline search templates on RT rows.
	if legIndex < 0 && option != nil && len(option.Legs) > 1 && !isSellerOTASource(option) && !isOTAScrapedSource(option.Source) {
		if legResp, ok := tryPerLegGF2BookingResolve(ctx, session, option, fp, segmentIndex); ok {
			logBookingResolve(bookingResolveLogEvent{
				Event:                "resolve_verified_per_leg",
				ItineraryFingerprint: fp,
				LegRoute:             legRoute,
				Status:               legResp.Status,
				Provider:             providerFromOffer(legResp.Offer),
				CandidateCount:       legResp.CandidatesConsidered,
				DurationMs:           time.Since(start).Milliseconds(),
			})
			return legResp
		}
	}

	// Sell the fare we showed — not a different store, not a dead deep link.
	// - Seller OTA (Kiwi): primary = that OTA's results/checkout path (ketchup).
	// - Meta scrape (Skyscanner): never listing; airline only when template works.
	// - Airline prefill is secondary for seller-sourced fares (optional shortcut).
	airlinePrefill := publicAirlineDirectPrefillOffer(session, option, legIndex, segmentIndex, fp)
	var listingOffer *PublicBookingOffer
	if listing := otaListingPrefillURL(option, legIndex); listing != "" {
		if raw := gf2PartnerOfferFromURL(listing, fp); raw != nil {
			if o := publicOfferFromMatch(raw, false); o != nil {
				o.PriceLabel = "search_prefill"
				o.MatchConfidence = 0
				listingOffer = o
			}
		}
	}

	sellerSourced := isSellerOTASource(option)
	if sellerSourced && listingOffer != nil {
		resp = BookingResolveResponse{
			Found:                true,
			Status:               BookingResolveVerified,
			ItineraryFingerprint: fp,
			Offer:                listingOffer,
			CheapestOta:          listingOffer,
			Message:              "Opens the partner site with your dates — select this flight and continue to book.",
		}
		event := "resolve_verified_listing"
		if airlinePrefill != nil && !sameBookingURL(airlinePrefill.URL, listingOffer.URL) {
			resp.AirlineDirect = airlinePrefill
			event = "resolve_verified_listing_dual"
		}
		logBookingResolve(bookingResolveLogEvent{
			Event:                event,
			ItineraryFingerprint: fp,
			LegIndex:             intPtrOrNil(legIndex),
			LegRoute:             legRoute,
			Status:               resp.Status,
			Provider:             listingOffer.Provider,
			DurationMs:           time.Since(start).Milliseconds(),
		})
		return resp
	}

	if airlinePrefill != nil {
		resp = BookingResolveResponse{
			Found:                true,
			Status:               BookingResolveVerified,
			ItineraryFingerprint: fp,
			Offer:                airlinePrefill,
			AirlineDirect:        airlinePrefill,
			Message:              "Opens airline site with your route prefilled — select your flight and verify the fare.",
		}
		logBookingResolve(bookingResolveLogEvent{
			Event:                "resolve_verified_prefill",
			ItineraryFingerprint: fp,
			LegIndex:             intPtrOrNil(legIndex),
			LegRoute:             legRoute,
			Status:               resp.Status,
			Provider:             airlinePrefill.Provider,
			DurationMs:           time.Since(start).Milliseconds(),
		})
		return resp
	}

	if listingOffer != nil {
		resp = BookingResolveResponse{
			Found:                true,
			Status:               BookingResolveVerified,
			ItineraryFingerprint: fp,
			Offer:                listingOffer,
			CheapestOta:          listingOffer,
			Message:              "Opens the partner site with your dates — select this flight and continue to book.",
		}
		logBookingResolve(bookingResolveLogEvent{
			Event:                "resolve_verified_listing",
			ItineraryFingerprint: fp,
			LegIndex:             intPtrOrNil(legIndex),
			LegRoute:             legRoute,
			Status:               resp.Status,
			Provider:             listingOffer.Provider,
			DurationMs:           time.Since(start).Milliseconds(),
		})
		return resp
	}

	if len(offers) == 0 && gf2Err != nil && isTransientGF2BookingErr(gf2Err) {
		resp = bookingResolveFailureResponse(fp, gf2Err)
		logBookingResolve(bookingResolveLogEvent{
			Event:                "resolve_failed",
			ItineraryFingerprint: fp,
			LegIndex:             intPtrOrNil(legIndex),
			LegRoute:             legRoute,
			Status:               resp.Status,
			DurationMs:           time.Since(start).Milliseconds(),
			FailureReason:        gf2Err.Error(),
		})
		return resp
	}

	if matchErr != nil && len(offers) == 0 && len(gf2CheckoutOffers(gf2Offers)) == 0 {
		resp = bookingResolveFailureResponse(fp, matchErr)
		logBookingResolve(bookingResolveLogEvent{
			Event:                "resolve_failed",
			ItineraryFingerprint: fp,
			LegIndex:             intPtrOrNil(legIndex),
			LegRoute:             legRoute,
			Status:               resp.Status,
			DurationMs:           time.Since(start).Milliseconds(),
			FailureReason:        matchErr.Error(),
		})
		return resp
	}

	resp = BookingResolveResponse{
		Found:                false,
		Status:               BookingResolveNotFound,
		ItineraryFingerprint: fp,
		Message:              "No verified booking offer found yet",
	}
	logBookingResolve(bookingResolveLogEvent{
		Event:                "resolve_not_found",
		ItineraryFingerprint: fp,
		LegIndex:             intPtrOrNil(legIndex),
		LegRoute:             legRoute,
		Status:               resp.Status,
		DurationMs:           time.Since(start).Milliseconds(),
	})
	return resp
}

func handleBookingResolve(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	start := time.Now()
	var req BookingResolveRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON"})
		return
	}
	sessionID := strings.TrimSpace(req.SessionID)
	optionID := strings.TrimSpace(req.OptionID)
	if sessionID == "" || optionID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "sessionId and optionId are required"})
		return
	}

	resp, option := GetSessionAndOption(sessionID, optionID)
	if resp == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "session not found"})
		return
	}
	if option == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "option not found"})
		return
	}

	legIndex := -1
	if req.LegIndex != nil {
		legIndex = *req.LegIndex
	}
	segmentIndex := -1
	if req.SegmentIndex != nil {
		segmentIndex = *req.SegmentIndex
	}

	if !req.Force {
		if cached, ok := getCachedBookingResolve(bookingResolveCacheKey(
			search.CanonicalItineraryFingerprint(mustCanonicalForLog(option, legIndex, segmentIndex)), legIndex, segmentIndex)); ok {
			logBookingResolve(bookingResolveLogEvent{
				Event:                "resolve_request",
				SessionID:            sessionID,
				OptionID:             optionID,
				ItineraryFingerprint: cached.ItineraryFingerprint,
				Status:               cached.Status,
				CacheHit:             true,
				DurationMs:           time.Since(start).Milliseconds(),
			})
			code := http.StatusOK
			if cached.PriceMismatch {
				code = http.StatusConflict
			}
			writeJSON(w, code, cached)
			return
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), bookingResolveTimeout)
	defer cancel()

	out := resolveBookingOffer(ctx, &resp.Session, option, legIndex, segmentIndex, req.Force)
	statusCode := http.StatusOK
	if out.Status == BookingResolveInvalidItinerary {
		statusCode = http.StatusBadRequest
	} else if out.PriceMismatch {
		// 409 Conflict: body still returned so the UI can show the mismatch callout.
		statusCode = http.StatusConflict
	}
	logBookingResolve(bookingResolveLogEvent{
		Event:                "resolve_request",
		SessionID:            sessionID,
		OptionID:             optionID,
		ItineraryFingerprint: out.ItineraryFingerprint,
		Status:               out.Status,
		Provider:             providerFromOffer(out.Offer),
		DurationMs:           time.Since(start).Milliseconds(),
	})
	writeJSON(w, statusCode, out)
}

func providerFromOffer(o *PublicBookingOffer) string {
	if o == nil {
		return ""
	}
	return o.Provider
}

func bookingResolveFailureResponse(fp string, err error) BookingResolveResponse {
	resp := BookingResolveResponse{
		Found:                false,
		ItineraryFingerprint: fp,
		Message:              "Booking search is temporarily unavailable.",
		Status:               BookingResolveSearchUnavailable,
	}
	if err == nil {
		return resp
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		resp.Status = BookingResolveTimeout
		resp.Message = "Booking search timed out. Please try again."
	} else if errors.Is(err, errBookingSearchUnavailable) {
		resp.Message = "Exact-flight booking search is not configured on this server."
	} else if search.IsGF2RateLimitError(err) {
		resp.Message = "Booking lookup is busy. Please try again in a moment."
	}
	return resp
}

func mustCanonicalForLog(option *FlightOption, legIndex int, segmentIndex int) search.CanonicalItinerary {
	it, err := canonicalItineraryForOption(option, legIndex, segmentIndex)
	if err != nil {
		return search.CanonicalItinerary{}
	}
	return it
}

// tryPerLegGF2BookingResolve resolves partner checkout for each leg when a combined
// round-trip GF2 fingerprint has no single booking_token (common on Google Flights rows).
func tryPerLegGF2BookingResolve(
	ctx context.Context,
	session *SearchSession,
	option *FlightOption,
	fp string,
	segmentIndex int,
) (BookingResolveResponse, bool) {
	if option == nil || len(option.Legs) <= 1 {
		return BookingResolveResponse{}, false
	}
	normalize := bookingMatchPriceNormalizer()
	var legPicks []*bookingmatch.BookingOffer
	for i := range option.Legs {
		it, err := canonicalItineraryForOption(option, i, segmentIndex)
		if err != nil {
			return BookingResolveResponse{}, false
		}
		var (
			gf2Offers   []bookingmatch.BookingOffer
			matchResult *bookingmatch.MatchResult
		)
		gf2Offers, _ = bookingGF2OffersResolver(ctx, session, option, it, i, segmentIndex)
		if webBookingMatchEnabled() {
			matchResult, _ = bookingMatchRunner(ctx, it)
		}
		offers := collectVerifiedBookingOffers(gf2Offers, matchResult)
		pick := selectBestBookingOffer(offers, matchResult, session, option, i, normalize)
		if pick == nil {
			pick = selectBestBookingOffer(gf2CheckoutOffers(gf2Offers), matchResult, session, option, i, normalize)
		}
		if pick == nil {
			return BookingResolveResponse{}, false
		}
		legPicks = append(legPicks, pick)
	}

	primary := publicOfferFromMatch(legPicks[0], len(legPicks) > 1)
	if primary == nil {
		return BookingResolveResponse{}, false
	}
	primary.PriceLabel = "cheapest_ota"

	var alts []PublicBookingAlternative
	for i := 1; i < len(legPicks); i++ {
		pub := publicOfferFromMatch(legPicks[i], false)
		if pub == nil || pub.URL == "" {
			continue
		}
		alt := PublicBookingAlternative{
			Provider: pub.Provider,
			Domain:   pub.Domain,
			URL:      pub.URL,
			Price:    pub.Price,
			Currency: pub.Currency,
		}
		alts = append(alts, alt)
	}

	cheapest := *primary
	return BookingResolveResponse{
		Found:                true,
		Status:               BookingResolveVerified,
		ItineraryFingerprint: fp,
		Offer:                &cheapest,
		CheapestOta:          &cheapest,
		Alternatives:         alts,
		CandidatesConsidered: len(legPicks),
		Message:              "Book each direction separately — partner checkout links are below.",
	}, true
}

func legRouteLabel(it search.CanonicalItinerary) string {
	if len(it.Segments) == 0 {
		return ""
	}
	first := it.Segments[0]
	last := it.Segments[len(it.Segments)-1]
	return search.NormalizeAirportCode(first.From) + "→" + search.NormalizeAirportCode(last.To)
}

func intPtrOrNil(legIndex int) *int {
	if legIndex < 0 {
		return nil
	}
	v := legIndex
	return &v
}
