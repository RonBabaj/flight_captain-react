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

// gf2CountryHintsForAirport returns likely Google Flights markets for an IATA code.
// Destination market often has inventory when the origin market returns empty (e.g. VIE→TLV under AT).
func gf2CountryHintsForAirport(code string) []string {
	switch strings.ToUpper(strings.TrimSpace(code)) {
	case "TLV", "ETH", "HFA", "VDA", "RPN":
		return []string{"IL"}
	case "ATH", "SKG", "CHQ", "HER", "RHO", "CFU", "ZTH", "JMK", "JTR":
		// ATH→TLV often empty under US/DE/FR while IL (and sometimes GR) has inventory.
		return []string{"GR", "IL"}
	case "VIE", "SZG", "INN", "GRZ", "LNZ":
		return []string{"AT"}
	case "FRA", "MUC", "BER", "DUS", "HAM", "CGN", "STR":
		return []string{"DE"}
	case "CDG", "ORY", "NCE", "LYS", "MRS":
		return []string{"FR"}
	case "LHR", "LGW", "STN", "MAN", "EDI", "BHX":
		return []string{"GB"}
	case "JFK", "EWR", "LAX", "SFO", "ORD", "MIA", "BOS", "ATL", "SEA", "DFW":
		return []string{"US"}
	default:
		return nil
	}
}

// gf2CountryCodeFallbacks returns alternate RapidAPI country_code values to try when the
// primary market returns Success with zero itineraries. Cap is small to protect rate limits.
// Prefer destination then origin country markets before generic US/DE/FR.
// Observed 2026-11-30: TLV→VIE empty under IL but filled under US/DE; VIE→TLV empty under
// US/DE/FR/IL/GB but filled under AT.
func gf2CountryCodeFallbacks(primary, origin, dest string) []string {
	primary = strings.ToUpper(strings.TrimSpace(primary))
	prefer := make([]string, 0, 8)
	// Origin market first: VIE→TLV fills under AT while IL/US/DE stay empty.
	prefer = append(prefer, gf2CountryHintsForAirport(origin)...)
	prefer = append(prefer, gf2CountryHintsForAirport(dest)...)
	prefer = append(prefer, "US", "DE", "FR", "AT", "IL", "GB")
	out := make([]string, 0, 3)
	seen := map[string]bool{primary: true}
	for _, cc := range prefer {
		cc = strings.ToUpper(strings.TrimSpace(cc))
		if cc == "" || seen[cc] {
			continue
		}
		seen[cc] = true
		out = append(out, cc)
		if len(out) >= 3 {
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