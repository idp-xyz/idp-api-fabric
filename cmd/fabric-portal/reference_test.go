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

func TestPortalReadsPublishedDocumentationUnderTheArtifactPermission(t *testing.T) {
	const slot = "/v1/products/p/publication-targets/t/assets/a"
	artifact, err := json.Marshal(map[string]any{
		"format": "fabric-openapi-source/v1", "entrypoint": "openapi.yaml",
		"files": []map[string]any{{"path": "openapi.yaml", "content_base64": []byte(
			"openapi: 3.1.2\ninfo: {title: Published, version: 1.0.0}\n" +
				"paths:\n  /demand:\n    get:\n      summary: List demand\n      responses:\n        '200': {description: OK}\n")}},
	})
	if err != nil {
		t.Fatal(err)
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != slot+"/artifact" {
			t.Errorf("unexpected upstream %s %s", r.Method, r.URL)
		}
		if r.Header.Get("Authorization") != "Bearer reader" {
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"status":404,"error_code":"PUBLISHED_ARTIFACT_NOT_FOUND"}`))
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("X-Artifact-Digest", "sha256:abc")
		_, _ = w.Write(artifact)
	}))
	defer upstream.Close()
	targets, err := parseDebugTargets(`[{"id":"local","product":"p","url":"http://127.0.0.1:1"}]`)
	if err != nil {
		t.Fatal(err)
	}
	portal, err := newPortal(upstream.URL, targets...)
	if err != nil {
		t.Fatal(err)
	}
	read := func(token string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodGet, "/api"+slot+"/reference", nil)
		request.Header.Set("Authorization", "Bearer "+token)
		got := httptest.NewRecorder()
		portal.ServeHTTP(got, request)
		return got
	}
	got := read("reader")
	for _, want := range []string{`"title":"Published"`, `"path":"/demand"`, `"artifact_digest":"sha256:abc"`, `"id":"local"`} {
		if !strings.Contains(got.Body.String(), want) {
			t.Errorf("the reference lacks %s: %d %s", want, got.Code, got.Body)
		}
	}
	if got.Header().Get("Content-Type") != "application/json" || got.Header().Get("Content-Disposition") != "" {
		t.Errorf("headers %v", got.Header())
	}
	if refused := read("stranger"); refused.Code != http.StatusNotFound || strings.Contains(refused.Body.String(), "Published") {
		t.Errorf("a stranger reads %d %s", refused.Code, refused.Body)
	}

	// The console refuses what the published contract does not have, and
	// whoever does not read the artifact.
	send := func(token, path string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodPost, "/api"+slot+"/debug-requests", strings.NewReader(
			`{"target":"local","method":"GET","path":"`+path+`","path_parameters":{},"query":[],"headers":[]}`))
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("Authorization", "Bearer "+token)
		got := httptest.NewRecorder()
		portal.ServeHTTP(got, request)
		return got
	}
	for _, c := range []struct {
		token, path, code string
		status            int
	}{
		{"stranger", "/demand", "PUBLISHED_ARTIFACT_NOT_FOUND", http.StatusNotFound},
		{"reader", "/other", "DEBUG_OPERATION_UNKNOWN", http.StatusBadRequest},
		{"reader", "/demand", "DEBUG_TARGET_UNREACHABLE", http.StatusBadGateway},
	} {
		if got := send(c.token, c.path); got.Code != c.status || !strings.Contains(got.Body.String(), c.code) {
			t.Errorf("%s %s: %d %s", c.token, c.path, got.Code, got.Body)
		}
	}
}
