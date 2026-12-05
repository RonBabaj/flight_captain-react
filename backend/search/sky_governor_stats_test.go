package search

import (
	"strings"
	"testing"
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
