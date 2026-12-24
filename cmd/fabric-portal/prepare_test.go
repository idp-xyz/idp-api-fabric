package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	publication "go.idp.xyz/idp-api-fabric/internal/publication/domain"
)

// The page guesses by the same rule the server admits by; publish_app_test.mjs
// reads the same cases.
func TestPrefixCases(t *testing.T) {
	content, err := os.ReadFile("testdata/prefix_cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Prefixes []string
		Path     string
		Covered  bool
	}
	if err := json.Unmarshal(content, &cases); err != nil || len(cases) == 0 {
		t.Fatal(err)
	}
	for _, c := range cases {
		if got := publication.Covers(c.Prefixes, c.Path); got != c.Covered {
			t.Errorf("Covers(%q, %q) = %v", c.Prefixes, c.Path, got)
		}
	}
}

func prepareRequest(t *testing.T, handler http.Handler, body any, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	encoded, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/portal/prepare-contract", strings.NewReader(string(encoded)))
	request.Header.Set("Content-Type", "application/json")
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	answer := httptest.NewRecorder()
	handler.ServeHTTP(answer, request)
	return answer
}

const application = `{"openapi": "3.1.0", "info": {"title": "Shop", "version": "3"}, "paths": {
 "/api/items": {"get": {"summary": "List", "responses": {"200": {"description": "ok", "content": {"application/json": {"schema": {"$ref": "#/components/schemas/Item"}}}}}},
  "delete": {"operationId": "drop", "responses": {}}},
 "/api/_debug": {"get": {"responses": {}}},
 "/api/internal/jobs": {"post": {"responses": {}}},
 "/api/hidden": {"get": {"x-internal": true, "responses": {}}},
 "/health": {"get": {"responses": {"200": {"description": "ok", "content": {"application/json": {"schema": {"$ref": "#/components/schemas/Health"}}}}}}}
}, "components": {"schemas": {"Item": {"type": "string"}, "Health": {"type": "string"}}}}`

func TestPrepareContract(t *testing.T) {
	handler, err := newPortal("http://127.0.0.1:1")
	if err != nil {
		t.Fatal(err)
	}
	call := map[string]any{"path": "shop.json", "content": application, "path_prefixes": []string{"/api"},
		"methods": []string{"GET", "POST"}, "leave_out": []any{},
		"keep": []any{map[string]string{"method": "POST", "path": "/api/internal/jobs"}, map[string]string{"method": "GET", "path": "/health"}}}
	answer := prepareRequest(t, handler, call, nil)
	var result prepareResult
	if answer.Code != http.StatusOK || json.Unmarshal(answer.Body.Bytes(), &result) != nil {
		t.Fatalf("%d %s", answer.Code, answer.Body)
	}
	got := map[string]string{}
	for _, operation := range result.Operations {
		got[operation.Method+" "+operation.Path+" "+operation.Summary] = operation.Why
	}
	for name, why := range map[string]string{
		"GET /api/items List": "", "DELETE /api/items drop": "OUTSIDE_METHODS", "GET /api/_debug ": "INTERNAL",
		"POST /api/internal/jobs ": "", "GET /api/hidden ": "INTERNAL", "GET /health ": "OUTSIDE_PATHS",
	} {
		if found, listed := got[name]; !listed || found != why {
			t.Errorf("%s: %q (listed %v), want %q", name, found, listed, why)
		}
	}
	if result.Title != "Shop" || result.Version != "3" || !strings.Contains(result.Content, "ingressToken") ||
		strings.Contains(result.Content, "Health") || strings.Contains(result.Content, "delete") ||
		!strings.Contains(result.Content, "/api/internal/jobs") {
		t.Errorf("the contract: %s %s\n%s", result.Title, result.Version, result.Content)
	}

	// The same file and choices make the same bytes, so that importing again
	// finds the revision.
	if again := prepareRequest(t, handler, call, nil); again.Body.String() != answer.Body.String() {
		t.Error("a second preparation differs")
	}
	call["leave_out"] = []any{map[string]string{"method": "GET", "path": "/api/items"}, map[string]string{"method": "POST", "path": "/api/internal/jobs"}}
	none := prepareRequest(t, handler, call, nil)
	if none.Code != http.StatusOK || !strings.Contains(none.Body.String(), `"content":""`) || !strings.Contains(none.Body.String(), "CHOSEN") {
		t.Errorf("nothing to publish: %d %s", none.Code, none.Body)
	}
}

func TestPrepareContractRefuses(t *testing.T) {
	handler, err := newPortal("http://127.0.0.1:1")
	if err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]struct {
		path, content string
		status        int
		says          string
	}{
		"broken JSON": {"a.json", "{\n \"openapi\": \"3.1.0\",\n oops\n}", 422, "第 3 行"},
		"broken YAML": {"a.yaml", "openapi: 3.1.0\ninfo: [\n", 422, "行附近"},
		"not OpenAPI": {"a.json", `{"a": 1}`, 422, "没有 paths"},
		"too large":   {"a.json", strings.Repeat(" ", maxPrepareDocument+1), 413, "1.5 MB"},
	} {
		answer := prepareRequest(t, handler, map[string]any{"path": c.path, "content": c.content, "path_prefixes": []string{"/"}}, nil)
		if answer.Code != c.status || !strings.Contains(answer.Body.String(), c.says) {
			t.Errorf("%s: %d %s", name, answer.Code, answer.Body)
		}
	}
	body := map[string]any{"path": "a.json", "content": application}
	if answer := prepareRequest(t, handler, body, map[string]string{"Sec-Fetch-Site": "cross-site"}); answer.Code != http.StatusForbidden {
		t.Errorf("another site: %d", answer.Code)
	}
	if answer := prepareRequest(t, handler, body, map[string]string{"Content-Type": "text/plain"}); answer.Code != http.StatusBadRequest {
		t.Errorf("another content type: %d", answer.Code)
	}
}
