package search

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestIsTransientScraperConnErr(t *testing.T) {
	cases := []struct {
		msg  string
		want bool
	}{
		{`Post "http://flight-scraper:3099/v1/search": EOF`, true},
		{`Get "http://flight-scraper:3099/health": dial tcp: connection refused`, true},
		{`read: connection reset by peer`, true},
		{`context deadline exceeded`, false},
		{`context canceled`, false},
		{`multisite scraper status 500: boom`, false},
	}
	for _, tc := range cases {
		got := isTransientScraperConnErr(errString(tc.msg))
		if got != tc.want {
			t.Fatalf("%q: got %v want %v", tc.msg, got, tc.want)
		}
	}
}

type errString string

func (e errString) Error() string { return string(e) }

func TestPostScrapeRetriesTransientEOF(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := hits.Add(1)
		if n == 1 {
			// Close without response → client sees unexpected EOF.
			hj, ok := w.(http.Hijacker)
			if !ok {
				t.Fatalf("hijack unsupported")
			}
			conn, _, err := hj.Hijack()
			if err != nil {
				t.Fatalf("hijack: %v", err)
			}
			_ = conn.Close()
			return
		}
		_ = json.NewEncoder(w).Encode(otaScraperSearchResponse{
			Sites: []otaScraperSiteResult{
				{Site: "kiwi", Offers: []map[string]any{{"price": 100}}},
			},
		})
	}))
	defer srv.Close()

	p := &OtaScraperProvider{
		baseURL: srv.URL,
		client:  &http.Client{Timeout: 5 * time.Second},
		sites:   []string{"kiwi"},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	parsed, err := p.postScrape(ctx, otaScraperSearchRequest{
		Origin: "TLV", Destination: "VIE", DepartureDate: "2026-12-22", Adults: 1,
	})
	if err != nil {
		t.Fatalf("postScrape: %v", err)
	}
	if hits.Load() < 2 {
		t.Fatalf("expected retry after EOF, hits=%d", hits.Load())
	}
	if len(parsed.Sites) != 1 || parsed.Sites[0].Site != "kiwi" {
		t.Fatalf("unexpected payload: %+v", parsed)
	}
}

func TestPostScrapeExhaustsRetries(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "no hijack", 500)
			return
		}
		conn, _, err := hj.Hijack()
		if err != nil {
			return
		}
		_ = conn.Close()
	}))
	defer srv.Close()

	p := &OtaScraperProvider{
		baseURL: srv.URL,
		client:  &http.Client{Timeout: 2 * time.Second},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	_, err := p.postScrape(ctx, otaScraperSearchRequest{
		Origin: "TLV", Destination: "VIE", DepartureDate: "2026-12-22", Adults: 1,
	})
	if err == nil {
		t.Fatal("expected error after exhausted retries")
	}
	msg := err.Error()
	if !strings.Contains(strings.ToLower(msg), "eof") && !strings.Contains(strings.ToLower(msg), "connection") {
		// Still wrapped as multisite scraper request
		if !strings.Contains(msg, "multisite scraper request") {
			t.Fatalf("unexpected err: %v", err)
		}
	}
	sanitized := SanitizeProviderErrorForUser(msg)
	if strings.Contains(sanitized, "EOF") || strings.Contains(sanitized, "Post ") {
		t.Fatalf("sanitize leaked transport: %q", sanitized)
	}
	_ = io.Discard
}
