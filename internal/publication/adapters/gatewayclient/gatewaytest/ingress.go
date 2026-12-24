package gatewaytest

import (
	"bytes"
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
)

// Route is a path of a set with its methods.
type Route struct {
	Path    string   `json:"path"`
	Methods []string `json:"methods"`
}

// Backend is an application of the pool opened to Fabric.
type Backend struct {
	Hostname, ServiceRef string
	Prefixes, Methods    []string
	Handwritten          []Route
}

// Set is a route set as the endpoint takes it.
type Set struct {
	GatewayPool          string   `json:"gateway_pool"`
	Environment          string   `json:"environment"`
	PublicHostname       string   `json:"public_hostname"`
	BackendServiceRef    string   `json:"backend_service_ref"`
	APIAssetRef          string   `json:"api_asset_ref"`
	ApprovalRef          string   `json:"approval_ref"`
	ExpectedGeneration   *int64   `json:"expected_generation"`
	AcknowledgedClosures []string `json:"acknowledged_closures"`
	Routes               *[]Route `json:"routes"`
}

// Envelope is the body of a publication.
type Envelope struct {
	IdempotencyKey string `json:"idempotency_key"`
	ReleaseRef     string `json:"release_ref"`
	TargetID       string `json:"target_id"`
	RouteSet       Set    `json:"route_set"`
}

type record struct {
	IdempotencyKey string `json:"idempotency_key"`
	ReleaseRef     string `json:"release_ref"`
	TargetID       string `json:"target_id"`
	State          string `json:"state"`
	DesiredDigest  string `json:"desired_digest"`
	ObservedDigest string `json:"observed_digest"`
	ReceivedAt     string `json:"received_at"`
	routes         []Route
}

type served struct {
	Source     string `json:"source"`
	ReleaseRef string `json:"release_ref"`
	TargetID   string `json:"target_id"`
	RouteCount int    `json:"route_count"`
}

type taken struct {
	body    []byte
	backend string
	state   string
}

// Ingress is the publication endpoint of one ingress pool.
type Ingress struct {
	mu         sync.Mutex
	Pool       string
	generation int64
	backends   map[string]Backend
	keys       map[string]taken
	latest     map[string]*record
	serving    map[string]served
	// outcome is the state the next publication of a backend ends in, where
	// it is not the one that takes effect.
	outcome map[string]string
	// answers are given to the next requests of the method instead of what
	// the endpoint would do.
	answers map[string][]Answer
	// excerpt, where set, is how every read of the excerpt is answered.
	excerpt *Answer
	// Taken are the publications taken, in order, and Posts every body that
	// was posted.
	Taken []Envelope
	Posts [][]byte
}

// Answer is an answer of the script. Drop closes the connection without one;
// with Take the publication is taken first, so only its answer is lost.
type Answer struct {
	Status int
	Body   map[string]any
	Drop   bool
	Take   bool
}

func NewIngress(pool string, backends map[string]Backend) *Ingress {
	g := &Ingress{Pool: pool, backends: backends, keys: map[string]taken{}, latest: map[string]*record{},
		serving: map[string]served{}, outcome: map[string]string{}, answers: map[string][]Answer{}}
	for key, backend := range backends {
		g.serving[key] = served{Source: "HANDWRITTEN", RouteCount: len(backend.Handwritten)}
	}
	return g
}

// Next scripts the answers of the next requests of the method.
func (g *Ingress) Next(method string, answers ...Answer) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.answers[method] = append(g.answers[method], answers...)
}

// AnswerExcerpt answers every read of the excerpt so from now on, or, with
// nil, with the excerpt of the pool again.
func (g *Ingress) AnswerExcerpt(answer *Answer) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.excerpt = answer
}

// Excerpt is the body of an answer of GET /v1/ingress-target as the pool is.
func (g *Ingress) Excerpt() map[string]any {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.excerptBody()
}

func (g *Ingress) excerptBody() map[string]any {
	backends := []any{}
	for _, key := range slices.Sorted(maps.Keys(g.backends)) {
		b := g.backends[key]
		backends = append(backends, map[string]any{
			"backend_key": key, "public_hostname": b.Hostname, "backend_service_ref": b.ServiceRef,
			"path_prefixes": append([]string{}, b.Prefixes...), "methods": append([]string{}, b.Methods...),
			"handwritten_routes": append([]Route{}, b.Handwritten...),
		})
	}
	environment, _, _ := strings.Cut(strings.TrimPrefix(g.Pool, "ingress-"), "-")
	return map[string]any{"generation": g.generation, "target": map[string]any{
		"format": "idp-ingress-target/v1", "gateway_pool": g.Pool,
		"gateway_environment": strings.ToUpper(environment), "backends": backends,
	}}
}

// Leave makes the next publication of the backend end in the state.
func (g *Ingress) Leave(backend, state string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.outcome[backend] = state
}

// Settle is the gateway's reconciliation of what it left uncertain.
func (g *Ingress) Settle(backend, state string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	latest := g.latest[backend]
	latest.State = state
	if state == "ACTIVE" || state == "REVOKED" {
		g.takeEffect(backend, latest)
	}
}

// SetGeneration moves the generation of the pool, as a publication of
// somebody else does.
func (g *Ingress) SetGeneration(generation int64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.generation = generation
}

func (g *Ingress) Generation() int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.generation
}

func (g *Ingress) takeEffect(backend string, latest *record) {
	latest.DesiredDigest, latest.ObservedDigest = "sha256:"+latest.IdempotencyKey, "sha256:"+latest.IdempotencyKey
	g.generation++
	now := served{Source: "FABRIC", ReleaseRef: latest.ReleaseRef, TargetID: latest.TargetID, RouteCount: len(latest.routes)}
	if len(latest.routes) == 0 {
		now.Source = "NONE"
	}
	g.serving[backend] = now
}

var settled = map[string]bool{"ACTIVE": true, "REJECTED": true, "CANCELED": true, "FAILED": true, "SUPERSEDED": true, "REVOKED": true}

func (g *Ingress) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	answer := func(status int, body any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(body)
	}
	if peer := r.TLS.PeerCertificates; len(peer) == 0 || len(peer[0].URIs) != 1 || peer[0].URIs[0].String() != Identity {
		answer(http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
		return
	}
	if r.URL.Path == "/v1/ingress-target" && r.Method == http.MethodGet {
		switch {
		case g.excerpt == nil:
			answer(http.StatusOK, g.excerptBody())
		case g.excerpt.Drop:
			panic(http.ErrAbortHandler)
		default:
			answer(g.excerpt.Status, g.excerpt.Body)
		}
		return
	}
	key, found := strings.CutPrefix(r.URL.Path, "/v1/route-sets/")
	if !found {
		answer(http.StatusNotFound, map[string]any{"error": "not_found"})
		return
	}
	var raw []byte
	if r.Method == http.MethodPost {
		raw, _ = io.ReadAll(r.Body)
		g.Posts = append(g.Posts, raw)
	}
	var scripted *Answer
	if queued := g.answers[r.Method]; len(queued) > 0 {
		scripted, g.answers[r.Method] = &queued[0], queued[1:]
	}
	give := answer
	if scripted != nil {
		if scripted.Take {
			g.publish(key, raw, func(int, any) {})
		}
		if scripted.Drop {
			panic(http.ErrAbortHandler)
		}
		give(scripted.Status, scripted.Body)
		return
	}
	switch {
	case r.Method == http.MethodGet && strings.HasSuffix(key, "/status"):
		g.status(strings.TrimSuffix(key, "/status"), answer)
	case r.Method == http.MethodPost:
		g.publish(key, raw, answer)
	default:
		answer(http.StatusMethodNotAllowed, map[string]any{"error": "method_not_allowed"})
	}
}

func (g *Ingress) status(key string, answer func(int, any)) {
	if _, opened := g.backends[key]; !opened {
		answer(http.StatusNotFound, map[string]any{"error": "not_found"})
		return
	}
	body := map[string]any{"backend_key": key, "generation": g.generation, "serving": g.serving[key], "latest": nil}
	if latest := g.latest[key]; latest != nil {
		body["latest"] = latest
	}
	answer(http.StatusOK, body)
}

var template = regexp.MustCompile(`\{[^{}/]*\}`)

func shape(method, path string) string { return method + " " + template.ReplaceAllString(path, "{}") }

func (g *Ingress) publish(key string, raw []byte, answer func(int, any)) {
	refuse := func(reason string, problems ...map[string]any) {
		if len(problems) == 0 {
			problems = []map[string]any{{"reason": reason, "path": "", "method": ""}}
		}
		answer(http.StatusUnprocessableEntity, map[string]any{
			"error": "invalid", "reason": problems[0]["reason"], "problems": problems, "problem_count": len(problems)})
	}
	conflict := func(reason string) {
		answer(http.StatusConflict, map[string]any{"error": "conflict", "reason": reason})
	}
	var envelope Envelope
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&envelope); err != nil {
		refuse("schema")
		return
	}
	set := envelope.RouteSet
	for _, member := range []string{envelope.IdempotencyKey, envelope.ReleaseRef, envelope.TargetID, set.GatewayPool, set.Environment,
		set.PublicHostname, set.BackendServiceRef, set.APIAssetRef, set.ApprovalRef} {
		if member == "" {
			refuse("schema")
			return
		}
	}
	if set.ExpectedGeneration == nil || set.Routes == nil {
		refuse("schema")
		return
	}
	accepted := func(state string) {
		answer(http.StatusAccepted, map[string]any{"backend_key": key, "release_ref": envelope.ReleaseRef, "state": state})
	}
	if before, found := g.keys[envelope.IdempotencyKey]; found {
		if before.backend != key || !bytes.Equal(before.body, raw) {
			conflict("idempotency_key_reused")
			return
		}
		accepted(before.state)
		return
	}
	for _, latest := range g.latest {
		if !settled[latest.State] {
			conflict("publish_in_progress")
			return
		}
	}
	if *set.ExpectedGeneration != g.generation {
		conflict("generation_conflict")
		return
	}
	backend, opened := g.backends[key]
	switch {
	case set.GatewayPool != g.Pool:
		refuse("pool_mismatch")
		return
	case !opened:
		refuse("backend_unknown")
		return
	case set.PublicHostname != backend.Hostname || set.BackendServiceRef != backend.ServiceRef:
		refuse("backend_mismatch")
		return
	}
	if latest := g.latest[key]; latest != nil && latest.TargetID != envelope.TargetID && g.serving[key].RouteCount > 0 {
		refuse("backend_held_by_another_target")
		return
	}
	var problems []map[string]any
	problem := func(reason, path, method string) {
		problems = append(problems, map[string]any{"reason": reason, "path": path, "method": method})
	}
	next := map[string]bool{}
	for _, route := range *set.Routes {
		path := strings.TrimSuffix(route.Path, "/")
		if !slices.ContainsFunc(backend.Prefixes, func(p string) bool { return p == "/" || path == p || strings.HasPrefix(path, p+"/") }) {
			problem("path_not_opened", route.Path, "")
		}
		for _, method := range route.Methods {
			if len(backend.Methods) > 0 && !slices.Contains(backend.Methods, method) {
				problem("method_not_opened", route.Path, method)
			}
			if next[shape(method, route.Path)] {
				problem("duplicate_route", route.Path, method)
			}
			next[shape(method, route.Path)] = true
		}
	}
	if g.serving[key].Source == "HANDWRITTEN" {
		acknowledged := map[string]bool{}
		for _, item := range set.AcknowledgedClosures {
			method, path, _ := strings.Cut(item, " ")
			acknowledged[shape(method, path)] = true
		}
		for _, route := range backend.Handwritten {
			for _, method := range route.Methods {
				if s := shape(method, route.Path); !next[s] && !acknowledged[s] {
					problem("handwritten_route_would_close", route.Path, method)
				}
			}
		}
	}
	if len(problems) > 0 {
		refuse("", problems...)
		return
	}
	state, first := "ACTIVE", "DRAFT"
	if len(*set.Routes) == 0 {
		state, first = "REVOKED", "WITHDRAW_REQUESTED"
	}
	if left := g.outcome[key]; left != "" {
		state = left
		delete(g.outcome, key)
	}
	g.keys[envelope.IdempotencyKey] = taken{body: raw, backend: key, state: first}
	latest := &record{
		IdempotencyKey: envelope.IdempotencyKey, ReleaseRef: envelope.ReleaseRef, TargetID: envelope.TargetID, State: state,
		ReceivedAt: "2026-12-23T00:00:00Z", routes: *set.Routes,
	}
	g.latest[key] = latest
	g.Taken = append(g.Taken, envelope)
	if state == "ACTIVE" || state == "REVOKED" {
		g.takeEffect(key, latest)
	}
	accepted(first)
}
