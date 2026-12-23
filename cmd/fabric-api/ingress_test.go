package main

import (
	"log/slog"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/platform/db"
	"go.idp.xyz/idp-api-fabric/internal/platform/ids"
	governancedb "go.idp.xyz/idp-api-fabric/internal/productgovernance/adapters/postgres"
	"go.idp.xyz/idp-api-fabric/internal/publication/adapters/gatewayclient"
	"go.idp.xyz/idp-api-fabric/internal/publication/adapters/gatewayclient/gatewaytest"
	publicationdb "go.idp.xyz/idp-api-fabric/internal/publication/adapters/postgres"
	publication "go.idp.xyz/idp-api-fabric/internal/publication/application"
)

// The API of an application of IDP behind the ingress, and what the gateway's
// excerpt says of the pool. Every name is made up.
const parcelsSource = `openapi: 3.1.2
info: {title: Parcels, version: v1}
security: [{token: []}]
paths:
  /api/parcels:
    get:
      operationId: parcels.list
      summary: List parcels
      responses:
        '200': {description: OK}
    post:
      operationId: parcels.create
      responses:
        '201': {description: Created}
  /api/parcels/{parcel_id}:
    parameters:
      - {name: parcel_id, in: path, required: true, schema: {type: string}}
    get:
      operationId: parcels.get
      responses:
        '200': {description: OK}
components:
  securitySchemes:
    token: {type: http, scheme: bearer}
`

func parcelsBackends() map[string]gatewaytest.Backend {
	return map[string]gatewaytest.Backend{
		"parcels": {
			Hostname: "api.idp.test", ServiceRef: "service:parcels/api", Prefixes: []string{"/api"},
			Handwritten: []gatewaytest.Route{
				{Path: "/api/parcels", Methods: []string{"GET"}},
				{Path: "/api/labels/{label}", Methods: []string{"DELETE"}},
			},
		},
		"billing": {
			Hostname: "api.idp.test", ServiceRef: "service:billing/api", Prefixes: []string{"/api/parcels"},
			Methods: []string{"GET", "POST"},
		},
	}
}

func excerpt(backends map[string]gatewaytest.Backend, keys ...string) map[string]any {
	listed := []map[string]any{}
	for _, key := range keys {
		b := backends[key]
		handwritten := []gatewaytest.Route{}
		listed = append(listed, map[string]any{
			"backend_key": key, "public_hostname": b.Hostname, "backend_service_ref": b.ServiceRef,
			"path_prefixes": b.Prefixes, "methods": append([]string{}, b.Methods...),
			"handwritten_routes": append(handwritten, b.Handwritten...),
		})
	}
	return map[string]any{
		"format": "idp-ingress-target/v1", "gateway_pool": "ingress-test", "gateway_environment": "TEST", "backends": listed,
	}
}

func ingressRegistration(key string, generation int, description map[string]any) string {
	return jsonBody(map[string]any{
		"gateway_key": key, "environment": "sandbox", "known_generation": generation, "description": description,
		"public_base_url": "https://api.idp.test",
	})
}

const closedByHand = "DELETE /api/labels/{label}"

// steps is a clock the worker is stepped through time by.
type steps struct {
	mu sync.Mutex
	at time.Time
}

func (c *steps) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.at
}

func (c *steps) pass(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.at = c.at.Add(d)
}

// ingressFixture is a publication fixture whose asset is an API of IDP,
// released from parcelsSource and bound to the backend of an ingress target,
// with the worker and the gateway beside it.
type ingressFixture struct {
	*releaseFixture
	gateway                   *gatewaytest.Ingress
	client                    *gatewayclient.Client
	clock                     *steps
	worker                    *publication.GatewayDelivery
	targets, target, slot     string
	revision, release, checks string
}

// worked starts the worker anew, as a restart of its process does.
func (s *ingressFixture) restart() {
	s.t.Helper()
	database, err := db.Open(s.t.Context(), s.database.Application)
	if err != nil {
		s.t.Fatal(err)
	}
	s.t.Cleanup(database.Close)
	s.worker, err = publication.NewGatewayDelivery(publication.GatewayDeliveryDependencies{
		Transactions: governancedb.NewTransactions(database.WithinTransaction), Queue: publicationdb.NewGatewayStore(database.Framework),
		Client: s.client, Clock: s.clock, IDs: ids.UUIDs{}, Log: slog.New(slog.DiscardHandler),
	})
	if err != nil {
		s.t.Fatal(err)
	}
}

// deliver steps the worker, letting time pass between the steps.
func (s *ingressFixture) deliver(n int) {
	s.t.Helper()
	for range n {
		if _, err := s.worker.Step(s.t.Context()); err != nil {
			s.t.Fatalf("step: %v", err)
		}
		s.clock.pass(31 * time.Second)
	}
}

// step is one step of the worker with no time passing.
func (s *ingressFixture) step() {
	s.t.Helper()
	if _, err := s.worker.Step(s.t.Context()); err != nil {
		s.t.Fatalf("step: %v", err)
	}
}

// boundIngress registers the target and binds the asset of the fixture to the
// backend parcels, and leaves the release to be prepared.
func boundIngress(t *testing.T) *ingressFixture {
	t.Helper()
	s := &ingressFixture{releaseFixture: publicationFor(t), gateway: gatewaytest.NewIngress("ingress-test", parcelsBackends()),
		clock: &steps{at: time.Now().UTC().Add(time.Minute).Truncate(time.Microsecond)}}
	s.client = gatewaytest.Serve(t, gatewaytest.Identity, map[string]http.Handler{"ingress-a": s.gateway})
	s.restart()
	s.targets = "/v1/products/" + s.product + "/ingress-targets"
	created := s.call(http.MethodPost, s.targets, "owner", ingressRegistration("ingress-a", 0, excerpt(parcelsBackends(), "parcels", "billing")))
	s.require(created, http.StatusCreated, "")
	s.target = created.header.Get("Location")
	s.require(s.bind("parcels", "owner", 1, last(s.asset)), http.StatusOK, "")
	s.slot = s.target + "/assets/" + last(s.asset)
	return s
}

func ingressFor(t *testing.T) *ingressFixture {
	t.Helper()
	s := boundIngress(t)
	s.revision, s.checks, s.release = s.released(parcelsSource, "", "1.0.0")
	return s
}

func (s *ingressFixture) bind(backend, actor string, version int, asset string) answer {
	s.t.Helper()
	return s.call(http.MethodPut, s.target+"/backends/"+backend+"/binding", actor,
		jsonBody(map[string]any{"expected_version": version, "api_asset_id": asset}))
}

// publishOn changes the ingress slot, with the routes acknowledged.
func (s *ingressFixture) publishOn(actor, action string, generation int, release, reason, key string, closures ...string) answer {
	s.t.Helper()
	body := map[string]any{"action": action, "expected_generation": generation}
	if release != "" {
		body["release_id"] = release
	}
	if reason != "" {
		body["reason"] = reason
	}
	if len(closures) > 0 {
		body["acknowledged_closures"] = closures
	}
	return s.callWithHeaders(http.MethodPost, s.slot+"/operations", s.token(actor), jsonBody(body), http.Header{"Idempotency-Key": {key}})
}

func (s *ingressFixture) read() map[string]any {
	s.t.Helper()
	slot := s.call(http.MethodGet, s.slot, "author", "")
	s.require(slot, http.StatusOK, "")
	return slot.body
}

func (s *ingressFixture) summary(want string) map[string]any {
	s.t.Helper()
	slot := s.read()
	if slot["route_summary"] != want {
		s.t.Fatalf("the slot is %v, want %s: %v", slot["route_summary"], want, slot)
	}
	return slot
}

func latestOf(slot map[string]any) map[string]any {
	latest, _ := slot["latest_submission"].(map[string]any)
	return latest
}

func reasons(problems any) []string {
	var all []string
	for _, p := range problems.([]any) {
		m := p.(map[string]any)
		all = append(all, strings.TrimSpace(m["reason"].(string)+" "+m["method"].(string)+" "+m["path"].(string)))
	}
	return all
}

func TestAnIngressTargetIsRegisteredConfiguredAndBoundByTheProductOwner(t *testing.T) {
	s := boundIngress(t)
	all := parcelsBackends()
	id := last(s.target)
	read := s.call(http.MethodGet, s.target, "publisher", "")
	s.require(read, http.StatusOK, "")
	backends := read.body["backends"].([]any)
	if read.body["configuration_version"] != float64(2) || read.body["public_base_url"] != "https://api.idp.test" ||
		len(backends) != 2 || backends[0].(map[string]any)["api_asset_id"] != last(s.asset) || backends[1].(map[string]any)["api_asset_id"] != nil {
		t.Fatalf("the target: %v", read.body)
	}
	// The gateway was not read: what the excerpt says serves.
	for i, want := range []map[string]any{{"source": "HANDWRITTEN", "route_count": float64(2)}, {"source": "NONE", "route_count": float64(0)}} {
		if got := backends[i].(map[string]any)["serving"]; !reflect.DeepEqual(got, want) {
			t.Errorf("backend %d serves %v, want %v", i, got, want)
		}
	}
	again := s.call(http.MethodPost, s.targets, "owner", ingressRegistration("ingress-a", 7, excerpt(all, "parcels")))
	if again.status != http.StatusOK || again.id("ingress_target_id") != id || len(again.body["backends"].([]any)) != 2 {
		t.Fatalf("a repeated registration: %d %v", again.status, again.body)
	}
	listed := s.call(http.MethodGet, s.targets, "publisher", "")
	portals := s.call(http.MethodGet, "/v1/products/"+s.product+"/publication-targets", "publisher", "")
	egress := s.call(http.MethodGet, "/v1/products/"+s.product+"/gateway-route-targets", "publisher", "")
	if len(listed.body["items"].([]any)) != 1 || len(portals.body["items"].([]any)) != 0 || len(egress.body["items"].([]any)) != 0 {
		t.Fatalf("lists: %v %v %v", listed.body, portals.body, egress.body)
	}
	s.expect("the paths of other kinds know no ingress target", "publisher", []exchange{
		{http.MethodGet, "/v1/products/" + s.product + "/publication-targets/" + id, "", http.StatusNotFound, "PUBLICATION_TARGET_NOT_FOUND"},
		{http.MethodGet, "/v1/products/" + s.product + "/gateway-route-targets/" + id, "", http.StatusNotFound, "PUBLICATION_TARGET_NOT_FOUND"},
	})

	other := s.revisionAsset(s.product, s.workspace, "maintainer", "billing-api", "HTTP")
	other = last(strings.TrimSuffix(other, "/revisions"))
	events := last(strings.TrimSuffix(s.revisionAsset(s.product, s.workspace, "maintainer", "events-api", "EVENT"), "/revisions"))
	configure := func(version int, description map[string]any) string {
		return jsonBody(map[string]any{"expected_version": version, "description": description})
	}
	prodPool := excerpt(all, "parcels")
	prodPool["gateway_pool"], prodPool["gateway_environment"] = "ingress-prod", "PROD"
	binding := s.target + "/backends/billing/binding"
	bind := func(version int, asset string) string {
		return jsonBody(map[string]any{"expected_version": version, "api_asset_id": asset})
	}
	for _, caller := range []string{"publisher", "maintainer", "author"} {
		s.expect("only the product owner manages an ingress target", caller, []exchange{
			{http.MethodPost, s.targets, ingressRegistration("ingress-b", 0, excerpt(all, "parcels")), http.StatusForbidden, "FORBIDDEN"},
			{http.MethodPut, s.target + "/configuration", configure(2, excerpt(all, "parcels")), http.StatusForbidden, "FORBIDDEN"},
			{http.MethodPost, s.target + "/resumption", `{"gateway_generation":1,"reason":"confirmed"}`, http.StatusForbidden, "FORBIDDEN"},
			{http.MethodPut, binding, bind(2, other), http.StatusForbidden, "FORBIDDEN"},
			{http.MethodDelete, s.target + "/backends/parcels/binding?expected_version=2", "", http.StatusForbidden, "FORBIDDEN"},
		})
	}
	s.expect("what is not of the product is not found by a stranger", "stranger", []exchange{
		{http.MethodGet, s.targets, "", http.StatusNotFound, "PRODUCT_NOT_FOUND"},
		{http.MethodGet, s.target, "", http.StatusNotFound, "PRODUCT_NOT_FOUND"},
		{http.MethodGet, s.slot, "", http.StatusNotFound, "PRODUCT_NOT_FOUND"},
	})
	s.expect("registration, configuration and binding", "owner", []exchange{
		{http.MethodPost, s.targets, ingressRegistration("ingress-b", 0, prodPool), http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE"},
		{http.MethodPut, s.target + "/configuration", configure(1, excerpt(all, "parcels", "billing")), http.StatusPreconditionFailed, "PRECONDITION_FAILED"},
		{http.MethodPut, s.target + "/configuration", configure(2, excerpt(all, "billing")), http.StatusConflict, "INGRESS_BACKEND_BOUND"},
		{http.MethodPut, s.target + "/configuration", configure(2, prodPool), http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE"},
		{http.MethodPut, s.target + "/backends/unknown/binding", bind(2, other), http.StatusNotFound, "INGRESS_BACKEND_NOT_FOUND"},
		{http.MethodPut, binding, bind(1, other), http.StatusPreconditionFailed, "PRECONDITION_FAILED"},
		{http.MethodPut, binding, bind(2, last(s.asset)), http.StatusConflict, "INGRESS_ASSET_BOUND"},
		{http.MethodPut, binding, bind(2, events), http.StatusConflict, "ASSET_ORIGIN_MISMATCH"},
		{http.MethodPut, binding, bind(2, "00000000-0000-4000-8000-000000000000"), http.StatusNotFound, "API_ASSET_NOT_FOUND"},
		{http.MethodDelete, binding + "?expected_version=2", "", http.StatusNotFound, "INGRESS_ASSET_NOT_BOUND"},
	})

	external := s.call(http.MethodPost, "/v1/products/"+s.product+"/assets", "maintainer",
		providerAssetRegistration(s.workspace, "carrier", "HTTP", "EXTERNAL_PROVIDER", "carrier"))
	s.require(external, http.StatusCreated, "")
	s.require(s.bind("billing", "owner", 2, last(external.header.Get("Location"))), http.StatusConflict, "ASSET_ORIGIN_MISMATCH")

	// The same binding again changes nothing, whatever version it names.
	same := s.bind("parcels", "owner", 1, last(s.asset))
	if same.status != http.StatusOK || same.body["configuration_version"] != float64(2) {
		t.Fatalf("the same binding again: %d %v", same.status, same.body)
	}
	s.require(s.bind("billing", "owner", 2, other), http.StatusOK, "")
	unbound := s.call(http.MethodDelete, s.target+"/backends/billing/binding?expected_version=3", "owner", "")
	s.require(unbound, http.StatusOK, "")
	// An excerpt replaces what was said as a whole, the public address too.
	replaced := s.call(http.MethodPut, s.target+"/configuration", "owner", configure(4, excerpt(all, "parcels")))
	s.require(replaced, http.StatusOK, "")
	if _, address := replaced.body["public_base_url"]; address || len(replaced.body["backends"].([]any)) != 1 ||
		replaced.body["backends"].([]any)[0].(map[string]any)["api_asset_id"] != last(s.asset) {
		t.Fatalf("configured: %v", replaced.body)
	}
	for action, want := range map[string]int{"create": 1, "configure": 1} {
		if got := s.on("owner", "publication.ingress_target."+action, "AC-09", true); got != want {
			t.Errorf("%d audit records of %s", got, action)
		}
	}
	if got := s.on("owner", "publication.ingress_backend.bind", "AC-09", true); got != 2 {
		t.Errorf("%d audit records of binding", got)
	}

	// One endpoint serves one target, of either kind.
	egressTargets := "/v1/products/" + s.product + "/gateway-route-targets"
	s.require(s.call(http.MethodPost, egressTargets, "owner", gatewayRegistration(last(external.header.Get("Location")),
		"ingress-a", "egress-test", "sandbox", "carrier", []gatewayRoute{{"whoami.get", "GET", "gwi-carrier-whoami-get", "/providers/carrier/v1/whoami"}})),
		http.StatusConflict, "GATEWAY_KEY_TAKEN")

	// A large excerpt is read for a caller whose token verifies, and only
	// for one.
	large := ingressRegistration("ingress-c", 0, excerpt(all, "parcels")) + strings.Repeat(" ", 200<<10)
	s.require(s.call(http.MethodPost, s.targets, "owner", large), http.StatusCreated, "")
	s.require(s.call(http.MethodPost, s.targets, "owner", large+strings.Repeat(" ", 1<<20)), http.StatusRequestEntityTooLarge, "REQUEST_TOO_LARGE")
	s.require(s.call(http.MethodPost, s.targets, "", large), http.StatusUnauthorized, "CREDENTIALS_MISSING")
}

func TestAReleaseIsPublishedToItsBackendAndWithdrawn(t *testing.T) {
	s := ingressFor(t)
	empty := s.summary("NOT_PUBLISHED")
	if empty["backend_key"] != "parcels" || empty["visibility"] != "EMPTY" || empty["latest_submission"] != nil ||
		!reflect.DeepEqual(empty["serving"], map[string]any{"source": "HANDWRITTEN", "route_count": float64(2)}) ||
		empty["in_effect_operation_count"] != float64(2) {
		t.Fatalf("before the first publication: %v", empty)
	}

	preview := func(body string) answer { return s.call(http.MethodPost, s.slot+"/preview", "author", body) }
	before := preview(jsonBody(map[string]string{"release_id": s.release}))
	s.require(before, http.StatusOK, "")
	if before.body["first_publication"] != true || before.body["route_count"] != float64(2) || before.body["operation_count"] != float64(3) ||
		before.body["kept_count"] != float64(1) || len(before.body["opened"].([]any)) != 2 || len(before.body["closed"].([]any)) != 1 ||
		before.body["serving"].(map[string]any)["source"] != "HANDWRITTEN" || before.body["problem_count"] != float64(0) ||
		!slices.Equal(before.body["handwritten_closures"].([]any), []any{closedByHand}) {
		t.Fatalf("the preview: %v", before.body)
	}
	ofRevision := preview(jsonBody(map[string]string{"revision_id": last(s.revision)}))
	if ofRevision.status != http.StatusOK || ofRevision.body["route_count"] != float64(2) {
		t.Fatalf("the preview of the revision: %d %v", ofRevision.status, ofRevision.body)
	}

	refused := s.publishOn("publisher", "ACTIVATE", 0, s.release, "", "first")
	s.require(refused, http.StatusConflict, "INGRESS_CLOSES_HANDWRITTEN_ROUTES")
	if refused.body["problem_count"] != float64(1) ||
		!slices.Equal(reasons(refused.body["problems"]), []string{"handwritten_route_would_close DELETE /api/labels/{label}"}) {
		t.Fatalf("the refusal: %v", refused.body)
	}
	if rows := s.count("publication.slot") + s.count("publication.gateway_submission"); rows != 0 {
		t.Fatalf("the refusal left %d rows", rows)
	}
	for _, caller := range []string{"author", "owner", "maintainer"} {
		s.require(s.publishOn(caller, "ACTIVATE", 0, s.release, "", "first", closedByHand), http.StatusForbidden, "FORBIDDEN")
	}

	first := s.publishOn("publisher", "ACTIVATE", 0, s.release, "", "first", closedByHand)
	s.require(first, http.StatusOK, "")
	op := first.id("operation_id")
	queued := latestOf(s.summary("IN_PROGRESS"))
	if queued["status"] != "PENDING" || queued["route_count"] != float64(2) || queued["operation_count"] != float64(3) || queued["idempotency_key"] != "fabric-op:"+op+":1" ||
		queued["action"] != "ACTIVATE" {
		t.Fatalf("queued: %v", queued)
	}
	// A retry is the same request; another set of acknowledgements is not.
	if retried := s.publishOn("publisher", "ACTIVATE", 0, s.release, "", "first", closedByHand); retried.id("operation_id") != op {
		t.Fatalf("a retry: %d %v", retried.status, retried.body)
	}
	s.require(s.publishOn("publisher", "ACTIVATE", 0, s.release, "", "first"), http.StatusConflict, "IDEMPOTENCY_CONFLICT")
	s.require(s.bind("billing", "owner", 2, last(s.asset)), http.StatusConflict, "INGRESS_ASSET_BOUND")
	s.require(s.call(http.MethodDelete, s.target+"/backends/parcels/binding?expected_version=2", "owner", ""),
		http.StatusConflict, "INGRESS_BINDING_IN_USE")

	s.deliver(4)
	done := s.summary("ALL_ACTIVE")
	serving := done["serving"].(map[string]any)
	if done["in_effect_release_id"] != s.release || serving["source"] != "FABRIC" || serving["release_id"] != s.release ||
		serving["route_count"] != float64(2) || serving["read_at"] == nil || done["in_effect_operation_count"] != float64(3) ||
		latestOf(done)["gateway_state"] != "ACTIVE" {
		t.Fatalf("in effect: %v", done)
	}
	if len(s.gateway.Taken) != 1 {
		t.Fatalf("the gateway took %d sets", len(s.gateway.Taken))
	}
	sent := s.gateway.Taken[0]
	set := sent.RouteSet
	if sent.IdempotencyKey != "fabric-op:"+op+":1" || sent.ReleaseRef != "fabric-release:"+s.release ||
		sent.TargetID != "fabric-target:"+last(s.target) || set.GatewayPool != "ingress-test" || set.Environment != "TEST" ||
		set.PublicHostname != "api.idp.test" || set.BackendServiceRef != "service:parcels/api" || set.APIAssetRef != "apiasset:"+last(s.asset) ||
		set.ApprovalRef != "fabric-release:"+s.release+"/check-run:"+s.checks || *set.ExpectedGeneration != 0 ||
		!slices.Equal(set.AcknowledgedClosures, []string{closedByHand}) || len(*set.Routes) != 2 ||
		(*set.Routes)[0].Path != "/api/parcels" || !slices.Equal((*set.Routes)[0].Methods, []string{"GET", "POST"}) ||
		(*set.Routes)[1].Path != "/api/parcels/{parcel_id}" {
		t.Fatalf("sent %+v", sent)
	}
	target := s.call(http.MethodGet, s.target, "publisher", "")
	if target.body["known_generation"] != float64(1) {
		t.Fatalf("the generation of the pool: %v", target.body)
	}
	s.require(s.publishOn("publisher", "RESUBMIT", 1, "", "again", "resubmit"), http.StatusConflict, "RELEASE_ALREADY_ACTIVE")
	s.require(s.publishOn("publisher", "REDELIVER", 1, "", "the gateway was set up anew", "redeliver"), http.StatusOK, "")
	s.deliver(4)
	s.summary("ALL_ACTIVE")

	// Retiring takes the routes to be withdrawn, and no confirmation of
	// anything removed by hand stands for it.
	s.require(s.retire(), http.StatusConflict, "ASSET_IN_EFFECT")

	// A block stops new releases and hides nothing; the withdrawal is taken
	// and the block does not cancel it.
	s.require(s.securityRole("guard", "security_admin", "owner"), http.StatusCreated, "")
	s.require(s.securityRole("checker", "security_reviewer", "owner"), http.StatusCreated, "")
	blocks := "/v1/products/" + s.product + "/publication-targets/" + last(s.target) + "/access-blocks"
	s.require(s.publishOn("publisher", "WITHDRAW", 2, "", "the application is moving", "withdraw"), http.StatusOK, "")
	block := s.call(http.MethodPost, blocks, "guard", jsonBody(map[string]string{"api_asset_id": last(s.asset), "reason": "incident 7"}))
	s.require(block, http.StatusCreated, "")
	withdrawn := s.summary("IN_PROGRESS")
	if withdrawn["visibility"] != "WITHDRAWN" || withdrawn["blocked"] != true || latestOf(withdrawn)["status"] != "PENDING" ||
		latestOf(withdrawn)["release_id"] != s.release || latestOf(withdrawn)["route_count"] != float64(0) ||
		withdrawn["in_effect_release_id"] != s.release {
		t.Fatalf("a withdrawal on its way, under a block: %v", withdrawn)
	}
	s.require(s.publishOn("publisher", "WITHDRAW", 3, "", "again", "too-soon"), http.StatusConflict, "NO_ACTIVE_RELEASE")
	s.require(s.publishOn("publisher", "ACTIVATE", 3, s.release, "", "blocked"), http.StatusConflict, "PUBLICATION_BLOCKED")

	// The gateway refuses the empty set: it may be asked for again.
	s.gateway.Next(http.MethodPost, gatewaytest.Answer{Status: http.StatusUnprocessableEntity, Body: map[string]any{
		"error": "invalid", "reason": "compile_refused", "problem_count": 1,
		"problems": []map[string]string{{"reason": "compile_refused", "path": "", "method": ""}},
	}})
	s.deliver(3)
	failed := s.summary("NEEDS_ATTENTION")
	if latestOf(failed)["status"] != "REJECTED" || latestOf(failed)["problem_count"] != float64(1) ||
		!slices.Equal(reasons(latestOf(failed)["problems"]), []string{"compile_refused"}) || latestOf(failed)["last_error"] != "compile_refused" {
		t.Fatalf("a refused withdrawal: %v", failed)
	}
	s.require(s.call(http.MethodDelete, s.target+"/backends/parcels/binding?expected_version=2", "owner", ""),
		http.StatusConflict, "INGRESS_BINDING_IN_USE")
	s.require(s.publishOn("publisher", "WITHDRAW", 3, "", "again", "again"), http.StatusOK, "")
	s.deliver(4)
	gone := s.summary("NOT_PUBLISHED")
	if latestOf(gone)["gateway_state"] != "REVOKED" || gone["in_effect_release_id"] != nil ||
		gone["in_effect_operation_count"] != float64(0) || latestOf(gone)["operation_count"] != float64(0) ||
		gone["serving"].(map[string]any)["source"] != "NONE" {
		t.Fatalf("withdrawn: %v", gone)
	}
	s.require(s.publishOn("publisher", "WITHDRAW", 4, "", "once more", "once-more"), http.StatusConflict, "NO_ACTIVE_RELEASE")
	history := s.call(http.MethodGet, s.slot+"/operations", "author", "")
	if items := history.body["items"].([]any); len(items) != 4 {
		t.Fatalf("the history: %v", history.body)
	}
	s.require(s.call(http.MethodDelete, s.target+"/backends/parcels/binding?expected_version=2", "owner", ""), http.StatusOK, "")
	s.expect("an asset no backend is bound to has no slot here", "publisher", []exchange{
		{http.MethodGet, s.slot, "", http.StatusNotFound, "INGRESS_ASSET_NOT_BOUND"},
		{http.MethodPost, s.slot + "/preview", jsonBody(map[string]string{"release_id": s.release}), http.StatusNotFound, "INGRESS_ASSET_NOT_BOUND"},
	})
}

func (s *ingressFixture) retire() answer {
	s.t.Helper()
	return s.care(http.MethodPost, s.asset+"/lifecycle", "maintainer",
		`{"lifecycle":"RETIRED","reason":"replaced","gateway_routes_removed":true}`)
}

// A withdrawal on its way keeps the asset from being retired; one the gateway
// was read to have revoked does not.
func TestAnAssetIsRetiredOnceItsRoutesAreRevoked(t *testing.T) {
	s := ingressFor(t)
	s.require(s.publishOn("publisher", "ACTIVATE", 0, s.release, "", "first", closedByHand), http.StatusOK, "")
	s.deliver(3)
	s.require(s.retire(), http.StatusConflict, "ASSET_IN_EFFECT")
	s.require(s.publishOn("publisher", "WITHDRAW", 1, "", "retiring", "withdraw"), http.StatusOK, "")
	refused := s.retire()
	s.require(refused, http.StatusConflict, "ASSET_IN_EFFECT")
	if destinations := refused.body["active_destinations"].([]any); len(destinations) != 1 ||
		destinations[0].(map[string]any)["kind"] != "GATEWAY_INGRESS" || destinations[0].(map[string]any)["release_id"] != s.release {
		t.Fatalf("what holds it: %v", refused.body)
	}
	s.deliver(3)
	s.require(s.retire(), http.StatusOK, "")
}

// Nothing of an ingress target is read or written without a token, nor by a
// caller who has nothing of the product; its slot is changed by the publisher
// alone.
func TestEveryOperationOfAnIngressTargetIsAuthorized(t *testing.T) {
	s := ingressFor(t)
	set := jsonBody(map[string]string{"release_id": s.release})
	operations := []exchange{
		{method: http.MethodGet, path: s.targets},
		{method: http.MethodPost, path: s.targets, body: ingressRegistration("ingress-b", 0, excerpt(parcelsBackends(), "parcels"))},
		{method: http.MethodGet, path: s.target},
		{method: http.MethodPut, path: s.target + "/configuration", body: jsonBody(map[string]any{"expected_version": 2, "description": excerpt(parcelsBackends(), "parcels")})},
		{method: http.MethodPost, path: s.target + "/resumption", body: `{"gateway_generation":0,"reason":"confirmed"}`},
		{method: http.MethodPut, path: s.target + "/backends/billing/binding", body: jsonBody(map[string]any{"expected_version": 2, "api_asset_id": last(s.asset)})},
		{method: http.MethodDelete, path: s.target + "/backends/parcels/binding?expected_version=2"},
		{method: http.MethodGet, path: s.slot},
		{method: http.MethodGet, path: s.slot + "/operations"},
		{method: http.MethodPost, path: s.slot + "/preview", body: set},
		{method: http.MethodPost, path: s.slot + "/operations", body: jsonBody(map[string]any{"action": "ACTIVATE", "expected_generation": 0, "release_id": s.release})},
	}
	for actor, want := range map[string]struct {
		status int
		code   string
	}{"": {http.StatusUnauthorized, "CREDENTIALS_MISSING"}, "stranger": {http.StatusNotFound, "PRODUCT_NOT_FOUND"}} {
		for _, operation := range operations {
			token := ""
			if actor != "" {
				token = s.token(actor)
			}
			got := s.callWithHeaders(operation.method, operation.path, token, operation.body, http.Header{"Idempotency-Key": {"authz"}})
			if got.status != want.status || got.code() != want.code {
				t.Errorf("%q %s %s: %d %v", actor, operation.method, operation.path, got.status, got.body)
			}
		}
	}
	for _, reader := range []string{"author", "maintainer", "reviewer", "owner", "publisher"} {
		for _, path := range []string{s.targets, s.target, s.slot, s.slot + "/operations"} {
			s.require(s.call(http.MethodGet, path, reader, ""), http.StatusOK, "")
		}
	}
	if s.count("publication.gateway_submission")+s.count("publication.slot") != 0 || s.count("publication.ingress_backend") != 2 {
		t.Fatal("a refused request wrote")
	}
}

// A later release closes what it no longer has and an earlier one is put back.
// A block cancels a set that is queued and was not sent, and leaves what is
// served.
func TestAReleaseIsReplacedRestoredAndBlocked(t *testing.T) {
	s := ingressFor(t)
	s.require(s.publishOn("publisher", "ACTIVATE", 0, s.release, "", "first", closedByHand), http.StatusOK, "")
	s.deliver(3)

	// The next version has one method more.
	next := strings.Replace(strings.Replace(parcelsSource, "version: v1", "version: v2", 1),
		"      operationId: parcels.get\n      responses:\n        '200': {description: OK}\n",
		"      operationId: parcels.get\n      responses:\n        '200': {description: OK}\n    delete:\n      operationId: parcels.delete\n      responses:\n        '204': {description: Gone}\n", 1)
	_, _, release := s.released(next, s.revision, "1.1.0")
	preview := s.call(http.MethodPost, s.slot+"/preview", "author", jsonBody(map[string]string{"release_id": release}))
	s.require(preview, http.StatusOK, "")
	opened := preview.body["opened"].([]any)
	if preview.body["first_publication"] != false || preview.body["kept_count"] != float64(3) || len(opened) != 1 ||
		opened[0].(map[string]any)["operation_id"] != "parcels.delete" || len(preview.body["closed"].([]any)) != 0 ||
		preview.body["serving"].(map[string]any)["version"] != "1.0.0" || len(preview.body["handwritten_closures"].([]any)) != 0 {
		t.Fatalf("the preview: %v", preview.body)
	}
	s.require(s.publishOn("publisher", "ACTIVATE", 1, release, "", "second"), http.StatusOK, "")
	s.deliver(3)
	if s.summary("ALL_ACTIVE")["in_effect_release_id"] != release {
		t.Fatal("the second release")
	}
	s.require(s.publishOn("publisher", "RESTORE", 2, s.release, "back", "restore"), http.StatusOK, "")
	s.deliver(3)
	if s.summary("ALL_ACTIVE")["in_effect_release_id"] != s.release || len(*s.gateway.Taken[2].RouteSet.Routes) != 2 {
		t.Fatalf("restored: %v", s.read())
	}

	s.require(s.publishOn("publisher", "ACTIVATE", 3, release, "", "third"), http.StatusOK, "")
	s.require(s.securityRole("guard", "security_admin", "owner"), http.StatusCreated, "")
	blocks := "/v1/products/" + s.product + "/publication-targets/" + last(s.target) + "/access-blocks"
	s.require(s.call(http.MethodPost, blocks, "guard", jsonBody(map[string]string{"api_asset_id": last(s.asset), "reason": "incident 8"})),
		http.StatusCreated, "")
	s.deliver(3)
	slot := s.read()
	if latestOf(slot)["status"] != "STOPPED" && latestOf(slot)["status"] != "UNSENT_SUPERSEDED" {
		t.Fatalf("the queued set under a block: %v", latestOf(slot))
	}
	if len(s.gateway.Taken) != 3 || slot["in_effect_release_id"] != s.release || slot["blocked"] != true {
		t.Fatalf("a block: %d sets taken, %v", len(s.gateway.Taken), slot)
	}
	s.require(s.publishOn("publisher", "REDELIVER", 4, "", "again", "under-block"), http.StatusConflict, "PUBLICATION_BLOCKED")
}
