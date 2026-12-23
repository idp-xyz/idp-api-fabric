package domain_test

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
)

const assetID = "5a0d8c1e-0000-4000-8000-000000000001"

func ingressTarget() domain.IngressTarget {
	t := domain.IngressTarget{
		Target:     domain.Target{ID: "5a0d8c1e-0000-4000-8000-000000000002", Kind: domain.KindGatewayIngress, Environment: "sandbox"},
		GatewayKey: "ingress-a", Pool: "ingress-test", GatewayEnvironment: "TEST", ConfigurationVersion: 1,
		Backends: []domain.IngressBackend{{
			Key: "parcels", PublicHostname: "api.idp.test", ServiceRef: "service:parcels/api",
			PathPrefixes: []string{"/api"}, Methods: []string{"GET", "POST"},
			Handwritten: []domain.IngressRoute{{Path: "/api/parcels/{id}", Methods: []string{"GET", "DELETE"}}},
		}},
	}
	return t
}

func TestAnIngressTargetIsOfThePoolOfItsEnvironment(t *testing.T) {
	if err := domain.ValidateIngressTarget(ingressTarget()); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*domain.IngressTarget){
		"an egress pool":                 func(t *domain.IngressTarget) { t.Pool = "egress-test" },
		"a pool of another environment":  func(t *domain.IngressTarget) { t.Pool = "ingress-dev" },
		"PROD in a sandbox":              func(t *domain.IngressTarget) { t.Pool, t.GatewayEnvironment = "ingress-prod", "PROD" },
		"TEST in production":             func(t *domain.IngressTarget) { t.Environment = "production" },
		"a public address over HTTP":     func(t *domain.IngressTarget) { t.PublicBaseURL = "http://api.idp.test" },
		"no backend":                     func(t *domain.IngressTarget) { t.Backends = nil },
		"one backend twice":              func(t *domain.IngressTarget) { t.Backends = append(t.Backends, t.Backends[0]) },
		"a hostname that is an address":  func(t *domain.IngressTarget) { t.Backends[0].PublicHostname = "10.0.0.1" },
		"no prefix":                      func(t *domain.IngressTarget) { t.Backends[0].PathPrefixes = nil },
		"a prefix with a template":       func(t *domain.IngressTarget) { t.Backends[0].PathPrefixes = []string{"/api/{id}"} },
		"a method the gateway has none":  func(t *domain.IngressTarget) { t.Backends[0].Methods = []string{"TRACE"} },
		"a hand route without a method":  func(t *domain.IngressTarget) { t.Backends[0].Handwritten[0].Methods = nil },
		"a reference that is no service": func(t *domain.IngressTarget) { t.Backends[0].ServiceRef = "parcels" },
	} {
		target := ingressTarget()
		change(&target)
		if err := domain.ValidateIngressTarget(target); err == nil {
			t.Errorf("%s was taken", name)
		}
	}
}

func TestAnExcerptReplacesAllButTheBindingsAndWhatWasRead(t *testing.T) {
	bound, err := ingressTarget().Bind("parcels", assetID, 1)
	if err != nil || bound.ConfigurationVersion != 2 {
		t.Fatalf("bind: %v %+v", err, bound)
	}
	bound.Backends[0].Serving = &domain.IngressServing{Source: domain.ServingFabric, RouteCount: 1}
	if backend, ok := bound.BoundTo(assetID); !ok || backend.Key != "parcels" {
		t.Fatal("not bound")
	}
	if _, ok := ingressTarget().BoundTo(""); ok {
		t.Fatal("nothing is bound to no asset")
	}
	next := ingressTarget()
	next.Backends[0].PathPrefixes = []string{"/"}
	replaced, err := bound.Reconfigure(next, 2)
	if err != nil || replaced.ConfigurationVersion != 3 || replaced.Backends[0].AssetID != assetID || replaced.Backends[0].Serving == nil {
		t.Fatalf("reconfigured: %v %+v", err, replaced)
	}
	other := ingressTarget()
	other.Backends[0].Key = "billing"
	if _, err := bound.Reconfigure(other, 2); !errors.Is(err, domain.ErrBackendBound) {
		t.Fatalf("a bound backend left: %v", err)
	}
	if _, err := bound.Reconfigure(next, 1); !errors.Is(err, domain.ErrConfiguration) {
		t.Fatalf("an old version: %v", err)
	}
	other = ingressTarget()
	other.Pool = "ingress-test-b"
	if _, err := bound.Reconfigure(other, 2); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("another pool: %v", err)
	}
	if _, err := bound.Bind("billing", assetID, 2); !errors.Is(err, domain.ErrBackendNotFound) {
		t.Fatalf("no such backend: %v", err)
	}
}

func TestTheSetOfAContractAndWhatABackendTakesOfIt(t *testing.T) {
	contract := domain.Contract{Operations: []domain.PreviewRoute{
		{Method: "POST", Path: "/api/parcels"}, {Method: "GET", Path: "/api/parcels/{parcel_id}"},
		{Method: "GET", Path: "/api/parcels"}, {Method: "PUT", Path: "/apix"},
	}}
	routes := contract.Routes()
	want := []domain.IngressRoute{
		{Path: "/api/parcels", Methods: []string{"GET", "POST"}},
		{Path: "/api/parcels/{parcel_id}", Methods: []string{"GET"}},
		{Path: "/apix", Methods: []string{"PUT"}},
	}
	if !reflect.DeepEqual(routes, want) {
		t.Fatalf("routes %+v", routes)
	}
	backend := ingressTarget().Backends[0]
	if got := backend.OutOfScope(routes); !reflect.DeepEqual(got, []domain.RouteProblem{
		{Reason: domain.ReasonPathNotOpened, Path: "/apix"}, {Reason: domain.ReasonMethodNotOpened, Path: "/apix", Method: "PUT"},
	}) {
		t.Fatalf("out of scope %+v", got)
	}
	// Paths are one by their shape: the name of a template is nothing.
	closed := backend.Closures(routes)
	if len(closed) != 1 || closed[0].Method != "DELETE" || closed[0].Path != "/api/parcels/{id}" {
		t.Fatalf("closures %+v", closed)
	}
	if left := domain.Unacknowledged(closed, []string{"DELETE /api/parcels/{parcelNumber}", "GET /nothing"}); len(left) != 0 {
		t.Fatalf("left %+v", left)
	}
	if left := domain.Unacknowledged(closed, []string{"GET /api/parcels/{id}"}); len(left) != 1 {
		t.Fatalf("left %+v", left)
	}
	opened, shut, kept := domain.Differences(contract.Operations, backend.Handwritten, nil)
	if len(opened) != 3 || len(shut) != 1 || shut[0].Method != "DELETE" || kept != 1 {
		t.Fatalf("opened %+v, closed %+v, kept %d", opened, shut, kept)
	}
}

func TestTheEnvelopeOfASetIsTheGatewaysAndAWithdrawalIsTheEmptyOne(t *testing.T) {
	target := ingressTarget()
	release, check := "5a0d8c1e-0000-4000-8000-000000000003", "5a0d8c1e-0000-4000-8000-000000000004"
	submission := domain.Submission{BackendKey: "parcels", ReleaseID: release, CheckRunID: check, IdempotencyKey: "fabric-op:x:1", Withdrawal: true}
	body, err := domain.RouteSetEnvelope(target, target.Backends[0], assetID, submission, 7)
	if err != nil {
		t.Fatal(err)
	}
	var sent map[string]any
	if err := json.Unmarshal(body, &sent); err != nil {
		t.Fatal(err)
	}
	set := sent["route_set"].(map[string]any)
	routes, listed := set["routes"].([]any)
	_, acknowledged := set["acknowledged_closures"]
	if !listed || len(routes) != 0 || acknowledged || set["expected_generation"] != float64(7) ||
		set["approval_ref"] != "fabric-release:"+release+"/check-run:"+check || sent["release_ref"] != "fabric-release:"+release {
		t.Fatalf("sent %s", body)
	}
	for name, change := range map[string]func(*domain.Submission){
		"an empty set that is no withdrawal": func(s *domain.Submission) { s.Withdrawal = false },
		"a withdrawal with a route": func(s *domain.Submission) {
			s.Routes = []domain.IngressRoute{{Path: "/api", Methods: []string{"GET"}}}
		},
		"another backend": func(s *domain.Submission) { s.BackendKey = "billing" },
	} {
		changed := submission
		change(&changed)
		if _, err := domain.RouteSetEnvelope(target, target.Backends[0], assetID, changed, 7); err == nil {
			t.Errorf("%s was enveloped", name)
		}
	}
	if domain.ReleaseOfRef("fabric-release:"+release) != release || domain.ReleaseOfRef("release:"+release) != "" ||
		domain.ReleaseOfRef("fabric-release:latest") != "" {
		t.Fatal("the release of a reference")
	}
}

func TestASlotOfAnIngressIsSummedUp(t *testing.T) {
	const release = "release"
	slot := domain.Slot{ActiveReleaseID: release}
	active := domain.Submission{ReleaseID: release, Status: domain.SubmissionSubmitted, GatewayState: "ACTIVE",
		DesiredDigest: "sha256:a", ObservedDigest: "sha256:a"}
	with := func(change func(*domain.Submission)) *domain.Submission {
		s := active
		change(&s)
		return &s
	}
	revoked := with(func(s *domain.Submission) { s.Withdrawal, s.GatewayState = true, "REVOKED" })
	for name, c := range map[string]struct {
		slot     domain.Slot
		paused   domain.PauseReason
		latest   *domain.Submission
		inEffect string
		want     domain.RouteSummary
	}{
		"never published": {want: domain.RoutesNotPublished},
		"revoked":         {latest: revoked, want: domain.RoutesNotPublished},
		"queued": {slot: slot, latest: with(func(s *domain.Submission) { s.Status, s.GatewayState = domain.SubmissionPending, "" }),
			want: domain.RoutesInProgress},
		"in effect":  {slot: slot, latest: &active, inEffect: release, want: domain.RoutesAllActive},
		"paused":     {slot: slot, paused: domain.PauseGenerationConflict, latest: &active, want: domain.RoutesNeedAttention},
		"refused":    {slot: slot, latest: with(func(s *domain.Submission) { s.Status = domain.SubmissionRejected }), want: domain.RoutesNeedAttention},
		"failed":     {slot: slot, latest: with(func(s *domain.Submission) { s.GatewayState = "FAILED" }), want: domain.RoutesNeedAttention},
		"unfinished": {slot: slot, latest: with(func(s *domain.Submission) { s.GatewayState = "DRAFT" }), want: domain.RoutesInProgress},
		"withdrawing": {latest: with(func(s *domain.Submission) { s.Withdrawal, s.GatewayState = true, "WITHDRAW_REQUESTED" }),
			want: domain.RoutesInProgress},
		"superseded unsent, the release in effect": {slot: slot, inEffect: release, want: domain.RoutesAllActive,
			latest: with(func(s *domain.Submission) { s.Status = domain.SubmissionUnsentSuperseded })},
		"superseded unsent, another in effect": {slot: slot, inEffect: "other", want: domain.RoutesNeedAttention,
			latest: with(func(s *domain.Submission) { s.Status = domain.SubmissionUnsentSuperseded })},
	} {
		if got := domain.SummarizeIngress(c.slot, c.paused, c.latest, c.inEffect); got != c.want {
			t.Errorf("%s: %s, want %s", name, got, c.want)
		}
	}
	if domain.Exposed(nil) || domain.Exposed(revoked) || !domain.Exposed(&active) {
		t.Fatal("what is exposed")
	}
}

// Before the gateway was read the routes written by hand serve, or nothing;
// once a set of Fabric took effect only the gateway's word says what does.
func TestWhatABackendServesAsFarAsFabricKnows(t *testing.T) {
	backend := ingressTarget().Backends[0]
	inEffect := &domain.Submission{ReleaseID: "release", Routes: []domain.IngressRoute{{Path: "/api/a", Methods: []string{"GET", "POST", "PUT"}}}}
	read := func(source, release string) *domain.IngressServing {
		return &domain.IngressServing{Source: source, ReleaseID: release, RouteCount: 9, ReadAt: time.Unix(1, 0)}
	}
	two, three, none := 2, 3, 0
	bare := backend
	bare.Handwritten = nil
	for name, c := range map[string]struct {
		backend   domain.IngressBackend
		serving   *domain.IngressServing
		took      bool
		undecided bool
		inEffect  *domain.Submission
		source    string
		routes    int
		byHand    bool
		count     *int
	}{
		"never read":                    {backend: backend, source: domain.ServingHandwritten, routes: 1, byHand: true, count: &two},
		"never read, nothing by hand":   {backend: bare, source: domain.ServingNone, byHand: true, count: &none},
		"read by hand":                  {backend: backend, serving: read(domain.ServingHandwritten, ""), source: domain.ServingHandwritten, routes: 9, byHand: true, count: &two},
		"a set in effect":               {backend: backend, serving: read(domain.ServingFabric, "release"), took: true, inEffect: inEffect, source: domain.ServingFabric, routes: 9, count: &three},
		"the set of another slot":       {backend: backend, serving: read(domain.ServingFabric, "other"), took: true, inEffect: inEffect, source: domain.ServingFabric, routes: 9},
		"a set this slot has no record": {backend: backend, serving: read(domain.ServingFabric, "release"), took: true, source: domain.ServingFabric, routes: 9},
		"withdrawn":                     {backend: backend, serving: read(domain.ServingNone, ""), took: true, source: domain.ServingNone, routes: 9, count: &none},
		"took effect, not read since":   {backend: backend, took: true, inEffect: inEffect, count: &three},
		"took effect, nothing known":    {backend: backend, took: true},
		"the first set undecided":       {backend: backend, undecided: true, byHand: true},
		"a later set undecided":         {backend: backend, serving: read(domain.ServingFabric, "release"), took: true, undecided: true, inEffect: inEffect},
	} {
		c.backend.Serving, c.backend.TookEffect, c.backend.Uncertain = c.serving, c.took, c.undecided
		served := c.backend.Served()
		source, routes := "", 0
		if served != nil {
			source, routes = served.Source, served.RouteCount
		}
		if source != c.source || routes != c.routes || c.backend.ByHand() != c.byHand {
			t.Errorf("%s: %+v, by hand %v", name, served, c.backend.ByHand())
		}
		if got := c.backend.InEffectOperations(c.inEffect); !reflect.DeepEqual(got, c.count) {
			t.Errorf("%s: %v operations", name, got)
		}
	}
}
