package main

import (
	"encoding/json"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestPortalForwardsASameOriginReleasePreparationWithCaller(t *testing.T) {
	const preparation = "{\"revision_id\":\"r\",\"check_run_id\":\"c\",\"version\":\"1.0.0\",\"waivers\":[{\"rule_id\":\"F04-GOV-002\",\"reason\":\"accepted\"}]}"
	var forwarded atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded.Add(1)
		if r.URL.Path != "/v1/products/p/assets/a/releases" || r.URL.RawQuery != "test=1" || r.Method != http.MethodPost {
			t.Errorf("upstream received %s %s", r.Method, r.URL)
		}
		if r.Header.Get("Authorization") != "Bearer example-access-token" || r.Header.Get("Cookie") != "" ||
			r.Header.Get("Content-Type") != "application/json" || r.Header.Get("X-Forwarded-User") != "" {
			t.Error("the portal forwarded the wrong identity or content headers")
		}
		body, err := io.ReadAll(r.Body)
		if err != nil || string(body) != preparation {
			t.Errorf("upstream body: %q (%v)", body, err)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Set-Cookie", "untrusted_cookie=value")
		w.Header().Set("Cache-Control", "public")
		w.Header().Set("Location", "/v1/products/p/assets/a/releases/x")
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, "{}")
	}))
	defer upstream.Close()
	handler, err := newPortal(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}

	path := "/api/v1/products/p/assets/a/releases?test=1"
	request := func(method, target, site string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, target, strings.NewReader(preparation))
		req.Header.Set("Authorization", "Bearer example-access-token")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Cookie", "session=private")
		req.Header.Set("X-Forwarded-User", "somebody-else")
		req.Header.Set("Sec-Fetch-Site", site)
		got := httptest.NewRecorder()
		handler.ServeHTTP(got, req)
		return got
	}

	if got := request(http.MethodPost, path, "cross-site"); got.Code != http.StatusForbidden {
		t.Errorf("a cross-site release preparation returned %d", got.Code)
	}
	if got := request(http.MethodPost, "/api/v1/products/p/role-assignments", "cross-site"); got.Code != http.StatusForbidden {
		t.Errorf("a cross-site role grant returned %d", got.Code)
	}
	if got := request(http.MethodPost, path, "same-origin"); got.Code != http.StatusCreated || got.Header().Get("Cache-Control") != "no-store" ||
		got.Header().Get("Set-Cookie") != "" || got.Header().Get("Location") != "" {
		t.Errorf("same-origin release preparation returned %d with headers %v", got.Code, got.Header())
	}
	if got := forwarded.Load(); got != 1 {
		t.Errorf("upstream received %d requests, want only the same-origin release preparation", got)
	}
}

// Since CR-0001 nobody asks for, withdraws or decides a review, and the
// portal forwards none of it. The reviews of before stay readable.
func TestPortalForwardsNoReviewChange(t *testing.T) {
	const revision = "/v1/products/p/assets/a/revisions/r"
	var forwarded atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"received": r.Method + " " + r.URL.RequestURI()})
	}))
	defer upstream.Close()
	handler, err := newPortal(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}

	for _, c := range []struct {
		method, path string
		want         int
	}{
		{http.MethodPost, revision + "/reviews", http.StatusMethodNotAllowed},
		{http.MethodPost, revision + "/reviews/x/withdrawal", http.StatusNotFound},
		{http.MethodPost, revision + "/reviews/x/decision", http.StatusNotFound},
		{http.MethodPost, revision + "/reviews/x", http.StatusMethodNotAllowed},
		{http.MethodGet, revision + "/reviews?page_size=100", http.StatusOK},
		{http.MethodGet, revision + "/reviews/x", http.StatusOK},
		{http.MethodGet, "/v1/products/p/workspaces/w/reviews?status=WITHDRAWN", http.StatusOK},
	} {
		req := httptest.NewRequest(c.method, "/api"+c.path, strings.NewReader("{}"))
		req.Header.Set("Authorization", "Bearer example-access-token")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		got := httptest.NewRecorder()
		handler.ServeHTTP(got, req)
		if got.Code != c.want {
			t.Errorf("%s %s returned %d, want %d", c.method, c.path, got.Code, c.want)
		}
		if c.want == http.StatusOK {
			var result map[string]string
			if err := json.Unmarshal(got.Body.Bytes(), &result); err != nil || result["received"] != c.method+" "+c.path {
				t.Errorf("the proxy returned %q for %s %s", got.Body.String(), c.method, c.path)
			}
		}
	}
	if got := forwarded.Load(); got != 3 {
		t.Errorf("upstream received %d requests, want the three read-only review requests", got)
	}
}

func TestPortalForwardsPublicationChangesWithTheRetryKey(t *testing.T) {
	const slot = "/v1/products/p/publication-targets/t/assets/a"
	const change = "{\"action\":\"WITHDRAW\",\"expected_generation\":2,\"reason\":\"incorrect contract\"}"
	var forwarded atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded.Add(1)
		if r.Method != http.MethodPost || r.URL.Path != slot+"/operations" ||
			r.Header.Get("Idempotency-Key") != "publication-retry" || r.Header.Get("Authorization") != "Bearer example-access-token" {
			t.Errorf("misrouted publication operation %s %s or wrong request headers", r.Method, r.URL)
		}
		body, err := io.ReadAll(r.Body)
		if err != nil || string(body) != change {
			t.Errorf("upstream received %q (%v), want the withdrawal request", body, err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, "{}")
	}))
	defer upstream.Close()
	handler, err := newPortal(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}

	for _, c := range []struct {
		path, site string
		want       int
	}{
		{slot + "/operations", "same-origin", http.StatusOK},
		{slot + "/operations", "cross-site", http.StatusForbidden},
		{"/v1/products/p/publication-targets/t/reconcile", "same-origin", http.StatusNotFound},
	} {
		req := httptest.NewRequest(http.MethodPost, "/api"+c.path, strings.NewReader(change))
		req.Header.Set("Authorization", "Bearer example-access-token")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", "publication-retry")
		req.Header.Set("Sec-Fetch-Site", c.site)
		got := httptest.NewRecorder()
		handler.ServeHTTP(got, req)
		if got.Code != c.want || got.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("POST %s (%s) returned %d, want %d and no-store", c.path, c.site, got.Code, c.want)
		}
	}
	if got := forwarded.Load(); got != 1 {
		t.Errorf("upstream received %d requests, want the one same-origin publication operation", got)
	}
}

func TestPortalForwardsAccessBlockReadsAndSameOriginChanges(t *testing.T) {
	const blocks = "/v1/products/p/publication-targets/t/access-blocks"
	var forwarded atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded.Add(1)
		if r.Header.Get("Authorization") != "Bearer example-access-token" || r.Header.Get("Cookie") != "" {
			t.Error("the proxy did not preserve the caller boundary")
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"received": r.Method + " " + r.URL.RequestURI()})
	}))
	defer upstream.Close()
	handler, err := newPortal(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}

	for _, c := range []struct {
		method, path, site string
		want               int
	}{
		{http.MethodGet, blocks + "?after_generation=20&page_size=20", "same-origin", http.StatusOK},
		{http.MethodPost, blocks, "same-origin", http.StatusOK},
		{http.MethodPost, blocks + "/existing/clearance", "same-origin", http.StatusOK},
		{http.MethodPost, blocks, "cross-site", http.StatusForbidden},
		{http.MethodPost, blocks + "/existing/clearance", "cross-site", http.StatusForbidden},
		{http.MethodPost, blocks + "/existing/reopen", "same-origin", http.StatusNotFound},
	} {
		req := httptest.NewRequest(c.method, "/api"+c.path, strings.NewReader("{}"))
		req.Header.Set("Authorization", "Bearer example-access-token")
		req.Header.Set("Cookie", "browser-session=private")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Sec-Fetch-Site", c.site)
		got := httptest.NewRecorder()
		handler.ServeHTTP(got, req)
		if got.Code != c.want || got.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s %s (%s) returned %d, want %d and no-store", c.method, c.path, c.site, got.Code, c.want)
		}
		if c.want == http.StatusOK {
			var result map[string]string
			if err := json.Unmarshal(got.Body.Bytes(), &result); err != nil || result["received"] != c.method+" "+c.path {
				t.Errorf("the proxy returned %q for %s %s", got.Body.String(), c.method, c.path)
			}
		}
	}
	if got := forwarded.Load(); got != 3 {
		t.Errorf("upstream received %d requests, want only the three allowed requests", got)
	}
}

func TestPortalForwardsASameOriginCheckRunWithItsBaseline(t *testing.T) {
	const checks = "/v1/products/p/assets/a/revisions/r/check-runs"
	var forwarded atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded.Add(1)
		if r.Method != http.MethodPost || r.URL.Path != checks || r.URL.RawQuery != "baseline_revision_id=b" ||
			r.Header.Get("Authorization") != "Bearer example-access-token" || r.Header.Get("Cookie") != "" {
			t.Errorf("misrouted check run %s %s or wrong caller", r.Method, r.URL)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Location", checks+"/c")
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, "{}")
	}))
	defer upstream.Close()
	handler, err := newPortal(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}

	for _, c := range []struct {
		path, site string
		want       int
	}{
		{checks + "?baseline_revision_id=b", "same-origin", http.StatusCreated},
		{checks + "?baseline_revision_id=b", "cross-site", http.StatusForbidden},
		{checks + "/c", "same-origin", http.StatusMethodNotAllowed},
	} {
		req := httptest.NewRequest(http.MethodPost, "/api"+c.path, nil)
		req.Header.Set("Authorization", "Bearer example-access-token")
		req.Header.Set("Cookie", "browser-session=private")
		req.Header.Set("Sec-Fetch-Site", c.site)
		got := httptest.NewRecorder()
		handler.ServeHTTP(got, req)
		if got.Code != c.want || got.Header().Get("Cache-Control") != "no-store" || got.Header().Get("Location") != "" {
			t.Errorf("POST %s (%s) returned %d with %v, want %d, no-store and no upstream location", c.path, c.site, got.Code, got.Header(), c.want)
		}
	}
	if got := forwarded.Load(); got != 1 {
		t.Errorf("upstream received %d requests, want the one same-origin check run", got)
	}
}

func TestPortalForwardsASameOriginAssetRegistrationAndRevisionImport(t *testing.T) {
	const assets = "/v1/products/p/assets"
	const revisions = assets + "/a/revisions"
	var forwarded atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded.Add(1)
		body, _ := io.ReadAll(r.Body)
		if r.Method != http.MethodPost || r.URL.Path != assets && r.URL.Path != revisions ||
			r.Header.Get("Content-Type") != "application/json" || string(body) != `{"entrypoint":"openapi.yaml"}` ||
			r.Header.Get("Authorization") != "Bearer example-access-token" || r.Header.Get("Cookie") != "" {
			t.Errorf("misrouted %s %s with %q or wrong caller", r.Method, r.URL, body)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Location", r.URL.Path+"/x")
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, "{}")
	}))
	defer upstream.Close()
	handler, err := newPortal(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}

	for _, c := range []struct {
		path, site string
		want       int
	}{
		{assets, "same-origin", http.StatusCreated},
		{revisions, "same-origin", http.StatusCreated},
		{assets, "cross-site", http.StatusForbidden},
		{revisions, "cross-site", http.StatusForbidden},
		{revisions + "/r", "same-origin", http.StatusMethodNotAllowed},
	} {
		req := httptest.NewRequest(http.MethodPost, "/api"+c.path, strings.NewReader(`{"entrypoint":"openapi.yaml"}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer example-access-token")
		req.Header.Set("Cookie", "browser-session=private")
		req.Header.Set("Sec-Fetch-Site", c.site)
		got := httptest.NewRecorder()
		handler.ServeHTTP(got, req)
		if got.Code != c.want || got.Header().Get("Cache-Control") != "no-store" || got.Header().Get("Location") != "" {
			t.Errorf("POST %s (%s) returned %d with %v, want %d, no-store and no upstream location", c.path, c.site, got.Code, got.Header(), c.want)
		}
	}
	if got := forwarded.Load(); got != 2 {
		t.Errorf("upstream received %d requests, want the same-origin registration and import", got)
	}
}

func TestPortalServesTheWorkbenchAndRefusesAnHTMLAPIResponse(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, "<script>alert(1)</script>")
	}))
	defer upstream.Close()
	handler, err := newPortal(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	// Every file of the front end is served, so a module that is added
	// without its route fails here rather than in the browser.
	files, err := fs.ReadDir(web, "web")
	if err != nil {
		t.Fatal(err)
	}
	paths := []string{"/"}
	for _, file := range files {
		// The articles of web/help are TestPortalHelp's.
		if file.Name() != "index.html" && !file.IsDir() {
			paths = append(paths, "/"+file.Name())
		}
	}
	for _, path := range paths {
		got := httptest.NewRecorder()
		handler.ServeHTTP(got, httptest.NewRequest(http.MethodGet, path, nil))
		if got.Code != http.StatusOK || got.Body.Len() == 0 || got.Header().Get("Content-Security-Policy") == "" {
			t.Errorf("%s returned %d and %d bytes with headers %v", path, got.Code, got.Body.Len(), got.Header())
		}
	}
	got := httptest.NewRecorder()
	handler.ServeHTTP(got, httptest.NewRequest(http.MethodGet, "/api/v1/caller", nil))
	if got.Code != http.StatusBadGateway || !strings.Contains(got.Body.String(), "FABRIC_UNAVAILABLE") {
		t.Errorf("unexpected upstream HTML returned %d %q", got.Code, got.Body.String())
	}
}

func TestPortalForwardsExplicitManagementRoutes(t *testing.T) {
	const asset = "/v1/products/p/assets/a"
	var forwarded atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"received": r.Method + " " + r.URL.RequestURI()})
	}))
	defer upstream.Close()
	handler, err := newPortal(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}

	for _, c := range []struct {
		method, path string
		want         int
	}{
		{http.MethodGet, "/v1/products/p/assets?workspace_id=w&q=ship&check_status=FAIL&page_size=20", http.StatusOK},
		{http.MethodGet, asset + "/publications?page_size=100", http.StatusOK},
		{http.MethodGet, asset + "/revisions/r/reviews?page_size=100", http.StatusOK},
		{http.MethodGet, "/v1/products/p/publication-targets/t/assets?page_size=100", http.StatusOK},
		{http.MethodGet, asset + "/revisions/r/compatibility?baseline_revision_id=b", http.StatusOK},
		{http.MethodGet, "/v1/products/p/audit-records?action=release.prepare&outcome=DENIED&recorded_since=2026-11-26T00%3A00%3A00.000Z&page_size=50", http.StatusOK},
		{http.MethodPost, "/v1/products/p/audit-records", http.StatusMethodNotAllowed},
		{http.MethodGet, asset + "/revisions/r/source", http.StatusOK},
		{http.MethodPost, "/v1/products/p/workspaces", http.StatusOK},
		{http.MethodDelete, "/v1/products/p/workspaces/w", http.StatusMethodNotAllowed},
		{http.MethodGet, asset + "/unregistered", http.StatusNotFound},
	} {
		req := httptest.NewRequest(c.method, "/api"+c.path, nil)
		req.Header.Set("Authorization", "Bearer example-access-token")
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		got := httptest.NewRecorder()
		handler.ServeHTTP(got, req)
		if got.Code != c.want {
			t.Errorf("%s %s returned %d, want %d", c.method, c.path, got.Code, c.want)
		}
		if c.want == http.StatusOK {
			var result map[string]string
			if err := json.Unmarshal(got.Body.Bytes(), &result); err != nil || result["received"] != c.method+" "+c.path {
				t.Errorf("the proxy returned %q for %s %s", got.Body.String(), c.method, c.path)
			}
		}
	}
	if got := forwarded.Load(); got != 8 {
		t.Errorf("upstream received %d requests, want the eight explicitly registered requests", got)
	}
}

func TestPortalPreservesConditionalUpdatesAndLimitsBinaryResponsesToArtifactRoutes(t *testing.T) {
	const brand = "/v1/products/p/brand"
	const audience = "/v1/products/p/audience-configs/c"
	const release = "/v1/products/p/assets/a/releases/r"
	const slot = "/v1/products/p/publication-targets/t/assets/a"
	const current = `"current"`
	var writes atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPut:
			writes.Add(1)
			if r.Header.Get("If-Match") != current {
				t.Error("conditional update lost If-Match")
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("ETag", `"updated"`)
			_, _ = io.WriteString(w, "{}")
		case http.MethodDelete:
			writes.Add(1)
			w.WriteHeader(http.StatusNoContent)
		case http.MethodGet:
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("X-Artifact-Digest", "sha256:fixture")
			_, _ = io.WriteString(w, "original bytes")
		}
	}))
	defer upstream.Close()
	handler, err := newPortal(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		method, path, site string
		want               int
	}{
		{http.MethodPut, brand, "same-origin", http.StatusOK},
		{http.MethodPut, brand, "cross-site", http.StatusForbidden},
		{http.MethodDelete, audience, "same-origin", http.StatusNoContent},
		{http.MethodGet, release + "/artifact", "same-origin", http.StatusOK},
		{http.MethodGet, slot + "/artifact", "same-origin", http.StatusOK},
		{http.MethodGet, release, "same-origin", http.StatusBadGateway},
	} {
		req := httptest.NewRequest(c.method, "/api"+c.path, nil)
		req.Header.Set("Sec-Fetch-Site", c.site)
		req.Header.Set("If-Match", current)
		got := httptest.NewRecorder()
		handler.ServeHTTP(got, req)
		if got.Code != c.want {
			t.Errorf("%s %s (%s) returned %d, want %d", c.method, c.path, c.site, got.Code, c.want)
		}
		if c.method == http.MethodPut && c.want == http.StatusOK && got.Header().Get("ETag") != `"updated"` {
			t.Error("conditional update lost new ETag")
		}
		if c.method == http.MethodGet && c.want == http.StatusOK &&
			(got.Body.String() != "original bytes" || got.Header().Get("Content-Disposition") == "" ||
				got.Header().Get("X-Artifact-Digest") != "sha256:fixture" || got.Header().Get("Cache-Control") != "no-store") {
			t.Errorf("download returned %q with headers %v", got.Body.String(), got.Header())
		}
	}
	if writes.Load() != 2 {
		t.Errorf("proxied %d writes, want the two same-origin writes", writes.Load())
	}
}

// The portal forwards what the gateway routes of an external provider API
// take: the owner registers, configures and resumes a target, a publisher
// changes its slot. A route is never withdrawn, and nothing else of the
// gateway route targets is forwarded.
func TestPortalForwardsTheGatewayRouteChangesOfTheWorkflow(t *testing.T) {
	const target = "/v1/products/p/gateway-route-targets/t"
	var forwarded []string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded = append(forwarded, r.Method+" "+r.URL.Path+" "+r.Header.Get("Idempotency-Key"))
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, "{}")
	}))
	defer upstream.Close()
	handler, err := newPortal(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		method, path string
		want         int
	}{
		{http.MethodGet, "/v1/products/p/gateway-route-targets", http.StatusOK},
		{http.MethodPost, "/v1/products/p/gateway-route-targets", http.StatusOK},
		{http.MethodGet, target, http.StatusOK},
		{http.MethodPut, target + "/configuration", http.StatusOK},
		{http.MethodPost, target + "/resumption", http.StatusOK},
		{http.MethodGet, target + "/assets/a", http.StatusOK},
		{http.MethodGet, target + "/assets/a/operations", http.StatusOK},
		{http.MethodPost, target + "/assets/a/operations", http.StatusOK},
		{http.MethodDelete, target, http.StatusMethodNotAllowed},
		{http.MethodPost, target + "/assets/a/withdrawal", http.StatusNotFound},
	} {
		req := httptest.NewRequest(c.method, "/api"+c.path, strings.NewReader("{}"))
		req.Header.Set("Authorization", "Bearer example-access-token")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", "gateway-retry")
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		got := httptest.NewRecorder()
		handler.ServeHTTP(got, req)
		if got.Code != c.want {
			t.Errorf("%s %s returned %d, want %d", c.method, c.path, got.Code, c.want)
		}
	}
	if len(forwarded) != 8 || forwarded[7] != "POST "+target+"/assets/a/operations gateway-retry" {
		t.Errorf("forwarded %v", forwarded)
	}
}

func TestPortalForwardsAPublishWithTheRetryKey(t *testing.T) {
	const publish = "/v1/products/p/assets/a/publish"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != publish || r.Header.Get("Idempotency-Key") != "publish-retry" {
			t.Errorf("misrouted publish %s %s or wrong request headers", r.Method, r.URL)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, "{}")
	}))
	defer upstream.Close()
	handler, err := newPortal(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api"+publish, strings.NewReader("{}"))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Idempotency-Key", "publish-retry")
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	got := httptest.NewRecorder()
	handler.ServeHTTP(got, req)
	if got.Code != http.StatusOK {
		t.Fatalf("POST %s returned %d", publish, got.Code)
	}
}

func TestPortalForwardsTheReleaseBoardAndAPublishOfARelease(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"received": r.Method + " " + r.URL.RequestURI() + " " + r.Header.Get("Idempotency-Key")})
	}))
	defer upstream.Close()
	handler, err := newPortal(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ method, path, key string }{
		{http.MethodGet, "/v1/products/p/release-board?page_size=100", ""},
		{http.MethodGet, "/v1/products/p/activity?occurred_since=2026-12-01T00%3A00%3A00Z&performed_by_subject=bo", ""},
		{http.MethodGet, "/v1/products/p/access-blocks?status=CLEARED&page_size=20", ""},
		{http.MethodPost, "/v1/products/p/assets/a/releases/r/publish", "release-retry"},
	} {
		req := httptest.NewRequest(c.method, "/api"+c.path, strings.NewReader("{}"))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		if c.key != "" {
			req.Header.Set("Idempotency-Key", c.key)
		}
		got := httptest.NewRecorder()
		handler.ServeHTTP(got, req)
		var result map[string]string
		if got.Code != http.StatusOK || json.Unmarshal(got.Body.Bytes(), &result) != nil || result["received"] != c.method+" "+c.path+" "+c.key {
			t.Errorf("%s %s returned %d %q", c.method, c.path, got.Code, got.Body.String())
		}
	}
}

func TestPortalForwardsConsumersAccessAndAnnouncements(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"received": r.Method + " " + r.URL.RequestURI() + " " + r.Header.Get("If-Match")})
	}))
	defer upstream.Close()
	handler, err := newPortal(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	const asset = "/v1/products/p/assets/a"
	for _, c := range []struct{ method, path, version string }{
		{http.MethodGet, "/v1/consumers?product_id=p", ""},
		{http.MethodPost, "/v1/consumers", ""},
		{http.MethodGet, "/v1/consumers/c", ""},
		{http.MethodPut, "/v1/consumers/c", `"1"`},
		{http.MethodGet, "/v1/caller/access-grants", ""},
		{http.MethodGet, "/v1/caller/announcements?page_size=1", ""},
		{http.MethodGet, "/v1/products/p/access-requests", ""},
		{http.MethodGet, asset + "/access-grants", ""},
		{http.MethodPost, asset + "/access-grants", ""},
		{http.MethodGet, asset + "/access-grants/g", ""},
		{http.MethodPost, asset + "/access-grants/g/transitions", `"2"`},
		{http.MethodGet, asset + "/announcements?current=true", ""},
		{http.MethodPost, asset + "/announcements", ""},
		{http.MethodPost, asset + "/announcements/n/withdrawal", ""},
		{http.MethodGet, asset + "/announcements/n/acknowledgements", ""},
		{http.MethodPost, asset + "/announcements/n/acknowledgements", ""},
		{http.MethodGet, asset + "/changelog?page_size=20", ""},
	} {
		req := httptest.NewRequest(c.method, "/api"+c.path, strings.NewReader("{}"))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		if c.version != "" {
			req.Header.Set("If-Match", c.version)
		}
		got := httptest.NewRecorder()
		handler.ServeHTTP(got, req)
		var result map[string]string
		if got.Code != http.StatusOK || json.Unmarshal(got.Body.Bytes(), &result) != nil || result["received"] != c.method+" "+c.path+" "+c.version {
			t.Errorf("%s %s returned %d %q", c.method, c.path, got.Code, got.Body.String())
		}
	}
}
