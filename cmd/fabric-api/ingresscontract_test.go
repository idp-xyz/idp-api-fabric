package main

import (
	"net/http"
	"slices"
	"strings"
	"testing"
)

// What the ingress cannot publish: a path the gateway cannot name, two paths
// of one shape, a header of the gateway's own and a path outside what the
// excerpt opens.
const unpublishableSource = `openapi: 3.1.2
info: {title: Parcels, version: v2}
security: [{token: []}]
paths:
  /api/parcels/{parcel_id}:
    parameters:
      - {name: parcel_id, in: path, required: true, schema: {type: string}}
    get:
      operationId: parcels.get
      responses:
        '200': {description: OK}
  /api/parcels/{number}:
    parameters:
      - {name: number, in: path, required: true, schema: {type: string}}
    get:
      operationId: parcels.byNumber
      responses:
        '200': {description: OK}
  /api/labels/{id}.pdf:
    parameters:
      - {name: id, in: path, required: true, schema: {type: string}}
    get:
      operationId: labels.get
      responses:
        '200': {description: OK}
  /api/whoami:
    get:
      operationId: whoami.get
      parameters:
        - {$ref: '#/components/parameters/subject'}
      responses:
        '200': {description: OK}
components:
  parameters:
    subject: {name: X-IDP-Subject, in: header, schema: {type: string}}
  securitySchemes:
    token: {type: http, scheme: bearer}
`

const outsideSource = `openapi: 3.1.2
info: {title: Parcels, version: v3}
security: [{token: []}]
paths:
  /health:
    get:
      operationId: health.get
      responses:
        '200': {description: OK}
components:
  securitySchemes:
    token: {type: http, scheme: bearer}
`

// failedRules are the rules a check of the source found broken.
func (s *ingressFixture) failedRules(source string) (string, string, []string) {
	s.t.Helper()
	revision, check := s.checkedRevision(source, "")
	read := s.call(http.MethodGet, s.revisions+"/"+revision+"/check-runs/"+check, "author", "")
	s.require(read, http.StatusOK, "")
	var failed []string
	for _, finding := range read.body["findings"].([]any) {
		rule := finding.(map[string]any)["rule_id"].(string)
		if rule >= "F04-GOV-033" && !slices.Contains(failed, rule) {
			failed = append(failed, rule)
		}
	}
	slices.Sort(failed)
	return revision, check, failed
}

func TestTheContractOfABoundAssetIsCheckedForTheIngress(t *testing.T) {
	s := boundIngress(t)
	revision, check, failed := s.failedRules(unpublishableSource)
	if !slices.Equal(failed, []string{"F04-GOV-033", "F04-GOV-034", "F04-GOV-035"}) {
		t.Fatalf("the check found %v", failed)
	}
	refused := s.prepare(revision, check, "2.0.0", "publisher")
	if refused.status != http.StatusConflict {
		t.Fatalf("a release of it: %d %v", refused.status, refused.body)
	}
	s.require(s.prepare(revision, check, "2.0.0", "publisher", waiver{"F04-GOV-033", "we know"}),
		http.StatusUnprocessableEntity, "WAIVER_FORBIDDEN")
	preview := s.call(http.MethodPost, s.slot+"/preview", "author", jsonBody(map[string]string{"revision_id": revision}))
	s.require(preview, http.StatusOK, "")
	found := reasons(preview.body["problems"])
	slices.Sort(found)
	want := []string{
		"duplicate_route GET /api/parcels/{number}", "path_not_expressible  /api/labels/{id}.pdf", "reserved_header GET /api/whoami",
	}
	if !slices.Equal(found, want) {
		t.Fatalf("the preview names %q", found)
	}
	// An asset that is not bound is held to the baseline alone.
	asset, revisions := s.asset, s.revisions
	s.revisions = s.revisionAsset(s.product, s.workspace, "maintainer", "billing-api", "HTTP")
	s.asset = strings.TrimSuffix(s.revisions, "/revisions")
	revision, check, failed = s.failedRules(unpublishableSource)
	if len(failed) != 0 {
		t.Fatalf("an asset that is not bound: %v", failed)
	}
	s.require(s.prepare(revision, check, "1.0.0", "publisher"), http.StatusCreated, "")
	s.asset, s.revisions = asset, revisions
}

// A release prepared before the asset was bound is judged at admission, by
// the same conditions, and so is the scope the excerpt opens, which is no
// rule of the contract.
func TestAdmissionRefusesWhatTheBackendCannotTake(t *testing.T) {
	s := boundIngress(t)
	s.require(s.call(http.MethodDelete, s.target+"/backends/parcels/binding?expected_version=2", "owner", ""), http.StatusOK, "")
	_, _, unpublishable := s.released(unpublishableSource, "", "2.0.0")
	_, _, empty := s.released(strings.Replace(outsideSource, "paths:\n  /health:\n    get:\n      operationId: health.get\n      responses:\n        '200': {description: OK}\n", "paths: {}\n", 1), "", "4.0.0")
	s.require(s.bind("parcels", "owner", 3, last(s.asset)), http.StatusOK, "")
	_, _, outside := s.released(outsideSource, "", "3.0.0")

	refused := s.publishOn("publisher", "ACTIVATE", 0, unpublishable, "", "unpublishable", closedByHand)
	s.require(refused, http.StatusConflict, "INGRESS_ROUTES_REFUSED")
	if refused.body["problem_count"] != float64(3) {
		t.Fatalf("refused: %v", refused.body)
	}
	refused = s.publishOn("publisher", "ACTIVATE", 0, outside, "", "outside", closedByHand)
	s.require(refused, http.StatusConflict, "INGRESS_ROUTES_REFUSED")
	if !slices.Equal(reasons(refused.body["problems"]), []string{"path_not_opened  /health"}) {
		t.Fatalf("outside the scope: %v", refused.body)
	}
	refused = s.publishOn("publisher", "ACTIVATE", 0, empty, "", "empty")
	s.require(refused, http.StatusConflict, "INGRESS_ROUTES_REFUSED")
	if !slices.Equal(reasons(refused.body["problems"]), []string{"no_routes"}) {
		t.Fatalf("a contract without a path: %v", refused.body)
	}
	if s.count("publication.gateway_submission") != 0 {
		t.Fatal("a refused release was queued")
	}
	// Suspended: nothing new, and what there is may still be withdrawn.
	s.revision, s.checks, s.release = s.released(parcelsSource, "", "1.0.0")
	s.suspend("SUSPENDED")
	s.require(s.publishOn("publisher", "ACTIVATE", 0, s.release, "", "suspended", closedByHand), http.StatusConflict, "PRODUCT_NOT_ACTIVE")
}

// The routes of a release are published by the request that publishes a
// contract and by the one that publishes a release, and shown by the board and
// the activity of the product.
func TestAContractIsPublishedToTheIngressAndShownOnTheBoard(t *testing.T) {
	s := boundIngress(t)
	s.join(s.product, s.workspace, "owner", "publisher", "internal_author")
	imported := s.call(http.MethodPost, s.revisions, "author", uploadRevision("openapi.yaml", parcelsSource))
	s.require(imported, http.StatusCreated, "")
	base := "/v1/products/" + s.product
	board := func(subject string) (destinations []any, placements []any) {
		read := s.call(http.MethodGet, base+"/release-board", subject, "")
		s.require(read, http.StatusOK, "")
		for _, item := range read.body["items"].([]any) {
			row := item.(map[string]any)
			if row["asset"].(map[string]any)["api_asset_id"] == last(s.asset) {
				placements, _ = row["placements"].([]any)
			}
		}
		return read.body["destinations"].([]any), placements
	}
	destinations, placements := board("publisher")
	if len(destinations) != 1 || len(placements) != 1 {
		t.Fatalf("the board before: %v %v", destinations, placements)
	}
	destination, placement := destinations[0].(map[string]any), placements[0].(map[string]any)
	if destination["kind"] != "GATEWAY_INGRESS" || destination["public_base_url"] != "https://api.idp.test" ||
		len(destination["backends"].([]any)) != 2 || placement["route_summary"] != "NOT_PUBLISHED" ||
		placement["ingress"].(map[string]any)["backend_key"] != "parcels" ||
		placement["ingress"].(map[string]any)["in_effect_operation_count"] != float64(2) ||
		placement["ingress"].(map[string]any)["serving"].(map[string]any)["source"] != "HANDWRITTEN" {
		t.Fatalf("the board before: %v %v", destination, placement)
	}

	publish := func(path, key string, body map[string]any) answer {
		return s.callWithHeaders(http.MethodPost, path, s.token("publisher"), jsonBody(body), http.Header{"Idempotency-Key": {key}})
	}
	to := func(kind string, generation int, closures ...string) []map[string]any {
		listed := map[string]any{"kind": kind, "target_id": last(s.target), "expected_generation": generation}
		if closures != nil {
			listed["acknowledged_closures"] = closures
		}
		return []map[string]any{listed}
	}
	contract := func(destinations []map[string]any) map[string]any {
		return map[string]any{"revision_id": imported.id("revision_id"), "version": "1.0.0", "destinations": destinations}
	}
	refused := publish(s.asset+"/publish", "first", contract(to("GATEWAY_INGRESS", 0)))
	s.require(refused, http.StatusConflict, "INGRESS_CLOSES_HANDWRITTEN_ROUTES")
	if s.count("contractregistry.contract_release")+s.count("publication.gateway_submission") != 0 {
		t.Fatal("the refused publish left a release or a submission")
	}
	s.require(publish(s.asset+"/publish", "portal-closures", contract(to("PORTAL", 0, closedByHand))),
		http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE")
	done := publish(s.asset+"/publish", "first", contract(to("GATEWAY_INGRESS", 0, closedByHand)))
	s.require(done, http.StatusOK, "")
	release := done.body["release"].(map[string]any)["release_id"].(string)
	again := publish(s.asset+"/publish", "first", contract(to("GATEWAY_INGRESS", 0, closedByHand)))
	s.require(again, http.StatusOK, "")
	s.require(publish(s.asset+"/publish", "first", contract(to("GATEWAY_INGRESS", 0, closedByHand, "GET /api/other"))),
		http.StatusConflict, "IDEMPOTENCY_CONFLICT")
	if s.count("publication.gateway_submission") != 1 {
		t.Fatal("a retry queued again")
	}

	// The gateway refuses: the activity says so, and the board keeps why.
	s.gateway.Leave("parcels", "FAILED")
	s.deliver(3)
	activity := s.call(http.MethodGet, base+"/activity?kind=ROUTE_FAILED", "publisher", "")
	s.require(activity, http.StatusOK, "")
	facts := activity.body["items"].([]any)
	if len(facts) != 1 {
		t.Fatalf("the activity: %v", activity.body)
	}
	fact := facts[0].(map[string]any)
	if fact["route_operation_id"] != nil || fact["release_id"] != release ||
		fact["destination"].(map[string]any)["kind"] != "GATEWAY_INGRESS" {
		t.Fatalf("the failed set: %v", fact)
	}

	// The same release again, until it takes effect; then withdrawn and
	// published again as a release, which closes nothing written by hand any
	// more.
	releases := s.asset + "/releases/" + release + "/publish"
	s.require(publish(releases, "second", map[string]any{"destinations": to("GATEWAY_INGRESS", 1, closedByHand)}),
		http.StatusConflict, "RELEASE_ALREADY_ACTIVE")
	s.require(s.publishOn("publisher", "RESUBMIT", 1, "", "once more", "resubmit", closedByHand), http.StatusOK, "")
	s.deliver(3)
	s.require(s.publishOn("publisher", "WITHDRAW", 2, "", "start again", "withdraw"), http.StatusOK, "")
	s.deliver(3)
	s.require(publish(releases, "third", map[string]any{"reason": "back again", "destinations": to("GATEWAY_INGRESS", 3)}),
		http.StatusOK, "")
	s.deliver(3)
	s.require(publish(releases, "third", map[string]any{"reason": "back again", "destinations": to("GATEWAY_INGRESS", 3)}),
		http.StatusOK, "")
	_, placements = board("publisher")
	placement = placements[0].(map[string]any)
	ingress := placement["ingress"].(map[string]any)
	if placement["route_summary"] != "ALL_ACTIVE" || placement["active_release_id"] != release || placement["version"] != "1.0.0" ||
		ingress["route_count"] != float64(2) || ingress["in_effect_release_id"] != release ||
		ingress["serving"].(map[string]any)["source"] != "FABRIC" || ingress["in_effect_operation_count"] != float64(3) {
		t.Fatalf("the board: %v", placement)
	}
}

// A first publication that did not take effect leaves the routes written by
// hand: the binding is not held by it, and the gateway judges an empty set by
// those routes too.
func TestAFirstPublicationThatFailedHoldsNothing(t *testing.T) {
	s := ingressFor(t)
	s.activate("first")
	s.gateway.Leave("parcels", "FAILED")
	s.deliver(3)
	s.summary("NEEDS_ATTENTION")
	s.require(s.publishOn("publisher", "WITHDRAW", 1, "", "give up", "withdraw"), http.StatusOK, "")
	s.deliver(3)
	refused := s.latest()
	if refused["status"] != "REJECTED" || !slices.Equal(reasons(refused["problems"]), []string{
		"handwritten_route_would_close GET /api/parcels", "handwritten_route_would_close DELETE /api/labels/{label}"}) {
		t.Fatalf("the empty set: %v", refused)
	}
	s.require(s.retire(), http.StatusOK, "")

	s = ingressFor(t)
	s.activate("first")
	s.gateway.Leave("parcels", "FAILED")
	s.deliver(3)
	s.require(s.call(http.MethodDelete, s.target+"/backends/parcels/binding?expected_version=2", "owner", ""), http.StatusOK, "")
	s.require(s.retire(), http.StatusOK, "")
}
