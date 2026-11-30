# Untangle: GF2 empty for TLV→VIE (and similar)

## Fixes (problems they solve)

### 1. Primary market can return Success with zero itineraries while other markets are full
RapidAPI `google-flights2` with `country_code=IL` returned empty `topFlights`/`otherFlights` for TLV→VIE on 2026-12-19, while the same request with `US`/`DE`/`FR` returned ~135 offers (OS direct from $144). The return leg VIE→TLV was empty under US/DE/FR/IL/GB but populated under `AT`. Prefer the primary market first, then origin-country and destination-country hints, then generic US/DE/FR.

- `backend/search/gf2_market.go` forced IL for TLV with no fallback
- retries re-hit the same empty market for ~40s
- UI showed "no Google Flights offers for this route" while OTAs had inventory
- decomposed RT found outbound but dropped everything when return market stayed empty

### 2. Native round-trip (`return_date` set) often empty even when one-ways work
For TLV→VIE RT, RapidAPI returned empty itineraries across IL/US/DE when `return_date` was set. One-way TLV→VIE (US) and VIE→TLV both populated. When classic native RT is empty, fall back to decomposed OW+OW (`searchRoundTrip`) instead of returning `gf2_empty_upstream`.

- `GoogleFlights2Provider.Search` only decomposed when native RT returned *incomplete* legs, not when it returned *zero*
- empty native RT burned retries then gave up

### 3. Empty retries should not thrash the same payload
After market fallback, empty is usually a real gap. Allow one empty retry only, then stop (and for classic RT, take the decomposed path).
