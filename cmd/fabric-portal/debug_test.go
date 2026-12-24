package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

const debugRevision = "/v1/products/p/assets/a/revisions/r"

const debugContract = "openapi: 3.1.2\n" +
	"info: {title: Transport demand, version: 0.1.0}\n" +
	"paths:\n" +
	"  /demand/{item}:\n" +
	"    get:\n" +
	"      security: [{bearer: []}]\n" +
	"      parameters:\n" +
	"        - {name: item, in: path, required: true, schema: {type: string}}\n" +
	"        - {name: state, in: query, schema: {type: array, items: {type: string, enum: [OPEN, CLOSED]}}}\n" +
	"      responses: {'200': {description: Found}}\n" +
	"    put:\n" +
	"      parameters:\n" +
	"        - {name: item, in: path, required: true, schema: {type: string}}\n" +
	"      requestBody:\n" +
	"        content:\n" +
	"          application/json:\n" +
	"            schema: {type: object, properties: {note: {type: string}}}\n" +
	"      responses: {'204': {description: Stored}}\n" +
	"  /moved:\n    get:\n      responses: {'302': {description: Elsewhere}}\n" +
	"  /large:\n    get:\n      responses: {'200': {description: Large}}\n" +
	"  /slow:\n    get:\n      responses: {'200': {description: Late}}\n" +
	"components:\n  securitySchemes:\n    bearer: {type: http, scheme: bearer}\n"

// debugFabric answers the revision source to the caller "allowed" only.
func debugFabric(t *testing.T) *httptest.Server {
	t.Helper()
	payload, err := json.Marshal(map[string]any{
		"entrypoint": "openapi.yaml",
		"files":      []map[string]any{{"path": "openapi.yaml", "content_base64": []byte(debugContract)}},
	})
	if err != nil {
		t.Fatal(err)
	}
	fabric := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != debugRevision+"/source" || r.Header.Get("Cookie") != "" {
			t.Errorf("the Fabric API received %s %s with cookie %q", r.Method, r.URL, r.Header.Get("Cookie"))
		}
		if r.Header.Get("Authorization") != "Bearer allowed" {
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"status":403,"error_code":"FORBIDDEN","trace_id":"trace-1"}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(payload)
	}))
	t.Cleanup(fabric.Close)
	return fabric
}

// debugService echoes what it receives and counts it.
func debugService(t *testing.T, received *atomic.Int32) *httptest.Server {
	t.Helper()
	var service *httptest.Server
	service = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received.Add(1)
		switch r.URL.Path {
		case "/base/moved":
			w.Header().Set("Location", service.URL+"/base/demand/elsewhere")
			w.WriteHeader(http.StatusFound)
		case "/base/large":
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write(bytes.Repeat([]byte("x"), maxDebugResponse+10))
		case "/base/slow":
			select {
			case <-r.Context().Done():
			case <-time.After(5 * time.Second):
			}
		default:
			body, _ := io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			w.Header().Add("X-Served", "one")
			_ = json.NewEncoder(w).Encode(map[string]string{
				"method": r.Method, "uri": r.URL.RequestURI(), "authorization": r.Header.Get("Authorization"),
				"cookie": r.Header.Get("Cookie"), "content_type": r.Header.Get("Content-Type"), "body": string(body),
				"agent": r.UserAgent(), "tenant": r.Header.Get("X-Tenant"),
			})
		}
	}))
	t.Cleanup(service.Close)
	return service
}

func debugSend(handler http.Handler, token, site, call string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodPost, "/api"+debugRevision+"/debug-requests", strings.NewReader(call))
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("Cookie", "session=local")
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Sec-Fetch-Site", site)
	got := httptest.NewRecorder()
	handler.ServeHTTP(got, request)
	return got
}

func TestPortalSendsADebugRequestTheContractAndTheOperatorAllow(t *testing.T) {
	var received atomic.Int32
	fabric, service := debugFabric(t), debugService(t, &received)
	targets, err := parseDebugTargets(`[
		{"id":"tms-dev","label":"TMS dev","product":"p","url":"` + service.URL + `/base/"},
		{"id":"other","product":"q","url":"` + service.URL + `"}]`)
	if err != nil {
		t.Fatal(err)
	}
	portal, err := newPortal(fabric.URL, targets...)
	if err != nil {
		t.Fatal(err)
	}
	sent := func(call string) (debugResult, map[string]string) {
		t.Helper()
		got := debugSend(portal, "allowed", "same-origin", call)
		var result debugResult
		if got.Code != http.StatusOK || got.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(got.Body.Bytes(), &result) != nil {
			t.Fatalf("%s returned %d %s", call, got.Code, got.Body)
		}
		var echo map[string]string
		_ = json.Unmarshal(result.Body, &echo)
		return result, echo
	}

	result, echo := sent(`{"target":"tms-dev","method":"GET","path":"/demand/{item}","path_parameters":{"item":"a/b c"},
		"query":[{"name":"state","value":"OPEN"},{"name":"state","value":"CLOSED"},{"name":"q","value":"x&y"}],
		"headers":[{"name":"Authorization","value":"Bearer service-token"},{"name":"X-Tenant","value":"north"}]}`)
	const uri = "/base/demand/a%2Fb%20c?state=OPEN&state=CLOSED&q=x%26y"
	if result.Mode != "LIVE" || result.Target != "tms-dev" || result.Status != http.StatusOK || result.URL != service.URL+uri ||
		result.Truncated || !strings.Contains(result.StatusText, "200") {
		t.Errorf("the result was %+v", result)
	}
	// The service gets the credentials typed for it, never the caller's Fabric token or session.
	if echo["method"] != "GET" || echo["uri"] != uri || echo["authorization"] != "Bearer service-token" || echo["cookie"] != "" ||
		echo["tenant"] != "north" || echo["agent"] != "idp-fabric-portal-debug" {
		t.Errorf("the service received %v", echo)
	}
	served := false
	for _, header := range result.Headers {
		served = served || header.Name == "X-Served" && header.Value == "one"
	}
	if !served {
		t.Errorf("the response headers were %v", result.Headers)
	}

	_, echo = sent(`{"target":"tms-dev","method":"PUT","path":"/demand/{item}","path_parameters":{"item":"7"},
		"content_type":"application/json; charset=utf-8","body":"{\"note\":\"late\"}"}`)
	if echo["method"] != "PUT" || echo["uri"] != "/base/demand/7" || echo["content_type"] != "application/json; charset=utf-8" ||
		echo["body"] != `{"note":"late"}` || echo["authorization"] != "" {
		t.Errorf("the service received %v", echo)
	}

	before := received.Load()
	result, _ = sent(`{"target":"tms-dev","method":"GET","path":"/moved"}`)
	location := ""
	for _, header := range result.Headers {
		if header.Name == "Location" {
			location = header.Value
		}
	}
	if result.Status != http.StatusFound || location != service.URL+"/base/demand/elsewhere" || received.Load() != before+1 {
		t.Errorf("a redirect returned %d to %q after %d requests", result.Status, location, received.Load()-before)
	}

	result, _ = sent(`{"target":"tms-dev","method":"GET","path":"/large"}`)
	if !result.Truncated || len(result.Body) != maxDebugResponse {
		t.Errorf("a large response returned %d bytes, truncated %t", len(result.Body), result.Truncated)
	}
}

func TestPortalRefusesADebugRequestOutsideTheContractOrTheTargets(t *testing.T) {
	var received atomic.Int32
	fabric, service := debugFabric(t), debugService(t, &received)
	targets, err := parseDebugTargets(`[
		{"id":"tms-dev","product":"p","url":"` + service.URL + `/base"},
		{"id":"other","product":"q","url":"` + service.URL + `"}]`)
	if err != nil {
		t.Fatal(err)
	}
	portal, err := newPortal(fabric.URL, targets...)
	if err != nil {
		t.Fatal(err)
	}
	const read = `"target":"tms-dev","method":"GET","path":"/demand/{item}"`
	for _, c := range []struct {
		name, token, site, call string
		status                  int
		code                    string
	}{
		{"a path the contract lacks", "allowed", "same-origin", `{"target":"tms-dev","method":"GET","path":"/admin"}`, 400, "DEBUG_OPERATION_UNKNOWN"},
		{"a method the path lacks", "allowed", "same-origin", `{"target":"tms-dev","method":"DELETE","path":"/demand/{item}","path_parameters":{"item":"7"}}`, 400, "DEBUG_OPERATION_UNKNOWN"},
		{"a filled path in place of the contract's", "allowed", "same-origin", `{"target":"tms-dev","method":"GET","path":"/demand/7"}`, 400, "DEBUG_OPERATION_UNKNOWN"},
		{"a parent directory", "allowed", "same-origin", `{` + read + `,"path_parameters":{"item":".."}}`, 400, "DEBUG_REQUEST_INVALID"},
		{"a missing path parameter", "allowed", "same-origin", `{` + read + `}`, 400, "DEBUG_REQUEST_INVALID"},
		{"a forwarding header", "allowed", "same-origin", `{` + read + `,"path_parameters":{"item":"7"},"headers":[{"name":"x-forwarded-for","value":"10.0.0.1"}]}`, 400, "DEBUG_REQUEST_INVALID"},
		{"a host header", "allowed", "same-origin", `{` + read + `,"path_parameters":{"item":"7"},"headers":[{"name":"Host","value":"internal"}]}`, 400, "DEBUG_REQUEST_INVALID"},
		{"a header that carries a line break", "allowed", "same-origin", `{` + read + `,"path_parameters":{"item":"7"},"headers":[{"name":"X-Tenant","value":"a\r\nHost: b"}]}`, 400, "DEBUG_REQUEST_INVALID"},
		{"a body for an operation without one", "allowed", "same-origin", `{` + read + `,"path_parameters":{"item":"7"},"content_type":"application/json","body":"{}"}`, 400, "DEBUG_REQUEST_INVALID"},
		{"an address of the caller's own", "allowed", "same-origin", `{` + read + `,"path_parameters":{"item":"7"},"url":"http://127.0.0.1/"}`, 400, "DEBUG_REQUEST_INVALID"},
		{"another product's target", "allowed", "same-origin", `{"target":"other","method":"GET","path":"/demand/{item}","path_parameters":{"item":"7"}}`, 404, "DEBUG_TARGET_UNKNOWN"},
		{"an unlisted target", "allowed", "same-origin", `{"target":"` + service.URL + `","method":"GET","path":"/demand/{item}","path_parameters":{"item":"7"}}`, 404, "DEBUG_TARGET_UNKNOWN"},
		{"a caller who cannot read the revision", "denied", "same-origin", `{` + read + `,"path_parameters":{"item":"7"}}`, 403, "FORBIDDEN"},
		{"a caller who cannot read it, for an unlisted target", "denied", "same-origin", `{"target":"nowhere","method":"GET","path":"/demand/{item}"}`, 403, "FORBIDDEN"},
		{"another site", "allowed", "cross-site", `{` + read + `,"path_parameters":{"item":"7"}}`, 403, ""},
	} {
		got := debugSend(portal, c.token, c.site, c.call)
		var problem struct {
			ErrorCode string `json:"error_code"`
			TraceID   string `json:"trace_id"`
		}
		_ = json.Unmarshal(got.Body.Bytes(), &problem)
		if got.Code != c.status || problem.ErrorCode != c.code {
			t.Errorf("%s returned %d %s, want %d %s", c.name, got.Code, got.Body, c.status, c.code)
		}
		if c.code == "FORBIDDEN" && problem.TraceID != "trace-1" {
			t.Errorf("%s lost the Fabric API's trace: %s", c.name, got.Body)
		}
	}
	if got := received.Load(); got != 0 {
		t.Errorf("the service received %d refused requests", got)
	}
}

func TestPortalSendsNoDebugRequestWithoutTargets(t *testing.T) {
	fabric := debugFabric(t)
	portal, err := newPortal(fabric.URL)
	if err != nil {
		t.Fatal(err)
	}
	call := `{"target":"tms-dev","method":"GET","path":"/demand/{item}","path_parameters":{"item":"7"}}`
	if got := debugSend(portal, "allowed", "same-origin", call); got.Code != http.StatusNotFound {
		t.Errorf("a debug request without targets returned %d %s", got.Code, got.Body)
	}
}

func TestPortalListsTheDebugTargetsOfTheProductInItsReference(t *testing.T) {
	fabric := debugFabric(t)
	targets, err := parseDebugTargets(`[
		{"id":"tms-dev","label":"TMS dev","product":"p","url":"https://tms.dev.example/api/"},
		{"id":"other","product":"q","url":"https://other.example"}]`)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		targets []debugTarget
		want    string
	}{
		{targets, `"debug_targets":[{"id":"tms-dev","label":"TMS dev","url":"https://tms.dev.example/api"}]`},
		{nil, `"debug_targets":[]`},
	} {
		portal, err := newPortal(fabric.URL, c.targets...)
		if err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest(http.MethodGet, "/api"+debugRevision+"/reference", nil)
		request.Header.Set("Authorization", "Bearer allowed")
		got := httptest.NewRecorder()
		portal.ServeHTTP(got, request)
		body := got.Body.String()
		for _, expected := range []string{
			c.want, `"credentials":[{"header":"Authorization","prefix":"Bearer "}]`, `"enum":["OPEN","CLOSED"]`,
			`"sample_media_type":"application/json"`, `"sample":"{\n  \"note\": \"string\"\n}"`,
		} {
			if got.Code != http.StatusOK || !strings.Contains(body, expected) {
				t.Errorf("the reference returned %d without %s: %s", got.Code, expected, body)
			}
		}
	}
}

// refusingURL is an address that refuses connections until the test ends. Its
// port stays bound without a listener, so nothing else can be given it.
func refusingURL(t *testing.T) string {
	t.Helper()
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Close(fd) })
	if err := syscall.Bind(fd, &syscall.SockaddrInet4{Addr: [4]byte{127, 0, 0, 1}}); err != nil {
		t.Fatal(err)
	}
	bound, err := syscall.Getsockname(fd)
	if err != nil {
		t.Fatal(err)
	}
	return fmt.Sprintf("http://127.0.0.1:%d", bound.(*syscall.SockaddrInet4).Port)
}

func TestPortalReportsADebugTargetThatDoesNotAnswer(t *testing.T) {
	var received atomic.Int32
	fabric, service := debugFabric(t), debugService(t, &received)
	targets, err := parseDebugTargets(`[
		{"id":"slow","product":"p","url":"` + service.URL + `/base"},
		{"id":"closed","product":"p","url":"` + refusingURL(t) + `"}]`)
	if err != nil {
		t.Fatal(err)
	}
	upstream, err := url.Parse(fabric.URL)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.Handle("POST /api/v1/products/{product}/assets/{asset}/revisions/{revision}/debug-requests",
		newDebugger(upstream, targets, 100*time.Millisecond))
	for _, c := range []struct {
		call   string
		status int
		code   string
	}{
		{`{"target":"slow","method":"GET","path":"/slow"}`, http.StatusGatewayTimeout, "DEBUG_TARGET_TIMEOUT"},
		{`{"target":"closed","method":"GET","path":"/slow"}`, http.StatusBadGateway, "DEBUG_TARGET_UNREACHABLE"},
	} {
		got := debugSend(mux, "allowed", "same-origin", c.call)
		if got.Code != c.status || !strings.Contains(got.Body.String(), c.code) {
			t.Errorf("%s returned %d %s, want %d %s", c.call, got.Code, got.Body, c.status, c.code)
		}
	}
}

func TestPortalBoundsTheDebugRequestsItHasOut(t *testing.T) {
	fabric := debugFabric(t)
	arrived, release := make(chan struct{}, maxDebugInFlight), make(chan struct{})
	service := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		arrived <- struct{}{}
		<-release
	}))
	defer service.Close()
	targets, err := parseDebugTargets(`[{"id":"held","product":"p","url":"` + service.URL + `"}]`)
	if err != nil {
		t.Fatal(err)
	}
	portal, err := newPortal(fabric.URL, targets...)
	if err != nil {
		t.Fatal(err)
	}
	const call = `{"target":"held","method":"GET","path":"/slow"}`
	var held sync.WaitGroup
	for range maxDebugInFlight {
		held.Go(func() {
			if got := debugSend(portal, "allowed", "same-origin", call); got.Code != http.StatusOK {
				t.Errorf("a held request returned %d %s", got.Code, got.Body)
			}
		})
	}
	for range maxDebugInFlight {
		<-arrived
	}
	if got := debugSend(portal, "allowed", "same-origin", call); got.Code != http.StatusTooManyRequests || !strings.Contains(got.Body.String(), "DEBUG_BUSY") {
		t.Errorf("one request too many returned %d %s", got.Code, got.Body)
	}
	close(release)
	held.Wait()
	if got := debugSend(portal, "allowed", "same-origin", call); got.Code != http.StatusOK {
		t.Errorf("a request after the others ended returned %d %s", got.Code, got.Body)
	}
}

func TestDebugTargetsAreAnOperatorsExplicitList(t *testing.T) {
	for _, config := range []string{"", "  ", "[]"} {
		if targets, err := parseDebugTargets(config); err != nil || len(targets) != 0 {
			t.Errorf("%q gave %v, %v", config, targets, err)
		}
	}
	targets, err := parseDebugTargets(`[{"id":"tms-dev","product":"p","url":"http://tms.dev.example:8443/api/"}]`)
	if err != nil || len(targets) != 1 || targets[0].Label != "tms-dev" || targets[0].URL != "http://tms.dev.example:8443/api" {
		t.Fatalf("a target without a label gave %+v, %v", targets, err)
	}
	for _, config := range []string{
		`{"id":"a","product":"p","url":"http://a.example"}`,
		`[{"id":"a","product":"p","url":"http://a.example"}] []`,
		`[{"id":"a","product":"p","url":"http://a.example","methods":["GET"]}]`,
		`[{"id":"A","product":"p","url":"http://a.example"}]`,
		`[{"id":"a","product":"p","url":"http://a.example"},{"id":"a","product":"q","url":"http://b.example"}]`,
		`[{"id":"a","url":"http://a.example"}]`,
		`[{"id":"a","product":"p","url":"ftp://a.example"}]`,
		`[{"id":"a","product":"p","url":"a.example"}]`,
		`[{"id":"a","product":"p","url":"http://user:secret@a.example"}]`,
		`[{"id":"a","product":"p","url":"http://a.example?x=1"}]`,
		`[{"id":"a","product":"p","url":"http://a.example/#top"}]`,
	} {
		if targets, err := parseDebugTargets(config); err == nil {
			t.Errorf("%s was accepted as %+v", config, targets)
		}
	}
}
