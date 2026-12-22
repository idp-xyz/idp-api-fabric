package domain

import (
	"errors"
	"testing"
	"time"
)

func wanbTarget() GatewayTarget {
	return GatewayTarget{
		Target:     Target{ID: "6f1c5b8e-1d7a-4f3e-9c2b-0a1b2c3d4e5f", Kind: KindGatewayRoute, Environment: "sandbox"},
		GatewayKey: "wanb-test", Pool: "egress-test", GatewayEnvironment: "TEST", ProviderID: "wanbexpress",
		Configuration: GatewayConfiguration{
			Version: 1, CredentialBindingRef: "gatekeeper:wanbexpress-test", UpstreamHostname: "api-sbx.wanbexpress.com",
			UpstreamPort: 80, UpstreamTLS: UpstreamPlainSandbox,
			Routes: []GatewayRoute{
				{1, "whoami.get", "GET", "gwi-wanbexpress-whoami-get", "/providers/wanbexpress/v1/whoami", "provider-account-allowlist-v1", "policy:wanbexpress-sandbox-v1"},
				{2, "parcels.get", "GET", "gwi-wanbexpress-parcels-get", "/providers/wanbexpress/v1/parcels", "provider-account-allowlist-v1", "policy:wanbexpress-sandbox-v1"},
			},
		},
	}
}

func TestAGatewayRouteTargetHoldsToTheFormsOfTheGateway(t *testing.T) {
	if err := ValidateGatewayTarget(wanbTarget()); err != nil {
		t.Fatalf("the WanB target of the gateway's own catalog: %v", err)
	}
	for name, change := range map[string]func(*GatewayTarget){
		"a pool of another environment": func(t *GatewayTarget) { t.Pool = "egress-dev" },
		"an ingress pool":               func(t *GatewayTarget) { t.Pool = "ingress-test" },
		"a PROD pool for the sandbox":   func(t *GatewayTarget) { t.Pool, t.GatewayEnvironment = "egress-prod", "PROD" },
		"a TEST pool for production":    func(t *GatewayTarget) { t.Environment = "production" },
		"plain HTTP on PROD": func(t *GatewayTarget) {
			t.Pool, t.GatewayEnvironment, t.Environment = "egress-prod", "PROD", "production"
		},
		"a credential outside Gatekeeper":     func(t *GatewayTarget) { t.Configuration.CredentialBindingRef = "vault:wanb" },
		"an upstream that is no host":         func(t *GatewayTarget) { t.Configuration.UpstreamHostname = "http://api" },
		"a route of another provider":         func(t *GatewayTarget) { t.Configuration.Routes[1].LogicalPath = "/providers/sfintl/v1/parcels" },
		"two routes of one operation":         func(t *GatewayTarget) { t.Configuration.Routes[1].OperationID = "whoami.get" },
		"two routes of one intent":            func(t *GatewayTarget) { t.Configuration.Routes[1].IntentID = "gwi-wanbexpress-whoami-get" },
		"an intent the gateway would refuse":  func(t *GatewayTarget) { t.Configuration.Routes[0].IntentID = "wanb-whoami" },
		"a method the gateway does not route": func(t *GatewayTarget) { t.Configuration.Routes[0].Method = "TRACE" },
		"no route":                            func(t *GatewayTarget) { t.Configuration.Routes = nil },
	} {
		target := wanbTarget()
		target.Configuration.Routes = append([]GatewayRoute(nil), target.Configuration.Routes...)
		change(&target)
		if err := ValidateGatewayTarget(target); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestAReconfigurationKeepsEveryRouteOnItsLine(t *testing.T) {
	target := wanbTarget()
	next := target.Configuration
	next.UpstreamTLS = UpstreamTLSVerified
	next.Routes = []GatewayRoute{
		{0, "parcels.create", "POST", "gwi-wanbexpress-parcels-create", "/providers/wanbexpress/v1/parcels", "provider-account-allowlist-v1", "policy:wanbexpress-sandbox-v1"},
		{0, "parcels.get", "GET", "gwi-wanbexpress-parcels-get", "/providers/wanbexpress/v1/parcels", "provider-account-allowlist-v2", "policy:wanbexpress-sandbox-v1"},
		{0, "whoami.get", "GET", "gwi-wanbexpress-whoami-get", "/providers/wanbexpress/v1/whoami", "provider-account-allowlist-v1", "policy:wanbexpress-sandbox-v1"},
	}
	configured, err := target.Reconfigure(next, 1)
	if err != nil {
		t.Fatal(err)
	}
	lines := map[string]int{}
	for _, route := range configured.Routes {
		lines[route.IntentID] = route.Line
	}
	if configured.Version != 2 || lines["gwi-wanbexpress-whoami-get"] != 1 || lines["gwi-wanbexpress-parcels-get"] != 2 ||
		lines["gwi-wanbexpress-parcels-create"] != 3 {
		t.Fatalf("configured %+v", configured)
	}
	if _, err := target.Reconfigure(next, 2); !errors.Is(err, ErrConfiguration) {
		t.Errorf("a stale version: %v", err)
	}
	if _, err := target.Reconfigure(GatewayConfiguration{
		CredentialBindingRef: next.CredentialBindingRef, UpstreamHostname: next.UpstreamHostname,
		UpstreamPort: next.UpstreamPort, UpstreamTLS: next.UpstreamTLS, Routes: next.Routes[:2],
	}, 1); !errors.Is(err, ErrRouteRemoval) {
		t.Errorf("a route left the table: %v", err)
	}
	moved := append([]GatewayRoute(nil), next.Routes...)
	moved[2].OperationID = "whoami.read"
	if _, err := target.Reconfigure(GatewayConfiguration{
		CredentialBindingRef: next.CredentialBindingRef, UpstreamHostname: next.UpstreamHostname,
		UpstreamPort: next.UpstreamPort, UpstreamTLS: next.UpstreamTLS, Routes: moved,
	}, 1); !errors.Is(err, ErrInvalid) {
		t.Errorf("an intent moved to another operation: %v", err)
	}
}

func TestEveryRouteIsAnOperationOfTheRelease(t *testing.T) {
	routes := wanbTarget().Configuration
	served := []ServedOperation{
		{"whoami.get", "GET", "/providers/wanbexpress/v1/whoami"},
		{"parcels.get", "GET", "/providers/wanbexpress/v1/parcels/{parcel_id}"},
		{"parcels.list", "GET", "/providers/wanbexpress/v1/parcels"},
	}
	if err := routes.CheckRoutes(served); err != nil {
		t.Fatalf("a path under the logical path of the route: %v", err)
	}
	for name, release := range map[string][]ServedOperation{
		"an operation missing":      served[:1],
		"another method":            {served[0], {"parcels.get", "POST", "/providers/wanbexpress/v1/parcels/{parcel_id}"}},
		"a path beside the route's": {served[0], {"parcels.get", "GET", "/providers/wanbexpress/v1/parcelsx"}},
		"a path above the route's":  {served[0], {"parcels.get", "GET", "/providers/wanbexpress/v1"}},
	} {
		if err := routes.CheckRoutes(release); !errors.Is(err, ErrRouteNotInRelease) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestAResubmissionKeepsThePointerAndRecordsItsRelease(t *testing.T) {
	at := time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC)
	slot := Slot{ID: "s", ActiveReleaseID: "r1", Generation: 3}
	change := Change{Action: Resubmit, ExpectedGeneration: 3, Reason: "the gateway catalog was corrected", IdempotencyKey: "again"}
	if err := change.Validate(); err != nil {
		t.Fatal(err)
	}
	op, err := slot.Operation(change, "op", Principal{"i", "p"}, at)
	if err != nil || op.ReleaseID != "r1" || op.PreviousReleaseID != "r1" || op.Generation != 4 {
		t.Fatalf("resubmission %+v, %v", op, err)
	}
	if !op.Matches(change, Principal{"i", "p"}) {
		t.Error("a retry of the resubmission is another request")
	}
	if _, err := (Slot{ID: "s", Generation: 2}).Operation(Change{Action: Resubmit, ExpectedGeneration: 2, Reason: "x", IdempotencyKey: "k"}, "op", Principal{}, at); !errors.Is(err, ErrNoActiveRelease) {
		t.Errorf("a resubmission of nothing: %v", err)
	}
	for _, invalid := range []Change{
		{Action: Resubmit, Reason: "x", ReleaseID: "r2", IdempotencyKey: "k"},
		{Action: Resubmit, IdempotencyKey: "k"},
	} {
		if err := invalid.Validate(); !errors.Is(err, ErrInvalid) {
			t.Errorf("%+v: %v", invalid, err)
		}
	}
	if key := SubmissionKey("4a6bfe1e-3f4d-4c43-9a43-0d8e3f6f1a01", 3); key != "fabric-op:4a6bfe1e-3f4d-4c43-9a43-0d8e3f6f1a01:3" {
		t.Errorf("key %q", key)
	}
}

func TestARedeliveryKeepsThePointerAndRecordsItsRelease(t *testing.T) {
	at := time.Date(2026, 12, 22, 8, 0, 0, 0, time.UTC)
	slot := Slot{ID: "s", ActiveReleaseID: "r1", Generation: 3}
	change := Change{Action: Redeliver, ExpectedGeneration: 3, Reason: "the gateway was configured anew", IdempotencyKey: "anew"}
	if err := change.Validate(); err != nil {
		t.Fatal(err)
	}
	op, err := slot.Operation(change, "op", Principal{"i", "p"}, at)
	if err != nil || op.Action != Redeliver || op.ReleaseID != "r1" || op.PreviousReleaseID != "r1" || op.Generation != 4 {
		t.Fatalf("redelivery %+v, %v", op, err)
	}
	if !op.Matches(change, Principal{"i", "p"}) {
		t.Error("a retry of the redelivery is another request")
	}
	resubmission := change
	resubmission.Action = Resubmit
	if op.Matches(resubmission, Principal{"i", "p"}) {
		t.Error("a resubmission under the key of a redelivery is the same request")
	}
	if _, err := (Slot{ID: "s", Generation: 2}).Operation(Change{Action: Redeliver, ExpectedGeneration: 2, Reason: "x", IdempotencyKey: "k"}, "op", Principal{}, at); !errors.Is(err, ErrNoActiveRelease) {
		t.Errorf("a redelivery of nothing: %v", err)
	}
	for _, invalid := range []Change{
		{Action: Redeliver, Reason: "x", ReleaseID: "r1", IdempotencyKey: "k"},
		{Action: Redeliver, IdempotencyKey: "k"},
	} {
		if err := invalid.Validate(); !errors.Is(err, ErrInvalid) {
			t.Errorf("%+v: %v", invalid, err)
		}
	}
}

func TestARouteIsInEffectByItsLatestSubmission(t *testing.T) {
	read := func(change func(*Submission)) *Submission {
		s := &Submission{ReleaseID: "r2", Status: SubmissionSubmitted, GatewayState: "ACTIVE", DesiredDigest: "d", ObservedDigest: "d"}
		change(s)
		return s
	}
	if !read(func(*Submission) {}).InEffect("r2") {
		t.Error("a route read ACTIVE with what was written is not in effect")
	}
	for name, latest := range map[string]*Submission{
		"never submitted": nil,
		"another release": read(func(s *Submission) { s.ReleaseID = "r1" }),
		"not handed over": read(func(s *Submission) {
			s.Status, s.GatewayState, s.DesiredDigest, s.ObservedDigest = SubmissionPending, "", "", ""
		}),
		"refused": read(func(s *Submission) {
			s.Status, s.GatewayState, s.DesiredDigest, s.ObservedDigest = SubmissionRejected, "", "", ""
		}),
		"given up":        read(func(s *Submission) { s.GatewayState = "FAILED" }),
		"digests differ":  read(func(s *Submission) { s.ObservedDigest = "e" }),
		"no digests":      read(func(s *Submission) { s.DesiredDigest, s.ObservedDigest = "", "" }),
		"no observed one": read(func(s *Submission) { s.ObservedDigest = "" }),
	} {
		if latest.InEffect("r2") {
			t.Errorf("%s: in effect", name)
		}
	}
}

func TestTheRoutesOfASlotAreSummedUpInFabricsWords(t *testing.T) {
	slot := Slot{ID: "s", ActiveReleaseID: "r2", Generation: 2}
	route := func(line int, latest *Submission, inEffect string) RouteView {
		return RouteView{Route: GatewayRoute{Line: line}, Latest: latest, ActiveReleaseID: inEffect}
	}
	active := &Submission{ReleaseID: "r2", Status: SubmissionSubmitted, GatewayState: "ACTIVE", DesiredDigest: "d", ObservedDigest: "d"}
	for name, c := range map[string]struct {
		slot   Slot
		paused PauseReason
		routes []RouteView
		want   RouteSummary
	}{
		"nothing on the slot":                {Slot{ID: "s", Generation: 1}, "", nil, RoutesNotPublished},
		"every route read ACTIVE":            {slot, "", []RouteView{route(1, active, "r2"), route(2, active, "r2")}, RoutesAllActive},
		"a route still queued":               {slot, "", []RouteView{route(1, active, "r2"), route(2, &Submission{ReleaseID: "r2", Status: SubmissionPending}, "r1")}, RoutesInProgress},
		"a route the gateway is publishing":  {slot, "", []RouteView{route(1, &Submission{ReleaseID: "r2", Status: SubmissionSubmitted, GatewayState: "APPLYING"}, "r1")}, RoutesInProgress},
		"ACTIVE with digests that differ":    {slot, "", []RouteView{route(1, &Submission{ReleaseID: "r2", Status: SubmissionSubmitted, GatewayState: "ACTIVE", DesiredDigest: "a", ObservedDigest: "b"}, "r2")}, RoutesNeedAttention},
		"a route the gateway refused":        {slot, "", []RouteView{route(1, active, "r2"), route(2, &Submission{ReleaseID: "r2", Status: SubmissionRejected}, "r1")}, RoutesNeedAttention},
		"a route left to reconciliation":     {slot, "", []RouteView{route(1, &Submission{ReleaseID: "r2", Status: SubmissionSubmitted, GatewayState: "UNKNOWN"}, "r1")}, RoutesNeedAttention},
		"a paused target":                    {slot, PauseGenerationConflict, []RouteView{route(1, active, "r2")}, RoutesNeedAttention},
		"a line added after the activation":  {slot, "", []RouteView{route(1, active, "r2"), route(2, nil, "")}, RoutesNeedAttention},
		"cancelled unsent, old release runs": {slot, "", []RouteView{route(1, &Submission{ReleaseID: "r2", Status: SubmissionUnsentSuperseded}, "r1")}, RoutesNeedAttention},
		"skipped, in effect already":         {slot, "", []RouteView{route(1, &Submission{ReleaseID: "r3", Status: SubmissionUnsentSuperseded}, "r2")}, RoutesAllActive},
	} {
		if got := Summarize(c.slot, c.paused, c.routes); got != c.want {
			t.Errorf("%s: %s, want %s", name, got, c.want)
		}
	}
}
