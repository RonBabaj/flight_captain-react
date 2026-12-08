package search

import (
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
