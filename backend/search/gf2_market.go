package search

import "strings"

// gf2CountryCodeForRequest picks GF2 market country for pricing/availability (RapidAPI).
// Prefer IL for Israel-origin / Hebrew locale so local inventory is tried first; some routes
// still return empty under IL while US/DE/FR succeed — see gf2CountryCodeFallbacks.
func gf2CountryCodeForRequest(req SearchRequest) string {
	loc := strings.ToUpper(strings.TrimSpace(req.Locale))
	switch {
	case strings.HasPrefix(loc, "HE"), strings.HasSuffix(loc, "_IL"), loc == "IL":
		return "IL"
	case strings.HasPrefix(loc, "RU"):
		return "RU"
	case strings.HasPrefix(loc, "DE"):
		return "DE"
	case strings.HasPrefix(loc, "FR"):
		return "FR"
	case strings.HasPrefix(loc, "GB"), strings.HasPrefix(loc, "EN_GB"):
		return "GB"
	}
	orig := strings.ToUpper(strings.TrimSpace(req.Origin))
	if orig == "TLV" || orig == "ETH" || orig == "HFA" || orig == "VDA" || orig == "RPN" {
		return "IL"
	}
	if strings.HasPrefix(orig, "COUNTRY:IL") {
		return "IL"
	}
	return "US"
}

// gf2CountryCodeFallbacks returns alternate RapidAPI country_code values to try when the
// primary market returns Success with zero itineraries. Cap is small to protect rate limits.
// Observed 2026-11-30: TLV→VIE empty under IL/AT/GB but populated under US/DE/FR.
func gf2CountryCodeFallbacks(primary string) []string {
	primary = strings.ToUpper(strings.TrimSpace(primary))
	prefer := []string{"US", "DE", "FR"}
	out := make([]string, 0, 2)
	seen := map[string]bool{primary: true}
	for _, cc := range prefer {
		if seen[cc] {
			continue
		}
		seen[cc] = true
		out = append(out, cc)
		if len(out) >= 2 {
			break
		}
	}
	return out
}

func gf2LanguageCodeForRequest(req SearchRequest) string {
	// RapidAPI google-flights2 rejects he-IL/he (returns status=false); market is country_code only.
	loc := strings.ToLower(strings.TrimSpace(req.Locale))
	if strings.HasPrefix(loc, "ru") {
		return "ru-RU"
	}
	return "en-US"
}