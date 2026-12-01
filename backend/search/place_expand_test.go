package search

import "testing"

func TestExpandCountryJamaica(t *testing.T) {
	got := ExpandSearchDestinations("COUNTRY:JM")
	seen := map[string]bool{}
	for _, c := range got {
		seen[c] = true
	}
	if !seen["KIN"] || !seen["MBJ"] {
		t.Fatalf("JM: %+v", got)
	}
}

func TestExpandSearchDestinations_TokyoStillMetro(t *testing.T) {
	got := ExpandSearchDestinations("TYO")
	if len(got) < 2 {
		t.Fatalf("TYO metro: %+v", got)
	}
}

func TestExpandSearchDestinations_USVirginIslands(t *testing.T) {
	got := ExpandSearchDestinations("COUNTRY:VI")
	seen := map[string]bool{}
	for _, c := range got {
		seen[c] = true
	}
	if !seen["STT"] || !seen["STX"] {
		t.Fatalf("VI airports: %+v", got)
	}
}

func TestExpandSearchDestinations_UnknownCountryEmpty(t *testing.T) {
	got := ExpandSearchDestinations("COUNTRY:ZZ")
	if len(got) != 0 {
		t.Fatalf("ZZ should be empty: %+v", got)
	}
}