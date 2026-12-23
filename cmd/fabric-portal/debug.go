package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/contractregistry/adapters/openapi/reference"
)

// A debug request is the one request the portal sends anywhere but the Fabric
// API, so it is held to what an operator and a recorded contract allow
// (F05 §11). The operator lists the services a product's contracts may be
// tried against; without that list the portal sends nothing. The caller must
// be able to read the revision, or the published artifact of the slot, and
// the request must be an operation of it.
// A redirect is returned, not followed. Nothing of a request or its response
// is kept, and the log names only the operation and its outcome.
const (
	debugTargetsVariable = "IDP_FABRIC_PORTAL_DEBUG_TARGETS"
	maxDebugTargets      = 32
	maxDebugCall         = 512 << 10 // the JSON of one debug request
	maxDebugResponse     = 1 << 20   // the response body returned to the caller
	maxDebugPairs        = 64
	maxDebugInFlight     = 8 // requests the portal has out at once, across all callers
	debugTimeout         = 20 * time.Second
)

// debugTarget is a service that the contracts of one product may be tried
// against.
type debugTarget struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Product string `json:"product"`
	URL     string `json:"url"`
	base    *url.URL
}

type debugTargetView struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	URL   string `json:"url"`
}

var debugTargetID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)

func parseDebugTargets(config string) ([]debugTarget, error) {
	if strings.TrimSpace(config) == "" {
		return nil, nil
	}
	decoder := json.NewDecoder(strings.NewReader(config))
	decoder.DisallowUnknownFields()
	var targets []debugTarget
	if err := decoder.Decode(&targets); err != nil || decoder.More() {
		return nil, errors.New(debugTargetsVariable + " must be a JSON array of {id, label, product, url}")
	}
	if len(targets) > maxDebugTargets {
		return nil, fmt.Errorf("%s lists more than %d targets", debugTargetsVariable, maxDebugTargets)
	}
	seen := map[string]bool{}
	for i := range targets {
		target := &targets[i]
		base, err := url.Parse(target.URL)
		switch {
		case !debugTargetID.MatchString(target.ID) || seen[target.ID]:
			return nil, fmt.Errorf("%s: target %d needs an id of its own, of lower-case letters, digits and hyphens", debugTargetsVariable, i+1)
		case target.Product == "":
			return nil, fmt.Errorf("%s: target %q needs the product it serves", debugTargetsVariable, target.ID)
		case err != nil || base.Hostname() == "" || base.Scheme != "http" && base.Scheme != "https" ||
			base.User != nil || base.RawQuery != "" || base.ForceQuery || base.Fragment != "":
			return nil, fmt.Errorf("%s: target %q needs an HTTP(S) address without credentials, query or fragment", debugTargetsVariable, target.ID)
		}
		seen[target.ID] = true
		if target.Label == "" {
			target.Label = target.ID
		}
		base.Path, base.RawPath = strings.TrimSuffix(base.Path, "/"), strings.TrimSuffix(base.RawPath, "/")
		target.base, target.URL = base, base.String()
	}
	return targets, nil
}

func debugTargetsOf(targets []debugTarget, product string) []debugTargetView {
	views := []debugTargetView{}
	for _, target := range targets {
		if target.Product == product {
			views = append(views, debugTargetView{ID: target.ID, Label: target.Label, URL: target.URL})
		}
	}
	return views
}

type debugPair struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type debugCall struct {
	Target         string            `json:"target"`
	Method         string            `json:"method"`
	Path           string            `json:"path"` // as the contract writes it, with its {parameters}
	PathParameters map[string]string `json:"path_parameters"`
	Query          []debugPair       `json:"query"`
	Headers        []debugPair       `json:"headers"`
	ContentType    string            `json:"content_type"`
	Body           *string           `json:"body"`
}

// debugResult is always a call a target answered: the portal has no mock.
type debugResult struct {
	Mode       string      `json:"mode"`
	Target     string      `json:"target"`
	Method     string      `json:"method"`
	URL        string      `json:"url"`
	Status     int         `json:"status"`
	StatusText string      `json:"status_text"`
	DurationMS int64       `json:"duration_ms"`
	Headers    []debugPair `json:"headers"`
	Body       []byte      `json:"body_base64"`
	Truncated  bool        `json:"truncated"`
}

// debugRefusal is the error code of a request the portal does not send.
type debugRefusal string

func (r debugRefusal) Error() string { return string(r) }

const (
	debugRequestInvalid   debugRefusal = "DEBUG_REQUEST_INVALID"
	debugOperationUnknown debugRefusal = "DEBUG_OPERATION_UNKNOWN"
)

type debugger struct {
	fabric  *url.URL
	targets []debugTarget
	source  *http.Client // reads the contract from the Fabric API as the caller
	egress  *http.Client // sends to a target
	out     chan struct{}
}

func newDebugger(fabric *url.URL, targets []debugTarget, timeout time.Duration) *debugger {
	direct := func() *http.Transport {
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.Proxy = nil
		return transport
	}
	egress := direct()
	egress.DisableKeepAlives = true
	egress.MaxResponseHeaderBytes = 64 << 10
	unfollowed := func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &debugger{
		fabric: fabric, targets: targets,
		source: &http.Client{Transport: direct(), Timeout: 10 * time.Second, CheckRedirect: unfollowed},
		egress: &http.Client{Transport: egress, Timeout: timeout, CheckRedirect: unfollowed},
		out:    make(chan struct{}, maxDebugInFlight),
	}
}

func (d *debugger) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var call debugCall
	mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxDebugCall))
	decoder.DisallowUnknownFields()
	if mediaType != "application/json" || decoder.Decode(&call) != nil || decoder.More() {
		debugProblem(w, http.StatusBadRequest, string(debugRequestInvalid), "")
		return
	}
	// The Fabric API decides whether the caller reads this contract, before
	// the caller learns anything of the targets.
	document, status, code, trace := d.contract(r)
	if status != http.StatusOK {
		debugProblem(w, status, code, trace)
		return
	}
	product := r.PathValue("product")
	found := slices.IndexFunc(d.targets, func(t debugTarget) bool { return t.ID == call.Target && t.Product == product })
	if found < 0 {
		debugProblem(w, http.StatusNotFound, "DEBUG_TARGET_UNKNOWN", "")
		return
	}
	target := d.targets[found]
	request, err := debugRequest(r.Context(), target, document, call)
	if err != nil {
		var refusal debugRefusal
		if !errors.As(err, &refusal) {
			refusal = debugRequestInvalid
		}
		debugProblem(w, http.StatusBadRequest, string(refusal), "")
		return
	}
	select {
	case d.out <- struct{}{}:
		defer func() { <-d.out }()
	default:
		debugProblem(w, http.StatusTooManyRequests, "DEBUG_BUSY", "")
		return
	}
	sent := []any{"product", product, "asset", r.PathValue("asset")}
	if slot := r.PathValue("target"); slot != "" {
		sent = append(sent, "publication_target", slot)
	} else {
		sent = append(sent, "revision", r.PathValue("revision"))
	}
	sent = append(sent, "target", target.ID, "method", call.Method, "path", call.Path)
	started := time.Now()
	response, err := d.egress.Do(request)
	var data []byte
	if err == nil {
		defer response.Body.Close()
		data, err = io.ReadAll(io.LimitReader(response.Body, maxDebugResponse+1))
	}
	elapsed := time.Since(started).Milliseconds()
	if err != nil {
		if r.Context().Err() != nil {
			return // the caller gave up
		}
		status, code := http.StatusBadGateway, "DEBUG_TARGET_UNREACHABLE"
		var timeout interface{ Timeout() bool }
		if errors.Is(err, context.DeadlineExceeded) || errors.As(err, &timeout) && timeout.Timeout() {
			status, code = http.StatusGatewayTimeout, "DEBUG_TARGET_TIMEOUT"
		}
		slog.WarnContext(r.Context(), "fabric-portal debug request failed", append(sent, "error_code", code, "duration_ms", elapsed)...)
		debugProblem(w, status, code, "")
		return
	}
	slog.InfoContext(r.Context(), "fabric-portal debug request sent", append(sent, "status", response.StatusCode, "duration_ms", elapsed)...)
	result := debugResult{
		Mode: "LIVE", Target: target.ID, Method: call.Method, URL: request.URL.String(),
		Status: response.StatusCode, StatusText: response.Status, DurationMS: elapsed,
		Headers: []debugPair{}, Body: data[:min(len(data), maxDebugResponse)], Truncated: len(data) > maxDebugResponse,
	}
	for _, name := range slices.Sorted(maps.Keys(response.Header)) {
		for _, value := range response.Header[name] {
			result.Headers = append(result.Headers, debugPair{Name: name, Value: value})
		}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(result)
}

// contract reads the reference of a revision, or of what a publication slot
// serves, with the caller's own access token. A status other than 200 comes with the error code to answer with.
func (d *debugger) contract(r *http.Request) (document reference.Document, status int, code, trace string) {
	of, read := "/source", readRevisionReference
	if r.PathValue("target") != "" {
		of, read = "/artifact", readArtifactReference
	}
	upstream := func(path string) string {
		return strings.TrimSuffix(strings.TrimPrefix(path, "/api"), "/debug-requests") + of
	}
	address := *d.fabric
	address.Path = upstream(r.URL.Path)
	if r.URL.RawPath != "" {
		address.RawPath = upstream(r.URL.RawPath)
	}
	request, err := http.NewRequestWithContext(r.Context(), http.MethodGet, address.String(), nil)
	if err != nil {
		return document, http.StatusBadGateway, "FABRIC_UNAVAILABLE", ""
	}
	request.Header.Set("Accept", "application/json, application/octet-stream")
	if authorization := r.Header.Get("Authorization"); authorization != "" {
		request.Header.Set("Authorization", authorization)
	}
	response, err := d.source.Do(request)
	if err != nil {
		return document, http.StatusBadGateway, "FABRIC_UNAVAILABLE", ""
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		var refusal struct {
			ErrorCode string `json:"error_code"`
			TraceID   string `json:"trace_id"`
		}
		_ = json.NewDecoder(io.LimitReader(response.Body, 64<<10)).Decode(&refusal)
		if response.StatusCode < 400 || response.StatusCode >= 500 {
			return document, http.StatusBadGateway, "FABRIC_UNAVAILABLE", refusal.TraceID
		}
		return document, response.StatusCode, refusal.ErrorCode, refusal.TraceID
	}
	document, err = read(response.Body)
	if err != nil {
		return document, http.StatusBadGateway, "CONTRACT_REFERENCE_UNAVAILABLE", ""
	}
	return document, http.StatusOK, "", ""
}

func debugProblem(w http.ResponseWriter, status int, code, trace string) {
	problem := map[string]any{"status": status}
	if code != "" {
		problem["error_code"] = code
	}
	if trace != "" {
		problem["trace_id"] = trace
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(problem)
}

// debugMethods leaves out CONNECT and TRACE, which ask a server to relay.
var debugMethods = []string{
	http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodOptions,
}

// debugRequest is the request of call to target, if the contract has the
// operation and the rest of the call is something a target should be sent.
func debugRequest(ctx context.Context, target debugTarget, document reference.Document, call debugCall) (*http.Request, error) {
	declared, takesBody := false, false
	for _, operation := range document.Operations {
		if operation.Method == call.Method && operation.Path == call.Path {
			declared, takesBody = true, operation.RequestBody != nil
			break
		}
	}
	if !declared || !slices.Contains(debugMethods, call.Method) {
		return nil, debugOperationUnknown
	}
	address, err := target.address(call.Path, call.PathParameters, call.Query)
	if err != nil {
		return nil, err
	}
	var body io.Reader
	if call.Body != nil {
		if mediaType, _, err := mime.ParseMediaType(call.ContentType); err != nil || mediaType == "" || !takesBody {
			return nil, debugRequestInvalid
		}
		body = strings.NewReader(*call.Body)
	}
	request, err := http.NewRequestWithContext(ctx, call.Method, address.String(), body)
	if err != nil || len(call.Headers) > maxDebugPairs {
		return nil, debugRequestInvalid
	}
	request.Header.Set("User-Agent", "idp-fabric-portal-debug")
	for _, header := range call.Headers {
		if !debugHeaderAllowed(header) {
			return nil, debugRequestInvalid
		}
		request.Header.Add(header.Name, header.Value)
	}
	if call.Body != nil {
		request.Header.Set("Content-Type", call.ContentType)
	}
	return request, nil
}

// address fills the contract's path with the caller's values under the
// target's own address. A value is one path segment and never a way out of
// the path the contract names.
func (t debugTarget) address(template string, values map[string]string, query []debugPair) (*url.URL, error) {
	if !strings.HasPrefix(template, "/") || len(query) > maxDebugPairs {
		return nil, debugRequestInvalid
	}
	var path strings.Builder
	literal := func(text string) {
		for i, piece := range strings.Split(text, "/") {
			if i > 0 {
				path.WriteByte('/')
			}
			path.WriteString(url.PathEscape(piece))
		}
	}
	for rest := template; ; {
		open := strings.IndexByte(rest, '{')
		if open < 0 {
			literal(rest)
			break
		}
		length := strings.IndexByte(rest[open:], '}')
		value := ""
		if length > 0 {
			value = values[rest[open+1:open+length]]
		}
		if value == "" {
			return nil, debugRequestInvalid
		}
		literal(rest[:open])
		path.WriteString(url.PathEscape(value))
		rest = rest[open+length+1:]
	}
	for _, segment := range strings.Split(path.String(), "/") {
		if plain, err := url.PathUnescape(segment); err != nil || plain == "." || plain == ".." {
			return nil, debugRequestInvalid
		}
	}
	address := *t.base
	address.RawPath = t.base.EscapedPath() + path.String()
	plain, err := url.PathUnescape(address.RawPath)
	if err != nil {
		return nil, debugRequestInvalid
	}
	address.Path = plain
	pairs := make([]string, 0, len(query))
	for _, pair := range query {
		if pair.Name == "" {
			return nil, debugRequestInvalid
		}
		pairs = append(pairs, url.QueryEscape(pair.Name)+"="+url.QueryEscape(pair.Value))
	}
	address.RawQuery = strings.Join(pairs, "&")
	return &address, nil
}

// These headers shape the connection, or say who a request came through,
// which a service may believe of a neighbour on its own network. The portal
// sets the body's Content-Type itself.
var refusedDebugHeaders = []string{
	"Host", "Content-Length", "Content-Type", "Transfer-Encoding", "Accept-Encoding", "Connection", "Keep-Alive",
	"Upgrade", "Te", "Trailer", "Expect", "Proxy-Authorization", "Proxy-Authenticate", "Proxy-Connection",
	"Forwarded", "Via", "X-Real-Ip",
}

func debugHeaderAllowed(header debugPair) bool {
	if header.Name == "" || len(header.Value) > 8<<10 {
		return false
	}
	for _, c := range []byte(header.Name) {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("!#$%&'*+-.^_`|~", c) >= 0) {
			return false
		}
	}
	for _, c := range []byte(header.Value) {
		if c < ' ' && c != '\t' || c == 0x7f {
			return false
		}
	}
	name := http.CanonicalHeaderKey(header.Name)
	return !slices.Contains(refusedDebugHeaders, name) && !strings.HasPrefix(name, "X-Forwarded-")
}
