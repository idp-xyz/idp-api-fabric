package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPortalBuildsReferenceUsingTheRevisionSourcePermission(t *testing.T) {
	const revision = "/v1/products/p/assets/a/revisions/r"
	const entrypoint = "openapi.yaml"
	const definition = "openapi: 3.1.2\n" +
		"info: {title: Transport demand, version: 0.1.0}\n" +
		"paths:\n  /demand:\n    get:\n      summary: List demand\n" +
		"      parameters:\n        - {name: pageSize, in: query, schema: {type: integer, maximum: 200}}\n" +
		"      responses:\n        '200':\n          description: Success\n          content:\n            application/json:\n" +
		"              schema:\n                $ref: 'schemas.yaml#/Page'\n              example: {total: 1}\n"
	const schemas = "Page:\n  type: object\n  properties:\n    total: {type: integer}\n"
	payload, err := json.Marshal(map[string]any{
		"entrypoint": entrypoint,
		"files": []map[string]any{
			{"path": entrypoint, "content_base64": []byte(definition)},
			{"path": "schemas.yaml", "content_base64": []byte(schemas)},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != revision+"/source" {
			t.Errorf("unexpected upstream %s %s", r.Method, r.URL)
		}
		if r.Header.Get("Cookie") != "" {
			t.Error("the portal forwarded a session cookie")
		}
		switch r.Header.Get("Authorization") {
		case "Bearer denied":
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte("{\"error_code\":\"FORBIDDEN\"}"))
		case "Bearer allowed":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("ETag", "\"source\"")
			_, _ = w.Write(payload)
		default:
			t.Error("the proxy omitted the caller's authorization")
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	defer upstream.Close()
	portal, err := newPortal(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	read := func(suffix, token string) *httptest.ResponseRecorder {
		t.Helper()
		request := httptest.NewRequest(http.MethodGet, "/api"+revision+suffix, nil)
		request.Header.Set("Authorization", "Bearer "+token)
		request.Header.Set("Cookie", "session=local")
		got := httptest.NewRecorder()
		portal.ServeHTTP(got, request)
		return got
	}
	denied := read("/reference", "denied")
	if denied.Code != http.StatusForbidden || denied.Body.String() != "{\"error_code\":\"FORBIDDEN\"}" {
		t.Fatalf("unauthorized reference returned %d %s", denied.Code, denied.Body)
	}
	view := read("/reference", "allowed")
	if view.Code != http.StatusOK || view.Header().Get("ETag") != "" || view.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("reference returned %d with headers %v and body %s", view.Code, view.Header(), view.Body)
	}
	for _, expected := range []string{
		"\x22title\x22:\x22Transport demand\x22", "\x22path\x22:\x22/demand\x22", "\x22method\x22:\x22GET\x22",
		"\x22name\x22:\x22pageSize\x22", "\x22maximum\x22:200", "\x22code\x22:\x22200\x22",
		"\x22name\x22:\x22total\x22", "\x22value\x22:{\x22total\x22:1}", "\x22language\x22:\x22cURL\x22",
	} {
		if !strings.Contains(view.Body.String(), expected) {
			t.Errorf("reference is missing %s", expected)
		}
	}
	raw := read("/source", "allowed")
	if raw.Code != http.StatusOK || raw.Body.String() != string(payload) || raw.Header().Get("ETag") != "\"source\"" {
		t.Fatalf("the original source changed: %d %s", raw.Code, raw.Body)
	}
}
