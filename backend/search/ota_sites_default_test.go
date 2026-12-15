package search

import (
	"testing"
)

func TestParseOtaScraperSitesDefaultOmitsSkyscanner(t *testing.T) {
	got := parseOtaScraperSites("")
	if len(got) != 1 || got[0] != "kiwi" {
		t.Fatalf("default sites=%v want [kiwi]", got)
	}
	got = parseOtaScraperSites("kiwi,skyscanner")
	if len(got) != 2 || got[0] != "kiwi" || got[1] != "skyscanner" {
		t.Fatalf("explicit sky still allowed: %v", got)
	}
}

func TestConfiguredSitesAppendsWorldAirfaresWhenEnabled(t *testing.T) {
	t.Setenv("WORLD_AIRFARES_USE_MCP", "1")
	p := &OtaScraperProvider{sites: []string{"kiwi"}}
	got := p.ConfiguredSites()
	if len(got) != 2 || got[0] != "kiwi" || got[1] != "worldairfares" {
		t.Fatalf("ConfiguredSites=%v want [kiwi worldairfares]", got)
	}

	t.Setenv("WORLD_AIRFARES_USE_MCP", "0")
	got = p.ConfiguredSites()
	if len(got) != 1 || got[0] != "kiwi" {
		t.Fatalf("WA off ConfiguredSites=%v want [kiwi]", got)
	}
}
