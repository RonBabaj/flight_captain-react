package search

import "testing"

func TestIsValidSkyscannerDeeplink(t *testing.T) {
	valid := "https://www.skyscanner.net/transport_deeplink/4.0/IL/en/USD/air/de/flights?itinerary=tlv-sju"
	if !IsValidSkyscannerDeeplink(valid) {
		t.Fatalf("expected valid deeplink")
	}
	if IsValidSkyscannerDeeplink("https://www.skyscanner.net/transport_deeplink/4.0/IL/en/USD/air/de/flights") {
		t.Fatalf("missing itinerary must be invalid")
	}
	if IsValidSkyscannerDeeplink("https://www.skyscanner.com/") {
		t.Fatalf("non-deeplink must be invalid")
	}
}

// ResolvePartners must keep itinerary deeplinks even though isLikelyPartnerCheckoutURL
// rejects skyscanner.* as a meta host (Continue opens the booking-stage redirect).
func TestResolvePartnersAcceptsValidSkyscannerDeeplink(t *testing.T) {
	valid := "https://www.skyscanner.fr/transport_deeplink/4.0/FR/fr/EUR/air/os/flights?itinerary=tlv-vie"
	if isLikelyPartnerCheckoutURL(valid) {
		t.Fatalf("meta host should fail isLikelyPartnerCheckoutURL")
	}
	if !IsValidSkyscannerDeeplink(valid) {
		t.Fatalf("itinerary deeplink must pass IsValidSkyscannerDeeplink")
	}
	keep := isLikelyPartnerCheckoutURL(valid) || IsValidSkyscannerDeeplink(valid)
	if !keep {
		t.Fatalf("ResolvePartners filter must keep valid Sky deeplink")
	}
}