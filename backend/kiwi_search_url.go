package main

import (
	"fmt"
	"strings"
)

// kiwiIATASlugs maps common IATA codes to Kiwi city-country path slugs.
// Keep in sync with services/flight-scraper/src/sites/kiwiPlaces.js (subset).
var kiwiIATASlugs = map[string]string{
	"TLV": "tel-aviv-israel",
	"VIE": "vienna-austria",
	"ATH": "athens-greece",
	"BUD": "budapest-hungary",
	"PRG": "prague-czechia",
	"LCA": "larnaca-cyprus",
	"HER": "heraklion-crete-greece",
	"SKG": "thessaloniki-greece",
	"IST": "istanbul-turkey",
	"SAW": "istanbul-turkey",
	"AMS": "amsterdam-netherlands",
	"BCN": "barcelona-spain",
	"MAD": "madrid-spain",
	"FCO": "rome-italy",
	"MXP": "milan-italy",
	"CDG": "paris-france",
	"ORY": "paris-france",
	"LHR": "london-united-kingdom",
	"LGW": "london-united-kingdom",
	"STN": "london-united-kingdom",
	"LTN": "london-united-kingdom",
	"FRA": "frankfurt-germany",
	"MUC": "munich-germany",
	"BER": "berlin-germany",
	"ZRH": "zurich-switzerland",
	"GVA": "geneva-switzerland",
	"WAW": "warsaw-poland",
	"KRK": "krakow-poland",
	"OTP": "bucharest-romania",
	"SOF": "sofia-bulgaria",
	"DXB": "dubai-united-arab-emirates",
}

func kiwiPlaceSlug(iata string) string {
	code := strings.ToUpper(strings.TrimSpace(iata))
	if code == "" {
		return ""
	}
	if slug, ok := kiwiIATASlugs[code]; ok {
		return slug
	}
	// Kiwi also accepts bare lowercase IATA path segments.
	return strings.ToLower(code)
}

// buildKiwiSearchHandoffURL builds a free Kiwi results-page URL for the route/dates.
// Not a deep link to a specific fare — user must pick the flight and verify price.
func buildKiwiSearchHandoffURL(origin, dest, dep, ret string) string {
	o := kiwiPlaceSlug(origin)
	d := kiwiPlaceSlug(dest)
	dep = strings.TrimSpace(dep)
	if o == "" || d == "" || dep == "" {
		return ""
	}
	ret = strings.TrimSpace(ret)
	if ret != "" {
		return fmt.Sprintf("https://www.kiwi.com/en/search/results/%s/%s/%s/%s/", o, d, dep, ret)
	}
	return fmt.Sprintf("https://www.kiwi.com/en/search/results/%s/%s/%s/no-return/", o, d, dep)
}
