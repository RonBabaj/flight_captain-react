package search

import (
	"strings"
	"testing"
)

// MCP booking short-links (https://kiwi.com/u/…) must stay as DeepLink so Book
// opens Kiwi (affilid=kiwi-mcp lands on the 307 redirect target).
func TestParseOtaOffers_keepsKiwiMcpShortBookingURL(t *testing.T) {
	item := map[string]interface{}{
		"price":      129.0,
		"currency":   "EUR",
		"bookingUrl": "https://kiwi.com/u/kkwkkhfunj",
		"vendorName": "Kiwi.com",
		"segments": []interface{}{
			map[string]interface{}{
				"leg": "outbound", "fromCode": "TLV", "toCode": "VIE",
				"departureTime": "2027-01-20T10:30:00", "arrivalTime": "2027-01-20T13:15:00",
				"airlineCode": "BZ", "flightNumber": "BZ316",
			},
		},
	}
	out := ParseOtaOffers([]map[string]interface{}{item}, SearchRequest{
		Origin: "TLV", Destination: "VIE", Currency: "EUR",
	}, "kiwi")
	if len(out) != 1 {
		t.Fatalf("len=%d", len(out))
	}
	pr := out[0]
	if pr.Source != "kiwi" {
		t.Fatalf("Source=%q", pr.Source)
	}
	if pr.VendorName != "Kiwi.com" {
		t.Fatalf("VendorName=%q", pr.VendorName)
	}
	if pr.DeepLink != "https://kiwi.com/u/kkwkkhfunj" {
		t.Fatalf("DeepLink=%q want MCP short link", pr.DeepLink)
	}
	if pr.ListingURL != pr.DeepLink {
		t.Fatalf("ListingURL=%q DeepLink=%q", pr.ListingURL, pr.DeepLink)
	}
	if pr.Price.Amount != 129 || !strings.EqualFold(pr.Price.Currency, "EUR") {
		t.Fatalf("price=%v %s", pr.Price.Amount, pr.Price.Currency)
	}
	if len(pr.Legs) != 1 || len(pr.Legs[0].Segments) != 1 {
		t.Fatalf("legs=%+v", pr.Legs)
	}
	seg := pr.Legs[0].Segments[0]
	if seg.From != "TLV" || seg.To != "VIE" || seg.MarketingCarrier != "BZ" {
		t.Fatalf("seg=%+v", seg)
	}
}
