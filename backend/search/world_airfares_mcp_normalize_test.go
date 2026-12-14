package search

import (
	"strings"
	"testing"
)

// MCP booking short-links (https://mcp.worldairfares.com/r/…) must stay as DeepLink
// so Book opens World Airfares (redirects to their booking page).
func TestParseOtaOffers_keepsWorldAirfaresMcpBookingURL(t *testing.T) {
	item := map[string]interface{}{
		"price":      122.1,
		"currency":   "GBP",
		"bookingUrl": "https://mcp.worldairfares.com/r/CcUOd2Ek",
		"vendorName": "World Airfares",
		"segments": []interface{}{
			map[string]interface{}{
				"leg": "outbound", "fromCode": "TLV", "toCode": "VIE",
				"departureTime": "2027-01-20T16:15:00", "arrivalTime": "2027-01-20T19:10:00",
				"airlineCode": "LY", "flightNumber": "LY363",
			},
		},
	}
	out := ParseOtaOffers([]map[string]interface{}{item}, SearchRequest{
		Origin: "TLV", Destination: "VIE", Currency: "GBP",
	}, "worldairfares")
	if len(out) != 1 {
		t.Fatalf("len=%d", len(out))
	}
	pr := out[0]
	if pr.Source != "worldairfares" {
		t.Fatalf("Source=%q", pr.Source)
	}
	if pr.VendorName != "World Airfares" {
		t.Fatalf("VendorName=%q", pr.VendorName)
	}
	if pr.DeepLink != "https://mcp.worldairfares.com/r/CcUOd2Ek" {
		t.Fatalf("DeepLink=%q want MCP short link", pr.DeepLink)
	}
	if pr.ListingURL != pr.DeepLink {
		t.Fatalf("ListingURL=%q DeepLink=%q", pr.ListingURL, pr.DeepLink)
	}
	if pr.Price.Amount != 122.1 || !strings.EqualFold(pr.Price.Currency, "GBP") {
		t.Fatalf("price=%v %s", pr.Price.Amount, pr.Price.Currency)
	}
	if len(pr.Legs) != 1 || len(pr.Legs[0].Segments) != 1 {
		t.Fatalf("legs=%+v", pr.Legs)
	}
	seg := pr.Legs[0].Segments[0]
	if seg.From != "TLV" || seg.To != "VIE" || seg.MarketingCarrier != "LY" {
		t.Fatalf("seg=%+v", seg)
	}
}

func TestVendorNameForSource_worldAirfares(t *testing.T) {
	if got := vendorNameForSource("worldairfares"); got != "World Airfares" {
		t.Fatalf("got %q", got)
	}
}
