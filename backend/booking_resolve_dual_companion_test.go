package main

import (
	"context"
	"strings"
	"testing"
	"time"

	"flightcaptainweb/bookingmatch"
	"flightcaptainweb/search"
)

func TestEnsureDualBookingCompanion_attachesOTAWhenAirlineOnly(t *testing.T) {
	dep := time.Date(2026, 11, 27, 10, 0, 0, 0, time.UTC)
	seg := search.CanonicalSegment{
		From: "TLV", To: "ATH",
		DepartureTime: dep, MarketingCarrier: "LH", FlightNumber: "LH686",
	}
	it := search.CanonicalItinerary{
		Segments: []search.CanonicalSegment{seg},
		Legs:     []search.CanonicalLeg{{Segments: []search.CanonicalSegment{seg}}},
	}
	fp := search.CanonicalItineraryFingerprint(it)

	oldGF2 := bookingGF2OffersResolver
	defer func() { bookingGF2OffersResolver = oldGF2 }()
	bookingGF2OffersResolver = func(
		ctx context.Context,
		session *SearchSession,
		option *FlightOption,
		wantItin search.CanonicalItinerary,
		legIndex int,
		segmentIndex int,
	) ([]bookingmatch.BookingOffer, error) {
		return []bookingmatch.BookingOffer{{
			Domain:               "kiwi.com",
			URL:                  "https://www.kiwi.com/en/booking/?token=leg1",
			URLType:              bookingmatch.URLTypeExactBooking,
			VerificationStatus:   bookingmatch.StatusVerifiedExact,
			ItineraryFingerprint: fp,
			CheckedAt:            time.Now().UTC(),
		}}, nil
	}

	opt := &FlightOption{
		Source: "googleflights2",
		Price:  MonetaryAmount{Amount: 150, Currency: "USD"},
		Legs: []FlightLeg{{Segments: []FlightSegment{{
			From: AirportLike{Code: "TLV"}, To: AirportLike{Code: "ATH"},
			DepartureTime: dep, MarketingCarrier: Carrier{Code: "LH"}, FlightNumber: "LH686",
		}}}},
	}
	airline := &PublicBookingOffer{
		Provider:   "Lufthansa",
		Domain:     "lufthansa.com",
		URL:        "https://www.lufthansa.com/",
		PriceLabel: "airline_direct_prefill",
		Currency:   "USD",
	}
	p := 150.0
	airline.Price = &p
	resp := BookingResolveResponse{
		Found:                true,
		Status:               BookingResolveVerified,
		ItineraryFingerprint: fp,
		Offer:                airline,
		AirlineDirect:        airline,
	}
	ensureDualBookingCompanion(context.Background(), nil, opt, it, fp, 0, 0, &resp)
	if resp.CheapestOta == nil || resp.CheapestOta.URL != "https://www.kiwi.com/en/booking/?token=leg1" {
		t.Fatalf("expected OTA companion, got cheapestOta=%+v", resp.CheapestOta)
	}
	if resp.AirlineDirect == nil {
		t.Fatal("expected airline direct to remain")
	}
}

func TestEnsureDualBookingCompanion_attachesAirlineWhenOTAOnlySwissHop(t *testing.T) {
	dep := time.Date(2026, 11, 28, 18, 0, 0, 0, time.UTC)
	seg := search.CanonicalSegment{
		From: "TLV", To: "ZRH",
		DepartureTime: dep, MarketingCarrier: "LX", FlightNumber: "LX253",
	}
	it := search.CanonicalItinerary{
		Segments: []search.CanonicalSegment{seg},
		Legs:     []search.CanonicalLeg{{Segments: []search.CanonicalSegment{seg}}},
	}
	fp := search.CanonicalItineraryFingerprint(it)

	oldGF2 := bookingGF2OffersResolver
	defer func() { bookingGF2OffersResolver = oldGF2 }()
	bookingGF2OffersResolver = func(
		ctx context.Context,
		session *SearchSession,
		option *FlightOption,
		wantItin search.CanonicalItinerary,
		legIndex int,
		segmentIndex int,
	) ([]bookingmatch.BookingOffer, error) {
		return nil, nil
	}

	opt := &FlightOption{
		Source: "googleflights2",
		Price:  MonetaryAmount{Amount: 344, Currency: "USD"},
		Legs: []FlightLeg{{Segments: []FlightSegment{{
			From: AirportLike{Code: "TLV"}, To: AirportLike{Code: "ZRH"},
			DepartureTime: dep, MarketingCarrier: Carrier{Code: "LX"}, FlightNumber: "LX253",
		}}}},
	}
	session := &SearchSession{Params: CreateSearchSessionRequest{
		Origin: "TLV", Destination: "VIE",
		DepartureDate: "2026-11-28", Adults: 1, Currency: "USD",
	}}
	p := 180.0
	ota := &PublicBookingOffer{
		Provider:   "Orbitz",
		Domain:     "orbitz.com",
		URL:        "https://www.orbitz.com/book?x=1",
		PriceLabel: "verified",
		Currency:   "USD",
		Price:      &p,
	}
	resp := BookingResolveResponse{
		Found:                true,
		Status:               BookingResolveVerified,
		ItineraryFingerprint: fp,
		Offer:                ota,
		CheapestOta:          ota,
	}
	ensureDualBookingCompanion(context.Background(), session, opt, it, fp, 0, 0, &resp)
	if resp.CheapestOta == nil || resp.CheapestOta.URL != ota.URL {
		t.Fatalf("OTA must remain, got %+v", resp.CheapestOta)
	}
	if resp.AirlineDirect == nil {
		t.Fatal("expected airlineDirect companion for Swiss LX hop")
	}
	low := strings.ToLower(resp.AirlineDirect.URL)
	if !strings.Contains(low, "swiss.com") || !strings.Contains(low, "book-and-manage") {
		t.Fatalf("expected Swiss book-and-manage airlineDirect, got %q", resp.AirlineDirect.URL)
	}
	if strings.Contains(low, "search-flights") {
		t.Fatalf("airlineDirect must not use dead search-flights path: %q", resp.AirlineDirect.URL)
	}
}

func TestApplyAirlinePrefillPricing_keepsSearchQuoteWhenOTAPriced(t *testing.T) {
	p := 728.0
	q := 185.0
	resp := BookingResolveResponse{
		CheapestOta: &PublicBookingOffer{
			Provider: "Priceline", Domain: "priceline.com",
			URL: "https://www.priceline.com/book", Price: &p, Currency: "USD",
			PriceLabel: "google_flights_partner",
		},
		AirlineDirect: &PublicBookingOffer{
			Provider: "British Airways", Domain: "britishairways.com",
			URL: "https://www.britishairways.com/travel/book/public/en_us/flightList?onds=TLV-LHR_2026-11-28&ad=1",
			Price: &q, Currency: "USD", PriceLabel: "airline_direct",
		},
	}
	applyAirlinePrefillPricing(&resp, nil, nil, -1)
	if resp.AirlineDirect.PriceLabel != "airline_direct_prefill" {
		t.Fatalf("priceLabel=%q", resp.AirlineDirect.PriceLabel)
	}
	if resp.AirlineDirect.Price == nil || *resp.AirlineDirect.Price != q {
		t.Fatalf("must keep itinerary search quote on BA prefill beside priced OTA, got %v", resp.AirlineDirect.Price)
	}
}

func TestApplyAirlinePrefillPricing_attachesSessionQuoteWhenMissing(t *testing.T) {
	resp := BookingResolveResponse{
		AirlineDirect: &PublicBookingOffer{
			Provider: "Aegean Airlines", Domain: "aegeanair.com",
			URL: "https://flights.aegeanair.com/en/?Origin=ATH&Destination=LHR&DepartureDate=2026-06-15&Adults=1",
			PriceLabel: "airline_direct",
		},
	}
	option := &FlightOption{Price: MonetaryAmount{Amount: 324, Currency: "EUR"}}
	applyAirlinePrefillPricing(&resp, nil, option, -1)
	if resp.AirlineDirect.PriceLabel != "airline_direct_prefill" {
		t.Fatalf("priceLabel=%q", resp.AirlineDirect.PriceLabel)
	}
	if resp.AirlineDirect.Price == nil || *resp.AirlineDirect.Price != 324 || resp.AirlineDirect.Currency != "EUR" {
		t.Fatalf("prefill must carry session itinerary fare, got price=%v currency=%q", resp.AirlineDirect.Price, resp.AirlineDirect.Currency)
	}
}

func TestRunBookingMatch_swissHopPrefillNotNotFound(t *testing.T) {
	dep := time.Date(2026, 11, 28, 18, 0, 0, 0, time.UTC)
	arr := time.Date(2026, 11, 28, 22, 10, 0, 0, time.UTC)
	seg := search.CanonicalSegment{
		From: "TLV", To: "ZRH",
		DepartureTime: dep, ArrivalTime: arr,
		MarketingCarrier: "LX", FlightNumber: "LX253",
	}
	it := search.CanonicalItinerary{
		Segments: []search.CanonicalSegment{seg},
		Legs:     []search.CanonicalLeg{{Segments: []search.CanonicalSegment{seg}}},
	}
	fp := search.CanonicalItineraryFingerprint(it)

	oldGF2 := bookingGF2OffersResolver
	oldOTA := bookingOTAOffersResolver
	oldWeb := bookingMatchRunner
	defer func() {
		bookingGF2OffersResolver = oldGF2
		bookingOTAOffersResolver = oldOTA
		bookingMatchRunner = oldWeb
	}()
	bookingGF2OffersResolver = func(ctx context.Context, session *SearchSession, option *FlightOption, wantItin search.CanonicalItinerary, legIndex int, segmentIndex int) ([]bookingmatch.BookingOffer, error) {
		return nil, nil
	}
	bookingOTAOffersResolver = func(ctx context.Context, session *SearchSession, option *FlightOption, wantItin search.CanonicalItinerary, legIndex int, segmentIndex int) ([]bookingmatch.BookingOffer, error) {
		return nil, nil
	}
	bookingMatchRunner = func(ctx context.Context, it search.CanonicalItinerary) (*bookingmatch.MatchResult, error) {
		return nil, errBookingSearchUnavailable
	}

	opt := &FlightOption{
		Source: "googleflights2",
		Price:  MonetaryAmount{Amount: 344, Currency: "USD"},
		Legs: []FlightLeg{{Segments: []FlightSegment{{
			From: AirportLike{Code: "TLV"}, To: AirportLike{Code: "ZRH"},
			DepartureTime: dep, ArrivalTime: arr,
			MarketingCarrier: Carrier{Code: "LX"}, FlightNumber: "LX253",
		}}}},
	}
	session := &SearchSession{Params: CreateSearchSessionRequest{
		Origin: "TLV", Destination: "VIE",
		DepartureDate: "2026-11-28", Adults: 1, Currency: "USD",
	}}
	resp := runBookingMatch(context.Background(), session, opt, it, fp, 0, 0)
	if !resp.Found || resp.Status == BookingResolveNotFound {
		t.Fatalf("Swiss hop must not be not_found; got found=%v status=%s msg=%q", resp.Found, resp.Status, resp.Message)
	}
	if resp.AirlineDirect == nil || !strings.Contains(strings.ToLower(resp.AirlineDirect.URL), "swiss.com") {
		t.Fatalf("expected Swiss airlineDirect prefill, got %+v", resp.AirlineDirect)
	}
}

// Exact prod shape from "LEG 1 OF 3" self-transfer: LX TLV→ZRH + OS ZRH→VIE + BZ VIE→TLV.
// Empty GF2/OTA/web must still return Swiss airline-direct — never "No verified booking offer found yet".
func TestRunBookingMatch_leg1Of3SwissSelfTransferNotNotFound(t *testing.T) {
	depLX := time.Date(2026, 12, 25, 6, 0, 0, 0, time.UTC)
	arrLX := time.Date(2026, 12, 25, 10, 40, 0, 0, time.UTC)
	depOS := time.Date(2026, 12, 25, 19, 20, 0, 0, time.UTC)
	arrOS := time.Date(2026, 12, 25, 20, 40, 0, 0, time.UTC)
	depBZ := time.Date(2026, 12, 31, 14, 45, 0, 0, time.UTC)
	arrBZ := time.Date(2026, 12, 31, 19, 15, 0, 0, time.UTC)

	opt := &FlightOption{
		Source: "googleflights2",
		Price:  MonetaryAmount{Amount: 400, Currency: "USD"},
		Legs: []FlightLeg{
			{Segments: []FlightSegment{
				{
					From: AirportLike{Code: "TLV"}, To: AirportLike{Code: "ZRH"},
					DepartureTime: depLX, ArrivalTime: arrLX,
					MarketingCarrier: Carrier{Code: "LX", Name: "SWISS"}, FlightNumber: "LX257",
				},
				{
					From: AirportLike{Code: "ZRH"}, To: AirportLike{Code: "VIE"},
					DepartureTime: depOS, ArrivalTime: arrOS,
					MarketingCarrier: Carrier{Code: "OS", Name: "Austrian Airlines"}, FlightNumber: "OS144",
				},
			}},
			{Segments: []FlightSegment{{
				From: AirportLike{Code: "VIE"}, To: AirportLike{Code: "TLV"},
				DepartureTime: depBZ, ArrivalTime: arrBZ,
				MarketingCarrier: Carrier{Code: "BZ", Name: "Bluebird Airways"}, FlightNumber: "BZ317",
			}}},
		},
	}

	oldGF2 := bookingGF2OffersResolver
	oldOTA := bookingOTAOffersResolver
	oldWeb := bookingMatchRunner
	defer func() {
		bookingGF2OffersResolver = oldGF2
		bookingOTAOffersResolver = oldOTA
		bookingMatchRunner = oldWeb
	}()
	bookingGF2OffersResolver = func(ctx context.Context, session *SearchSession, option *FlightOption, wantItin search.CanonicalItinerary, legIndex int, segmentIndex int) ([]bookingmatch.BookingOffer, error) {
		return nil, nil
	}
	bookingOTAOffersResolver = func(ctx context.Context, session *SearchSession, option *FlightOption, wantItin search.CanonicalItinerary, legIndex int, segmentIndex int) ([]bookingmatch.BookingOffer, error) {
		return nil, nil
	}
	bookingMatchRunner = func(ctx context.Context, it search.CanonicalItinerary) (*bookingmatch.MatchResult, error) {
		return nil, errBookingSearchUnavailable
	}

	session := &SearchSession{Params: CreateSearchSessionRequest{
		Origin: "TLV", Destination: "VIE",
		DepartureDate: "2026-12-25", ReturnDate: "2026-12-31",
		Adults: 1, Currency: "USD",
	}}

	// LEG 1 OF 3 — TLV→ZRH SWISS
	it0, err := canonicalItineraryForOption(opt, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	fp0 := search.CanonicalItineraryFingerprint(it0)
	resp0 := runBookingMatch(context.Background(), session, opt, it0, fp0, 0, 0)
	if !resp0.Found || resp0.Status == BookingResolveNotFound {
		t.Fatalf("LEG1 LX must not be not_found; got found=%v status=%s msg=%q", resp0.Found, resp0.Status, resp0.Message)
	}
	if resp0.AirlineDirect == nil || !strings.Contains(strings.ToLower(resp0.AirlineDirect.URL), "swiss.com") ||
		!strings.Contains(resp0.AirlineDirect.URL, "origin1=TLV") || !strings.Contains(resp0.AirlineDirect.URL, "destination1=ZRH") {
		t.Fatalf("LEG1 expected swiss.com TLV→ZRH book-and-manage, got %+v", resp0.AirlineDirect)
	}

	// LEG 2 OF 3 — ZRH→VIE Austrian
	it1, err := canonicalItineraryForOption(opt, 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	fp1 := search.CanonicalItineraryFingerprint(it1)
	resp1 := runBookingMatch(context.Background(), session, opt, it1, fp1, 0, 1)
	if !resp1.Found || resp1.Status == BookingResolveNotFound {
		t.Fatalf("LEG2 OS must not be not_found; got found=%v status=%s msg=%q", resp1.Found, resp1.Status, resp1.Message)
	}
	if resp1.AirlineDirect == nil || !strings.Contains(strings.ToLower(resp1.AirlineDirect.URL), "austrian.com") {
		t.Fatalf("LEG2 expected austrian.com prefill, got %+v", resp1.AirlineDirect)
	}
}
// Same-carrier OS RT resolved per direction (GF2 hop UI): session transport_deeplink
// must become cheapestOta so Continue opens booking-stage, not Austrian prefill alone.
func TestEnsureDualBookingCompanion_perLegUsesSessionDeeplinkWhenUniform(t *testing.T) {
	dep := time.Date(2026, 12, 19, 6, 0, 0, 0, time.UTC)
	ret := time.Date(2026, 12, 26, 14, 0, 0, 0, time.UTC)
	outSeg := search.CanonicalSegment{
		From: "TLV", To: "VIE",
		DepartureTime: dep, MarketingCarrier: "OS", FlightNumber: "OS860",
	}
	it := search.CanonicalItinerary{
		Segments: []search.CanonicalSegment{outSeg},
		Legs:     []search.CanonicalLeg{{Segments: []search.CanonicalSegment{outSeg}}},
	}
	fp := search.CanonicalItineraryFingerprint(it)

	oldGF2 := bookingGF2OffersResolver
	defer func() { bookingGF2OffersResolver = oldGF2 }()
	bookingGF2OffersResolver = func(ctx context.Context, session *SearchSession, option *FlightOption, wantItin search.CanonicalItinerary, legIndex int, segmentIndex int) ([]bookingmatch.BookingOffer, error) {
		return nil, nil
	}

	deeplink := "https://www.skyscanner.net/transport_deeplink/4.0/FR/fr/EUR/air/os?itinerary=tlv-vie-os"
	opt := &FlightOption{
		Source:   "skyscanner",
		DeepLink: deeplink,
		Price:    MonetaryAmount{Amount: 312, Currency: "EUR"},
		Legs: []FlightLeg{
			{Segments: []FlightSegment{{
				From: AirportLike{Code: "TLV"}, To: AirportLike{Code: "VIE"},
				DepartureTime: dep, MarketingCarrier: Carrier{Code: "OS"},
			}}},
			{Segments: []FlightSegment{{
				From: AirportLike{Code: "VIE"}, To: AirportLike{Code: "TLV"},
				DepartureTime: ret, MarketingCarrier: Carrier{Code: "OS"},
			}}},
		},
	}
	airline := &PublicBookingOffer{
		Provider: "austrian.com", Domain: "austrian.com",
		URL: "https://www.austrian.com/us/en/flightbooking?origin1=TLV&destination1=VIE&departuredate1=2026-12-19&adults=1",
		PriceLabel: "airline_direct_prefill",
	}
	resp := BookingResolveResponse{
		Found: true, Status: BookingResolveVerified,
		ItineraryFingerprint: fp,
		Offer: airline, AirlineDirect: airline,
	}
	session := &SearchSession{Params: CreateSearchSessionRequest{
		Origin: "TLV", Destination: "VIE",
		DepartureDate: "2026-12-19", ReturnDate: "2026-12-26",
		Adults: 1, Currency: "EUR",
	}}
	ensureDualBookingCompanion(context.Background(), session, opt, it, fp, 0, -1, &resp)
	if resp.CheapestOta == nil || !strings.Contains(resp.CheapestOta.URL, "transport_deeplink") {
		t.Fatalf("expected session transport_deeplink as cheapestOta on per-leg resolve, got %+v", resp.CheapestOta)
	}
	if resp.AirlineDirect == nil {
		t.Fatal("expected airlineDirect prefill to remain for dual compare")
	}
}

func TestAirlineDomainForCarrier_Arkia(t *testing.T) {
	if !airlineDomainForCarrier("arkia.co.il", "IZ") {
		t.Fatal("arkia.co.il should be airline domain for IZ")
	}
	if airlineDomainForCarrier("arkia.co.il", "LY") {
		t.Fatal("arkia should not match El Al")
	}
}

func TestEnsureDualBookingCompanion_arkiaSellerOptionOTA(t *testing.T) {
	dep := time.Date(2027, 1, 5, 9, 50, 0, 0, time.UTC)
	seg := search.CanonicalSegment{
		From: "TLV", To: "ATH",
		DepartureTime: dep, MarketingCarrier: "IZ", FlightNumber: "IZ211",
	}
	it := search.CanonicalItinerary{
		Segments: []search.CanonicalSegment{seg},
		Legs:     []search.CanonicalLeg{{Segments: []search.CanonicalSegment{seg}}},
	}
	fp := search.CanonicalItineraryFingerprint(it)

	oldGF2 := bookingGF2OffersResolver
	defer func() { bookingGF2OffersResolver = oldGF2 }()
	bookingGF2OffersResolver = func(
		ctx context.Context,
		session *SearchSession,
		option *FlightOption,
		wantItin search.CanonicalItinerary,
		legIndex int,
		segmentIndex int,
	) ([]bookingmatch.BookingOffer, error) {
		return nil, nil
	}

	opt := &FlightOption{
		Source: "googleflights2",
		Price:  MonetaryAmount{Amount: 65, Currency: "USD"},
		Legs: []FlightLeg{{Segments: []FlightSegment{{
			From: AirportLike{Code: "TLV"}, To: AirportLike{Code: "ATH"},
			DepartureTime: dep, MarketingCarrier: Carrier{Code: "IZ"}, FlightNumber: "IZ211",
		}}}},
		SellerOptions: []SellerOption{{
			CarrierCode: "IZ",
			Provider:    "worldairfares",
			VendorName:  "World Airfares",
			Price:       MonetaryAmount{Amount: 89.47, Currency: "USD"},
			BookingURL:  "https://mcp.worldairfares.com/r/R44x1Zjw",
		}},
	}
	airline := &PublicBookingOffer{
		Provider:   "arkia.co.il",
		Domain:     "arkia.co.il",
		URL:        "https://www.arkia.co.il/flights-results?CC=FL&IS_BACK_N_FORTH=false&OB_DEP_STATION=TLV&OB_ARV_STATION=ATH&OB_DATE=20270105&ADULTS=1",
		PriceLabel: "cheapest_ota", // mislabeled GF2 partner — must be reclassified
		Currency:   "USD",
	}
	resp := BookingResolveResponse{
		Found:                true,
		Status:               BookingResolveVerified,
		ItineraryFingerprint: fp,
		Offer:                airline,
		CheapestOta:          airline,
	}
	ensureDualBookingCompanion(context.Background(), nil, opt, it, fp, -1, -1, &resp)
	if resp.AirlineDirect == nil || !strings.Contains(resp.AirlineDirect.URL, "arkia.") {
		t.Fatalf("expected Arkia airlineDirect, got %+v", resp.AirlineDirect)
	}
	if resp.CheapestOta == nil || !strings.Contains(resp.CheapestOta.URL, "mcp.worldairfares.com/r/") {
		t.Fatalf("expected World Airfares seller OTA, got %+v", resp.CheapestOta)
	}
	if resp.CheapestOta.Price == nil || *resp.CheapestOta.Price < 80 {
		t.Fatalf("expected WA price preview on OTA card, got %+v", resp.CheapestOta.Price)
	}
	if resp.CheapestOta.PriceLabel != "itinerary_handoff" {
		t.Fatalf("expected itinerary_handoff label, got %q", resp.CheapestOta.PriceLabel)
	}
}

func TestEnsureDualBookingCompanion_waLOTGetsAirlinePrefill(t *testing.T) {
	dep := time.Date(2026, 12, 21, 8, 0, 0, 0, time.UTC)
	ret := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	outSeg := search.CanonicalSegment{
		From: "TLV", To: "VIE",
		DepartureTime: dep, MarketingCarrier: "LO", FlightNumber: "LO152",
	}
	inSeg := search.CanonicalSegment{
		From: "VIE", To: "TLV",
		DepartureTime: ret, MarketingCarrier: "LO", FlightNumber: "LO151",
	}
	it := search.CanonicalItinerary{
		Segments: []search.CanonicalSegment{outSeg, inSeg},
		Legs: []search.CanonicalLeg{
			{Segments: []search.CanonicalSegment{outSeg}},
			{Segments: []search.CanonicalSegment{inSeg}},
		},
	}
	fp := search.CanonicalItineraryFingerprint(it)

	oldGF2 := bookingGF2OffersResolver
	defer func() { bookingGF2OffersResolver = oldGF2 }()
	bookingGF2OffersResolver = func(
		ctx context.Context,
		session *SearchSession,
		option *FlightOption,
		wantItin search.CanonicalItinerary,
		legIndex int,
		segmentIndex int,
	) ([]bookingmatch.BookingOffer, error) {
		return nil, nil
	}

	opt := &FlightOption{
		Source:     "worldairfares",
		VendorName: "World Airfares",
		DeepLink:   "https://mcp.worldairfares.com/r/lotOnly",
		Price:      MonetaryAmount{Amount: 415, Currency: "USD"},
		Legs: []FlightLeg{
			{Segments: []FlightSegment{{
				From: AirportLike{Code: "TLV"}, To: AirportLike{Code: "VIE"},
				DepartureTime: dep, MarketingCarrier: Carrier{Code: "LO", Name: "LOT Polish Airlines"}, FlightNumber: "LO152",
			}}},
			{Segments: []FlightSegment{{
				From: AirportLike{Code: "VIE"}, To: AirportLike{Code: "TLV"},
				DepartureTime: ret, MarketingCarrier: Carrier{Code: "LO"}, FlightNumber: "LO151",
			}}},
		},
	}
	session := &SearchSession{Params: CreateSearchSessionRequest{
		Origin: "TLV", Destination: "VIE",
		DepartureDate: "2026-12-21", ReturnDate: "2026-12-28", Adults: 1, Currency: "USD",
	}}
	p := 415.0
	ota := &PublicBookingOffer{
		Provider: "World Airfares", Domain: "worldairfares.com",
		URL: "https://mcp.worldairfares.com/r/lotOnly",
		Price: &p, Currency: "USD", PriceLabel: "itinerary_handoff",
	}
	resp := BookingResolveResponse{
		Found: true, Status: BookingResolveVerified, ItineraryFingerprint: fp,
		Offer: ota, CheapestOta: ota,
		Message: "Opens World Airfares with this itinerary selected — confirm the fare before you pay (not a final checkout page).",
	}
	ensureDualBookingCompanion(context.Background(), session, opt, it, fp, -1, -1, &resp)
	if resp.CheapestOta == nil || !strings.Contains(resp.CheapestOta.URL, "mcp.worldairfares.com/r/") {
		t.Fatalf("WA OTA must remain, got %+v", resp.CheapestOta)
	}
	if resp.AirlineDirect == nil {
		t.Fatal("expected LOT airlineDirect companion for WA-only itinerary")
	}
	low := strings.ToLower(resp.AirlineDirect.URL)
	if !strings.Contains(low, "lot.com") || !strings.Contains(low, "book/availability") {
		t.Fatalf("expected LOT book/availability airlineDirect, got %q", resp.AirlineDirect.URL)
	}
	if !strings.Contains(low, "origin=tlv") || !strings.Contains(low, "destination=vie") {
		t.Fatalf("LOT prefill missing route: %q", resp.AirlineDirect.URL)
	}
	if resp.AirlineDirect.PriceLabel != "airline_direct_prefill" {
		t.Fatalf("priceLabel=%q want airline_direct_prefill", resp.AirlineDirect.PriceLabel)
	}
	if resp.AirlineDirect.Price == nil || *resp.AirlineDirect.Price != 415 {
		t.Fatalf("LOT prefill must carry search quote, got %v", resp.AirlineDirect.Price)
	}
}

func TestEnsureDualBookingCompanion_gfAirlineOnlyGetsKiwiHandoff(t *testing.T) {
	dep := time.Date(2026, 12, 21, 14, 0, 0, 0, time.UTC)
	ret := time.Date(2026, 12, 28, 16, 0, 0, 0, time.UTC)
	outSeg := search.CanonicalSegment{
		From: "TLV", To: "VIE",
		DepartureTime: dep, MarketingCarrier: "BZ", FlightNumber: "BZ316",
	}
	inSeg := search.CanonicalSegment{
		From: "VIE", To: "TLV",
		DepartureTime: ret, MarketingCarrier: "BZ", FlightNumber: "BZ317",
	}
	it := search.CanonicalItinerary{
		Segments: []search.CanonicalSegment{outSeg, inSeg},
		Legs: []search.CanonicalLeg{
			{Segments: []search.CanonicalSegment{outSeg}},
			{Segments: []search.CanonicalSegment{inSeg}},
		},
	}
	fp := search.CanonicalItineraryFingerprint(it)

	oldGF2 := bookingGF2OffersResolver
	defer func() { bookingGF2OffersResolver = oldGF2 }()
	bookingGF2OffersResolver = func(
		ctx context.Context,
		session *SearchSession,
		option *FlightOption,
		wantItin search.CanonicalItinerary,
		legIndex int,
		segmentIndex int,
	) ([]bookingmatch.BookingOffer, error) {
		return nil, nil
	}

	opt := &FlightOption{
		Source: "googleflights2",
		Price:  MonetaryAmount{Amount: 149, Currency: "USD"},
		Legs: []FlightLeg{
			{Segments: []FlightSegment{{
				From: AirportLike{Code: "TLV"}, To: AirportLike{Code: "VIE"},
				DepartureTime: dep, MarketingCarrier: Carrier{Code: "BZ", Name: "Bluebird Airways"}, FlightNumber: "BZ316",
			}}},
			{Segments: []FlightSegment{{
				From: AirportLike{Code: "VIE"}, To: AirportLike{Code: "TLV"},
				DepartureTime: ret, MarketingCarrier: Carrier{Code: "BZ"}, FlightNumber: "BZ317",
			}}},
		},
	}
	session := &SearchSession{Params: CreateSearchSessionRequest{
		Origin: "TLV", Destination: "VIE",
		DepartureDate: "2026-12-21", ReturnDate: "2026-12-28", Adults: 1, Currency: "USD",
	}}
	p := 149.0
	airline := &PublicBookingOffer{
		Provider: "Bluebird Airways", Domain: "bluebirdair.com",
		URL: "https://booking.bluebirdair.com/?origin=TLV&destination=VIE&outbound=2026-12-21&inbound=2026-12-28",
		Price: &p, Currency: "USD", PriceLabel: "airline_direct_prefill",
	}
	resp := BookingResolveResponse{
		Found: true, Status: BookingResolveVerified, ItineraryFingerprint: fp,
		Offer: airline, AirlineDirect: airline,
	}
	ensureDualBookingCompanion(context.Background(), session, opt, it, fp, -1, -1, &resp)
	if resp.AirlineDirect == nil {
		t.Fatal("expected airlineDirect to remain")
	}
	if resp.CheapestOta == nil {
		t.Fatal("expected Kiwi third-party search handoff companion")
	}
	low := strings.ToLower(resp.CheapestOta.URL)
	if !strings.Contains(low, "kiwi.com") || !strings.Contains(low, "/search/results/") {
		t.Fatalf("expected Kiwi search handoff, got %q", resp.CheapestOta.URL)
	}
	if !strings.Contains(low, "tel-aviv-israel") || !strings.Contains(low, "vienna-austria") {
		t.Fatalf("Kiwi handoff missing TLV/VIE slugs: %q", resp.CheapestOta.URL)
	}
	if resp.CheapestOta.PriceLabel != "search_prefill" {
		t.Fatalf("priceLabel=%q want search_prefill", resp.CheapestOta.PriceLabel)
	}
	if resp.CheapestOta.Price == nil || *resp.CheapestOta.Price != 149 {
		t.Fatalf("Kiwi handoff must carry search quote, got %v", resp.CheapestOta.Price)
	}
}

func TestBuildLOTSearchURL_andKiwiHandoff(t *testing.T) {
	lotRT := buildLOTSearchURL("TLV", "VIE", "2026-12-21", "2026-12-28", 1)
	if !strings.Contains(lotRT, "lot.com") || !strings.Contains(lotRT, "tripType=R") {
		t.Fatalf("LOT RT URL: %s", lotRT)
	}
	lotOW := buildLOTSearchURL("TLV", "VIE", "2026-12-21", "", 1)
	if !strings.Contains(lotOW, "tripType=O") || strings.Contains(lotOW, "returnDate=") {
		t.Fatalf("LOT OW URL: %s", lotOW)
	}
	kiwi := buildKiwiSearchHandoffURL("TLV", "VIE", "2026-12-21", "2026-12-28")
	if !strings.Contains(kiwi, "tel-aviv-israel/vienna-austria/2026-12-21/2026-12-28") {
		t.Fatalf("Kiwi slug URL: %s", kiwi)
	}
	if !isAffiliateTemplateBookingURL(lotRT) {
		t.Fatal("LOT availability URL must classify as affiliate template")
	}
	if !airlineDomainForCarrier("lot.com", "LO") {
		t.Fatal("lot.com must map to LO")
	}
}

func TestCodeshareFingerprint_mergesIncompleteFlightNumber(t *testing.T) {
	dep := time.Date(2027, 1, 5, 9, 50, 0, 0, time.UTC)
	arr := time.Date(2027, 1, 5, 12, 5, 0, 0, time.UTC)
	gf2 := FlightOption{
		Source:          "googleflights2",
		DurationMinutes: 135,
		Price:           MonetaryAmount{Amount: 65, Currency: "USD"},
		Legs: []FlightLeg{{Segments: []FlightSegment{{
			From: AirportLike{Code: "TLV"}, To: AirportLike{Code: "ATH"},
			DepartureTime: dep, ArrivalTime: arr,
			MarketingCarrier: Carrier{Code: "IZ"}, FlightNumber: "IZ211",
		}}}},
	}
	wa := FlightOption{
		Source:          "worldairfares",
		DurationMinutes: 135,
		Price:           MonetaryAmount{Amount: 89, Currency: "USD"},
		DeepLink:        "https://mcp.worldairfares.com/r/abc",
		VendorName:      "World Airfares",
		Legs: []FlightLeg{{Segments: []FlightSegment{{
			From: AirportLike{Code: "TLV"}, To: AirportLike{Code: "ATH"},
			DepartureTime: dep, ArrivalTime: arr,
			MarketingCarrier: Carrier{Code: "IZ"}, FlightNumber: "IZ",
		}}}},
	}
	if CodeshareFingerprint(&gf2) != CodeshareFingerprint(&wa) {
		t.Fatalf("same schedule Arkia should share codeshare fingerprint: gf2=%s wa=%s",
			CodeshareFingerprint(&gf2), CodeshareFingerprint(&wa))
	}
	merged := groupCodeshareAndMerge([]FlightOption{gf2, wa})
	if len(merged) != 1 {
		t.Fatalf("expected 1 merged option, got %d", len(merged))
	}
	if len(merged[0].SellerOptions) != 1 || merged[0].SellerOptions[0].BookingURL == "" {
		t.Fatalf("expected WA seller option with booking URL, got %+v", merged[0].SellerOptions)
	}
}
