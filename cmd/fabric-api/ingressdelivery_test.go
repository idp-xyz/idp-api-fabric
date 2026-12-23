package main

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/publication/adapters/gatewayclient/gatewaytest"
)

func (s *ingressFixture) activate(key string) answer {
	s.t.Helper()
	got := s.publishOn("publisher", "ACTIVATE", 0, s.release, "", key, closedByHand)
	s.require(got, http.StatusOK, "")
	return got
}

func conflict(reason string) gatewaytest.Answer {
	return gatewaytest.Answer{Status: http.StatusConflict, Body: map[string]any{"error": "conflict", "reason": reason}}
}

func unavailable() gatewaytest.Answer {
	return gatewaytest.Answer{Status: http.StatusServiceUnavailable, Body: map[string]any{"error": "unavailable"}}
}

func (s *ingressFixture) latest() map[string]any { return latestOf(s.read()) }

func (s *ingressFixture) pool() map[string]any {
	s.t.Helper()
	read := s.call(http.MethodGet, s.target, "publisher", "")
	s.require(read, http.StatusOK, "")
	return read.body
}

func allSame(bodies [][]byte) bool {
	for _, body := range bodies {
		if string(body) != string(bodies[0]) {
			return false
		}
	}
	return true
}

// What the gateway did not take is sent again, the same body under the same
// key, by a worker that was started anew as well: no answer, a lost answer, a
// pool that is busy, a gateway that is down.
func TestASetIsSentAgainUntilTheGatewayAnswers(t *testing.T) {
	for name, script := range map[string][]gatewaytest.Answer{
		"the connection is dropped":             {{Drop: true}},
		"the answer of a taken set is lost":     {{Take: true, Drop: true}},
		"a publication of the pool is underway": {conflict("publish_in_progress")},
		"the gateway is down, twice":            {unavailable(), unavailable()},
	} {
		t.Run(name, func(t *testing.T) {
			s := ingressFor(t)
			s.activate("first")
			s.gateway.Next(http.MethodPost, script...)
			s.step()
			if latest := s.latest(); latest["status"] != "PENDING" || latest["attempts"] != float64(1) || latest["last_error"] == nil {
				t.Fatalf("after the first attempt: %v", latest)
			}
			s.restart()
			s.deliver(8)
			s.summary("ALL_ACTIVE")
			if len(s.gateway.Taken) != 1 || len(s.gateway.Posts) < 2 || !allSame(s.gateway.Posts) {
				t.Fatalf("%d taken of %d posts", len(s.gateway.Taken), len(s.gateway.Posts))
			}
			if s.pool()["known_generation"] != float64(1) || s.pool()["paused"] != nil {
				t.Fatalf("the pool: %v", s.pool())
			}
		})
	}
}

func TestAGenerationConflictPausesTheTargetAndSaysWhatThePoolHolds(t *testing.T) {
	s := ingressFor(t)
	s.gateway.SetGeneration(5)
	s.activate("first")
	s.deliver(4)
	pool := s.pool()
	if pool["paused"] != "GENERATION_CONFLICT" || pool["reported_generation"] != float64(5) || pool["known_generation"] != float64(0) ||
		len(s.gateway.Posts) != 1 {
		t.Fatalf("the pool: %v, %d posts", pool, len(s.gateway.Posts))
	}
	s.summary("NEEDS_ATTENTION")
	s.require(s.publishOn("publisher", "REDELIVER", 1, "", "again", "paused"), http.StatusConflict, "GATEWAY_TARGET_PAUSED")
	s.require(s.publishOn("publisher", "WITHDRAW", 1, "", "again", "paused-withdraw"), http.StatusConflict, "GATEWAY_TARGET_PAUSED")

	resumed := s.call(http.MethodPost, s.target+"/resumption", "owner", `{"gateway_generation":5,"reason":"confirmed with the operator"}`)
	s.require(resumed, http.StatusOK, "")
	if resumed.body["reported_generation"] != nil || resumed.body["paused"] != nil {
		t.Fatalf("resumed: %v", resumed.body)
	}
	s.restart()
	s.deliver(4)
	s.summary("ALL_ACTIVE")
	// The body was made again at the generation confirmed.
	if allSame(s.gateway.Posts) || *s.gateway.Taken[0].RouteSet.ExpectedGeneration != 5 || s.pool()["known_generation"] != float64(6) {
		t.Fatalf("taken %+v", s.gateway.Taken)
	}
}

func TestWhatTheGatewayRefusesEndsTheSet(t *testing.T) {
	many := []map[string]string{}
	for range 100 {
		many = append(many, map[string]string{"reason": "path_not_opened", "path": "/api/" + strings.Repeat("x", 900), "method": "GET"})
	}
	for name, c := range map[string]struct {
		answer         gatewaytest.Answer
		status, reason string
		problems       int
		count          int
	}{
		"invalid, with a long list": {gatewaytest.Answer{Status: 422, Body: map[string]any{"error": "invalid", "reason": "path_not_opened",
			"problems": many, "problem_count": 250}}, "REJECTED", "path_not_opened", 100, 250},
		"a key used for another body": {conflict("idempotency_key_reused"), "STOPPED", "idempotency_key_reused", 0, 0},
		"a path the gateway has not":  {gatewaytest.Answer{Status: 404, Body: map[string]any{"error": "not_found"}}, "STOPPED", "HTTP 404", 0, 0},
	} {
		t.Run(name, func(t *testing.T) {
			s := ingressFor(t)
			s.activate("first")
			s.gateway.Next(http.MethodPost, c.answer)
			s.deliver(3)
			slot := s.summary("NEEDS_ATTENTION")
			latest := latestOf(slot)
			count, _ := latest["problem_count"].(float64)
			if latest["status"] != c.status || latest["last_error"] != c.reason || len(latest["problems"].([]any)) != c.problems ||
				int(count) != c.count || latest["concluded_at"] == nil || slot["in_effect_release_id"] != nil {
				t.Fatalf("latest %v %v %v", latest["status"], latest["last_error"], count)
			}
			if len(s.gateway.Posts) != 1 {
				t.Fatalf("%d posts", len(s.gateway.Posts))
			}
		})
	}
}

func TestAGatewayThatDoesNotKnowFabricPausesTheTarget(t *testing.T) {
	s := ingressFor(t)
	s.client = gatewaytest.Serve(t, "spiffe://idp.test/someone/else", map[string]http.Handler{"ingress-a": s.gateway})
	s.restart()
	s.activate("first")
	s.deliver(4)
	if s.pool()["paused"] != "IDENTITY_REJECTED" || len(s.gateway.Posts) != 0 || s.latest()["status"] != "PENDING" {
		t.Fatalf("the pool: %v, latest %v", s.pool(), s.latest())
	}
}

// A set the gateway leaves to its reconciliation pauses the target until it
// settles. A status that is not read, or not given, is read again. Each state
// is taken up by a worker that was started anew.
func TestASetIsFollowedUntilItSettles(t *testing.T) {
	s := ingressFor(t)
	s.activate("first")
	s.gateway.Leave("parcels", "UNKNOWN")
	s.step()
	if latest := s.latest(); latest["status"] != "SUBMITTED" || latest["gateway_state"] != "DRAFT" {
		t.Fatalf("taken: %v", latest)
	}
	// A read over a connection that drops is repeated once by the client
	// itself, so the drop is scripted twice.
	s.gateway.Next(http.MethodGet, unavailable(), gatewaytest.Answer{Drop: true}, gatewaytest.Answer{Drop: true},
		gatewaytest.Answer{Status: 200, Body: map[string]any{"backend_key": "parcels"}})
	for _, cause := range []string{"the status read answered HTTP 503", "the status was not read", "the status was not read"} {
		s.restart()
		s.clock.pass(31 * time.Second)
		s.step()
		if latest := s.latest(); latest["last_error"] != cause || latest["concluded_at"] != nil {
			t.Fatalf("after a read that failed, want %q: %v", cause, latest)
		}
	}
	s.restart()
	s.deliver(3)
	slot := s.summary("NEEDS_ATTENTION")
	if latestOf(slot)["gateway_state"] != "UNKNOWN" || s.pool()["paused"] != "GENERATION_UNCERTAIN" ||
		// The gateway may serve the set already: nobody can say what does.
		slot["serving"] != nil || slot["in_effect_operation_count"] != nil {
		t.Fatalf("uncertain: %v %v", slot, s.pool())
	}
	s.require(s.publishOn("publisher", "WITHDRAW", 1, "", "stop", "paused"), http.StatusConflict, "GATEWAY_TARGET_PAUSED")
	s.require(s.call(http.MethodDelete, s.target+"/backends/parcels/binding?expected_version=2", "owner", ""),
		http.StatusConflict, "INGRESS_BINDING_IN_USE")
	s.gateway.Settle("parcels", "ACTIVE")
	s.restart()
	s.deliver(3)
	s.summary("ALL_ACTIVE")
	if s.pool()["paused"] != nil || s.pool()["known_generation"] != float64(1) || len(s.gateway.Posts) != 1 {
		t.Fatalf("settled: %v, %d posts", s.pool(), len(s.gateway.Posts))
	}

	// A set that failed leaves what was in effect.
	s.require(s.publishOn("publisher", "REDELIVER", 1, "", "again", "redeliver"), http.StatusOK, "")
	s.gateway.Leave("parcels", "FAILED")
	s.deliver(3)
	slot = s.summary("NEEDS_ATTENTION")
	if latestOf(slot)["gateway_state"] != "FAILED" || slot["in_effect_release_id"] != s.release {
		t.Fatalf("a failed redelivery: %v", slot)
	}
}

// secondBackend binds another API of IDP to the backend billing and prepares
// its release, and returns its slot and release.
func (s *ingressFixture) secondBackend() (slot, release string) {
	s.t.Helper()
	asset, revisions := s.asset, s.revisions
	s.revisions = s.revisionAsset(s.product, s.workspace, "maintainer", "billing-api", "HTTP")
	s.asset = strings.TrimSuffix(s.revisions, "/revisions")
	_, _, release = s.released(parcelsSource, "", "1.0.0")
	s.require(s.bind("billing", "owner", 2, last(s.asset)), http.StatusOK, "")
	slot = s.target + "/assets/" + last(s.asset)
	s.asset, s.revisions = asset, revisions
	return slot, release
}

// egress answers as the egress gateway for one route that takes effect.
type egress struct {
	mu     sync.Mutex
	latest map[string]any
}

func (g *egress) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	if r.Method == http.MethodPost {
		var envelope struct {
			ReleaseRef string `json:"release_ref"`
		}
		_ = json.NewDecoder(r.Body).Decode(&envelope)
		g.latest = map[string]any{"release_ref": envelope.ReleaseRef, "state": "ACTIVE", "desired_digest": "sha256:e", "observed_digest": "sha256:e"}
		w.WriteHeader(http.StatusAccepted)
		_ = json.NewEncoder(w).Encode(map[string]any{"state": "DRAFT"})
		return
	}
	_ = json.NewEncoder(w).Encode(g.latest)
}

// The backends of one pool queued at once go one after the other, each at the
// generation the one before reached; an egress target is served beside them.
func TestTheBackendsOfOnePoolGoOneAfterTheOtherBesideAnEgressTarget(t *testing.T) {
	s := ingressFor(t)
	billing, billingRelease := s.secondBackend()

	// An egress target of the same product.
	registered := s.call(http.MethodPost, "/v1/products/"+s.product+"/assets", "maintainer",
		providerAssetRegistration(s.workspace, "wanb-express", "HTTP", "EXTERNAL_PROVIDER", "wanbexpress"))
	s.require(registered, http.StatusCreated, "")
	asset, revisions := s.asset, s.revisions
	s.asset = registered.header.Get("Location")
	s.revisions = s.asset + "/revisions"
	_, _, carried := s.released(wanbSource, "", "1.0.0")
	routes := s.call(http.MethodPost, "/v1/products/"+s.product+"/gateway-route-targets", "owner",
		gatewayRegistration(last(s.asset), "egress-a", "egress-test", "sandbox", "wanbexpress", wanbRoutes))
	s.require(routes, http.StatusCreated, "")
	egressSlot := routes.header.Get("Location") + "/assets/" + last(s.asset)
	s.asset, s.revisions = asset, revisions
	s.client = gatewaytest.Serve(t, gatewaytest.Identity, map[string]http.Handler{"ingress-a": s.gateway, "egress-a": &egress{}})
	s.restart()

	s.activate("first")
	s.require(s.change(billing, "publisher", "ACTIVATE", 0, billingRelease, "", "billing"), http.StatusOK, "")
	s.require(s.change(egressSlot, "publisher", "ACTIVATE", 0, carried, "", "egress"), http.StatusOK, "")
	for range 20 {
		s.step()
		s.clock.pass(2 * time.Second)
	}
	s.summary("ALL_ACTIVE")
	other := s.call(http.MethodGet, billing, "author", "")
	beside := s.call(http.MethodGet, egressSlot, "author", "")
	if other.body["route_summary"] != "ALL_ACTIVE" || beside.body["route_summary"] != "ALL_ACTIVE" {
		t.Fatalf("billing %v, egress %v", other.body, beside.body)
	}
	var keys []string
	var generations []int64
	for _, taken := range s.gateway.Taken {
		keys, generations = append(keys, taken.RouteSet.BackendServiceRef), append(generations, *taken.RouteSet.ExpectedGeneration)
	}
	if !slices.Equal(keys, []string{"service:parcels/api", "service:billing/api"}) || !slices.Equal(generations, []int64{0, 1}) ||
		len(s.gateway.Posts) != 2 {
		t.Fatalf("taken %v at %v in %d posts", keys, generations, len(s.gateway.Posts))
	}
}

// Of two publications of one slot at once one is committed; the other names a
// generation the slot has left.
func TestTwoPublicationsOfOneSlotAtOnceQueueOneSet(t *testing.T) {
	s := ingressFor(t)
	answers := make([]answer, 2)
	var wait sync.WaitGroup
	for i, key := range []string{"one", "two"} {
		wait.Add(1)
		go func() {
			defer wait.Done()
			answers[i] = s.publishOn("publisher", "ACTIVATE", 0, s.release, "", key, closedByHand)
		}()
	}
	wait.Wait()
	statuses := []int{answers[0].status, answers[1].status}
	slices.Sort(statuses)
	if !slices.Equal(statuses, []int{http.StatusOK, http.StatusPreconditionFailed}) || s.count("publication.gateway_submission") != 1 {
		t.Fatalf("answers %v %v, %d submissions", answers[0].body, answers[1].body, s.count("publication.gateway_submission"))
	}
}

// Two assets bound to one backend at once: one binding holds.
func TestTwoBindingsOfOneBackendAtOnceLeaveOne(t *testing.T) {
	s := boundIngress(t)
	assets := []string{}
	for _, key := range []string{"billing-api", "stock-api"} {
		assets = append(assets, last(strings.TrimSuffix(s.revisionAsset(s.product, s.workspace, "maintainer", key, "HTTP"), "/revisions")))
	}
	answers := make([]answer, 2)
	var wait sync.WaitGroup
	for i := range assets {
		wait.Add(1)
		go func() {
			defer wait.Done()
			answers[i] = s.bind("billing", "owner", 2, assets[i])
		}()
	}
	wait.Wait()
	statuses := []int{answers[0].status, answers[1].status}
	slices.Sort(statuses)
	if !slices.Equal(statuses, []int{http.StatusOK, http.StatusPreconditionFailed}) {
		t.Fatalf("answers %v %v", answers[0].body, answers[1].body)
	}
}
