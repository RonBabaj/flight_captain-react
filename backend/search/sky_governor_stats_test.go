package search

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestSummarizeMultisiteSites_governorStatuses(t *testing.T) {
	note := summarizeMultisiteSites([]ProviderSiteStat{
		{Provider: "kiwi", Results: 4},
		{Provider: "skyscanner", Results: 0, Status: "queued", WaitMs: 45000},
	})
	if note == "" {
		t.Fatal("expected note")
	}
	if !strings.Contains(note, "kiwi:4") {
		t.Fatalf("note=%q missing kiwi", note)
	}
	if !strings.Contains(note, "queued") {
		t.Fatalf("note=%q missing governor status", note)
	}
	if strings.Contains(note, "perimeterx") {
		t.Fatalf("paced/queued must not look like PX: %q", note)
	}
}

func TestSiteStatsFromScrapeResults_passesGovernorFields(t *testing.T) {
	stats := siteStatsFromScrapeResults([]otaScraperSiteResult{
		{
			Site:          "skyscanner",
			Offers:        []map[string]interface{}{{"id": "1"}},
			Status:        "cached",
			CacheHit:      true,
			FetchedAt:     1_700_000_000_000,
			LastUpdatedAt: 1_700_000_000_000,
			WaitMs:        12000,
			Note:          "serving cached",
		},
	})
	if len(stats) != 1 {
		t.Fatalf("len=%d", len(stats))
	}
	s := stats[0]
	if s.Status != "cached" || !s.CacheHit || s.Results != 1 || s.WaitMs != 12000 {
		t.Fatalf("stats=%+v", s)
	}
	if s.LastUpdatedAt != 1_700_000_000_000 {
		t.Fatalf("lastUpdated=%d", s.LastUpdatedAt)
	}
}

func TestOtaScrapeHasIncompleteSites_governorDeferral(t *testing.T) {
	incomplete := otaScrapeHasIncompleteSites([]otaScraperSiteResult{
		{Site: "kiwi", Offers: []map[string]interface{}{{"id": "k"}}},
		{Site: "skyscanner", Status: "paced", WaitMs: 90000},
	})
	if !incomplete {
		t.Fatal("paced sky with 0 offers should skip combined cache")
	}
}

func TestSkyGovernorDeferralWaitMs(t *testing.T) {
	wait, ok := skyGovernorDeferralWaitMs([]otaScraperSiteResult{
		{Site: "kiwi", Offers: []map[string]interface{}{{"id": "k"}}},
		{Site: "skyscanner", Status: "queued", WaitMs: 45000},
	})
	if !ok || wait != 45000 {
		t.Fatalf("queued sky: ok=%v wait=%d", ok, wait)
	}
	_, ok = skyGovernorDeferralWaitMs([]otaScraperSiteResult{
		{Site: "skyscanner", Offers: []map[string]interface{}{{"id": "s"}}, Status: "live"},
	})
	if ok {
		t.Fatal("live sky with offers must not defer")
	}
	_, ok = skyGovernorDeferralWaitMs([]otaScraperSiteResult{
		{Site: "skyscanner", Status: "error", Error: "perimeterx"},
	})
	if ok {
		t.Fatal("PX error is not a governor deferral")
	}
}

func TestOtaScrapeHasIncompleteSites_emptyUnmatched(t *testing.T) {
	incomplete := otaScrapeHasIncompleteSites([]otaScraperSiteResult{
		{Site: "kiwi", Offers: []map[string]interface{}{{"id": "k"}}},
		{Site: "skyscanner", Error: "skyscanner empty_no_capture"},
	})
	if !incomplete {
		t.Fatal("empty/refused sky must skip combined cache")
	}
}

func TestMarkSiteStatsCacheHit_clearsStickyPXError(t *testing.T) {
	stats := markSiteStatsCacheHit([]ProviderSiteStat{
		{Provider: "kiwi", Results: 3, DurationMs: 1000},
		{Provider: "skyscanner", Results: 9, DurationMs: 2000, Status: "live"},
	})
	if len(stats) != 2 {
		t.Fatalf("len=%d", len(stats))
	}
	if !stats[1].CacheHit || stats[1].Err != "" || stats[1].Status != "cached" {
		t.Fatalf("sky stats=%+v", stats[1])
	}
}

func TestOtaCache_preservesSiteStatsAcrossLaterPXLastRun(t *testing.T) {
	c := &otaScraperCache{items: map[string]otaScraperCacheEntry{}, ttl: time.Minute}
	good := []ProviderSiteStat{
		{Provider: "kiwi", Results: 3},
		{Provider: "skyscanner", Results: 9, Status: "live"},
	}
	c.set("ota|TLV|MAD|...", []ProviderResult{{ID: "1", Source: "kiwi"}}, good)

	// Simulate a later incomplete BCN search poisoning lastRun externally — cache entry must stay clean.
	cached, stats, ok := c.get("ota|TLV|MAD|...")
	if !ok || len(cached) != 1 {
		t.Fatalf("cache get ok=%v n=%d", ok, len(cached))
	}
	hit := markSiteStatsCacheHit(stats)
	note := summarizeMultisiteSites(hit)
	if strings.Contains(strings.ToLower(note), "perimeterx") || strings.Contains(note, "blocked") {
		t.Fatalf("cached MAD must not show PX note: %q", note)
	}
	if !strings.Contains(note, "skyscanner:9") {
		t.Fatalf("note=%q", note)
	}
}

func TestOtaScrapeHasIncompleteSites_coldChrome(t *testing.T) {
	incomplete := otaScrapeHasIncompleteSites([]otaScraperSiteResult{
		{Site: "kiwi", Offers: []map[string]interface{}{{"id": "k"}}},
		{Site: "skyscanner", Status: "cold_chrome", WaitMs: 120000},
	})
	if !incomplete {
		t.Fatal("cold_chrome sky with 0 offers should skip combined cache")
	}
}

func TestMaybeInvalidateAfterSkyWallClear_usesClearedGenNotQuiet(t *testing.T) {
	dir := t.TempDir()
	quiet := dir + "/sky-quiet-until"
	gen := dir + "/sky-wall-cleared-gen"
	t.Setenv("SCRAPER_SKY_QUIET_UNTIL", quiet)
	t.Setenv("SCRAPER_SKY_WALL_CLEARED_GEN", gen)

	p := &OtaScraperProvider{
		cache: &otaScraperCache{items: map[string]otaScraperCacheEntry{}, ttl: time.Minute},
	}
	p.cache.set("ota|TLV|MAD", []ProviderResult{{ID: "1"}}, []ProviderSiteStat{
		{Provider: "skyscanner", Results: 9, Status: "live"},
	})
	p.setLastSiteStats([]ProviderSiteStat{
		{Provider: "skyscanner", Results: 0, Err: "skyscanner blocked (perimeterx captcha)"},
	})

	// Wall-set quiet alone must NOT wipe cache.
	if err := os.WriteFile(quiet, []byte("9999999999999 wall\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	p.maybeInvalidateAfterSkyWallClear()
	if _, _, ok := p.cache.get("ota|TLV|MAD"); !ok {
		t.Fatal("wall quiet must not clear route cache")
	}

	// Real clear stamp must wipe sticky PX + cache.
	if err := os.WriteFile(gen, []byte("1001\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	p.maybeInvalidateAfterSkyWallClear()
	if _, _, ok := p.cache.get("ota|TLV|MAD"); ok {
		t.Fatal("wall-cleared-gen must clear route cache")
	}
	for _, s := range p.LastSiteStats() {
		if s.Provider == "skyscanner" && strings.Contains(strings.ToLower(s.Err), "perimeterx") {
			t.Fatalf("sticky PX should be cleared: %+v", s)
		}
	}
}
