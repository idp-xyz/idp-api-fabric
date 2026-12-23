package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestConsoleLinksAreHTTPSOrThisMachine(t *testing.T) {
	for _, empty := range []string{"", "  ", "[]"} {
		if links, err := parseConsoleLinks(empty); err != nil || links == nil || len(links) != 0 {
			t.Errorf("%q: %v %v", empty, links, err)
		}
	}
	good := `[{"gateway_pool":"egress","url":"https://console.example/requests?pool=egress#top"},` +
		`{"api_asset_id":"a1","url":"http://127.0.0.1:9000/"},{"gateway_pool":"local","url":"http://localhost/"}]`
	if links, err := parseConsoleLinks(good); err != nil || len(links) != 3 {
		t.Fatalf("%v %v", links, err)
	}
	for _, bad := range []string{
		`{}`, `null`, `[{"url":"https://c.example"}]`, `[{"gateway_pool":"p","api_asset_id":"a","url":"https://c.example"}]`,
		`[{"gateway_pool":"p","url":"http://c.example"}]`, `[{"gateway_pool":"p","url":"javascript:alert(1)"}]`,
		`[{"gateway_pool":"p","url":"https://user:secret@c.example"}]`, `[{"gateway_pool":"p","url":"/relative"}]`,
		`[{"gateway_pool":"p","url":"https://c.example","label":"x"}]`,
		`[{"gateway_pool":"p","url":"https://c.example"},{"gateway_pool":"p","url":"https://d.example"}]`,
		`[] []`,
	} {
		if _, err := parseConsoleLinks(bad); err == nil {
			t.Errorf("%s is accepted", bad)
		}
	}
}

func TestPortalListsTheConsoleLinks(t *testing.T) {
	portal, err := newPortal("http://127.0.0.1:1")
	if err != nil {
		t.Fatal(err)
	}
	links, err := parseConsoleLinks(`[{"gateway_pool":"egress","url":"https://console.example/"}]`)
	if err != nil {
		t.Fatal(err)
	}
	got := httptest.NewRecorder()
	serveConsoleLinks(links, portal).ServeHTTP(got, httptest.NewRequest(http.MethodGet, "/console-links.json", nil))
	if got.Code != http.StatusOK || strings.TrimSpace(got.Body.String()) != `[{"gateway_pool":"egress","url":"https://console.example/"}]` {
		t.Fatalf("%d %s", got.Code, got.Body)
	}
}
