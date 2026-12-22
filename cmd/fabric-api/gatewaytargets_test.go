package main

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
)

// wanbSource is the API of WanB Express as IDP workloads reach it through the
// egress gateway, with the operations of the gateway's own catalog of WanB.
const wanbSource = `openapi: 3.1.2
info: {title: WanB Express through the egress gateway, version: v1}
x-idp-provider-auth: {auth_scheme: API_KEY, credential_in: header, credential_name: Authorization, scheme_prefix: Hc-OweDeveloper}
security: [{token: []}]
paths:
  /providers/wanbexpress/v1/whoami:
    get:
      operationId: whoami.get
      responses:
        '200': {description: OK}
  /providers/wanbexpress/v1/parcels:
    post:
      operationId: parcels.create
      responses:
        '201': {description: Created}
  /providers/wanbexpress/v1/parcels/{parcel_id}:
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

type gatewayRoute struct{ operation, method, intent, path string }

var wanbRoutes = []gatewayRoute{
	{"whoami.get", "GET", "gwi-wanbexpress-whoami-get", "/providers/wanbexpress/v1/whoami"},
	{"parcels.create", "POST", "gwi-wanbexpress-parcels-create", "/providers/wanbexpress/v1/parcels"},
	{"parcels.get", "GET", "gwi-wanbexpress-parcels-get", "/providers/wanbexpress/v1/parcels"},
}

func gatewayConfiguration(routes []gatewayRoute) map[string]any {
	listed := make([]map[string]string, 0, len(routes))
	for _, r := range routes {
		listed = append(listed, map[string]string{
			"operation_id": r.operation, "method": r.method, "intent_id": r.intent, "logical_path": r.path,
			"authz_profile": "provider-account-allowlist-v1", "policy_bundle_ref": "policy:wanbexpress-sandbox-v1",
		})
	}
	return map[string]any{
		"credential_binding_ref": "gatekeeper:wanbexpress-test", "upstream_hostname": "api-sbx.wanbexpress.com",
		"upstream_port": 80, "upstream_tls": "PLAIN_HTTP_SANDBOX_EXCEPTION", "routes": listed,
	}
}

func gatewayRegistration(asset, key, pool, environment, provider string, routes []gatewayRoute) string {
	return jsonBody(map[string]any{
		"api_asset_id": asset, "gateway_key": key, "gateway_pool": pool, "gateway_environment": strings.ToUpper(strings.Split(pool, "-")[1]),
		"environment": environment, "provider_id": provider, "gateway_generation": 0, "configuration": gatewayConfiguration(routes),
	})
}

// gatewayFor is a publication fixture whose asset is WanB's API, released
// from wanbSource, with a gateway route target registered for it.
type gatewayFixture struct {
	*releaseFixture
	targets, target, slot    string
	revision, release, check string
	own                      string
}

func gatewayFor(t *testing.T) *gatewayFixture {
	t.Helper()
	s := publicationFor(t)
	own := s.asset
	registered := s.call(http.MethodPost, "/v1/products/"+s.product+"/assets", "maintainer",
		providerAssetRegistration(s.workspace, "wanb-express", "HTTP", "EXTERNAL_PROVIDER", "wanbexpress"))
	s.require(registered, http.StatusCreated, "")
	s.asset = registered.header.Get("Location")
	s.revisions = s.asset + "/revisions"
	revision, check, release := s.released(wanbSource, "", "1.0.0")
	targets := "/v1/products/" + s.product + "/gateway-route-targets"
	created := s.call(http.MethodPost, targets, "owner", gatewayRegistration(last(s.asset), "wanb-test", "egress-test", "sandbox", "wanbexpress", wanbRoutes))
	s.require(created, http.StatusCreated, "")
	target := created.header.Get("Location")
	return &gatewayFixture{
		releaseFixture: s, targets: targets, target: target, slot: target + "/assets/" + last(s.asset),
		revision: revision, release: release, check: check, own: own,
	}
}

// submissions are the routes queued for the slot, by line, newest first
// within a line.
type queued struct {
	line           int
	release, check string
	key, status    string
	attempts       int
}

func (s *gatewayFixture) submissions() []queued {
	s.t.Helper()
	rows, err := s.owner.Query(s.t.Context(), `SELECT line, release_id::text, check_run_id::text, idempotency_key, status, attempts
FROM publication.gateway_submission ORDER BY queued_at, line`)
	if err != nil {
		s.t.Fatal(err)
	}
	defer rows.Close()
	var all []queued
	for rows.Next() {
		var q queued
		if err := rows.Scan(&q.line, &q.release, &q.check, &q.key, &q.status, &q.attempts); err != nil {
			s.t.Fatal(err)
		}
		all = append(all, q)
	}
	return all
}

// takeEffect records what the worker records when the gateway took the
// pending routes of the lines to ACTIVE.
func (s *gatewayFixture) takeEffect(lines ...int) {
	s.t.Helper()
	for _, line := range lines {
		if _, err := s.owner.Exec(s.t.Context(), `
WITH sent AS (
    UPDATE publication.gateway_submission SET status = 'SUBMITTED', body = '\x7b7d', body_digest = repeat('a', 64),
        expected_generation = 0, attempts = 1, gateway_state = 'ACTIVE', read_at = now(), concluded_at = now()
    WHERE line = $1 AND status = 'PENDING' RETURNING submission_id)
INSERT INTO publication.gateway_readback (readback_id, submission_id, read_at, http_status, gateway_state, desired_digest, observed_digest)
SELECT gen_random_uuid(), submission_id, now(), 200, 'ACTIVE', 'sha256:d', 'sha256:d' FROM sent`, line); err != nil {
			s.t.Fatal(err)
		}
	}
}

func TestAGatewayRouteTargetIsRegisteredForOneExternalProviderAPI(t *testing.T) {
	s := gatewayFor(t)
	asset := last(s.asset)
	read := s.call(http.MethodGet, s.target, "publisher", "")
	s.require(read, http.StatusOK, "")
	id := read.id("gateway_route_target_id")
	routes := read.body["configuration"].(map[string]any)["routes"].([]any)
	if read.body["gateway_target_ref"] != "fabric-target:"+id || read.body["configuration_version"] != float64(1) ||
		read.body["gateway_generation"] != float64(0) || len(routes) != 3 || routes[2].(map[string]any)["line"] != float64(3) {
		t.Fatalf("the registered target: %v", read.body)
	}
	if _, paused := read.body["paused"]; paused {
		t.Fatalf("a new target is paused: %v", read.body)
	}
	again := s.call(http.MethodPost, s.targets, "owner", gatewayRegistration(asset, "wanb-test", "egress-test", "sandbox", "wanbexpress", wanbRoutes))
	if again.status != http.StatusOK || again.id("gateway_route_target_id") != id {
		t.Fatalf("a repeated registration: %d %v", again.status, again.body)
	}
	s.expect("a target is the product owner's, for an external provider API of the product and its provider", "owner", []exchange{
		{http.MethodPost, s.targets, gatewayRegistration(asset, "wanb-test", "egress-test-b", "sandbox", "wanbexpress", wanbRoutes), http.StatusConflict, "GATEWAY_KEY_TAKEN"},
		{http.MethodPost, s.targets, gatewayRegistration(last(s.own), "own-test", "egress-test", "sandbox", "wanbexpress", wanbRoutes), http.StatusConflict, "ASSET_ORIGIN_MISMATCH"},
		{http.MethodPost, s.targets, gatewayRegistration(asset, "sf-test", "egress-test", "sandbox", "sfintl",
			[]gatewayRoute{{"whoami.get", "GET", "gwi-sfintl-whoami-get", "/providers/sfintl/v1/whoami"}}), http.StatusConflict, "ASSET_ORIGIN_MISMATCH"},
		{http.MethodPost, s.targets, gatewayRegistration("00000000-0000-4000-8000-000000000000", "x-test", "egress-test", "sandbox", "wanbexpress", wanbRoutes), http.StatusNotFound, "API_ASSET_NOT_FOUND"},
		{http.MethodPost, s.targets, gatewayRegistration(asset, "prod-test", "egress-prod", "sandbox", "wanbexpress", wanbRoutes), http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE"},
		{http.MethodPost, s.targets, gatewayRegistration(asset, "other-test", "egress-test", "sandbox", "wanbexpress",
			[]gatewayRoute{{"whoami.get", "GET", "gwi-wanbexpress-whoami-get", "/providers/sfintl/v1/whoami"}}), http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE"},
	})
	s.expect("only the product owner registers a target", "publisher", []exchange{
		{http.MethodPost, s.targets, gatewayRegistration(asset, "wanb-test-2", "egress-test", "sandbox", "wanbexpress", wanbRoutes), http.StatusForbidden, "FORBIDDEN"},
	})

	listed := s.call(http.MethodGet, s.targets, "publisher", "")
	portals := s.call(http.MethodGet, "/v1/products/"+s.product+"/publication-targets", "publisher", "")
	if items := listed.body["items"].([]any); listed.status != http.StatusOK || len(items) != 1 ||
		portals.status != http.StatusOK || len(portals.body["items"].([]any)) != 0 {
		t.Fatalf("gateway targets %d %v, portal targets %d %v", listed.status, listed.body, portals.status, portals.body)
	}
	s.expect("the paths of portal targets know no gateway route target", "publisher", []exchange{
		{http.MethodGet, "/v1/products/" + s.product + "/publication-targets/" + id, "", http.StatusNotFound, "PUBLICATION_TARGET_NOT_FOUND"},
		{http.MethodGet, "/v1/products/" + s.product + "/publication-targets/" + id + "/assets/" + asset, "", http.StatusNotFound, "PUBLICATION_TARGET_NOT_FOUND"},
	})

	configure := func(version int, routes []gatewayRoute) string {
		return jsonBody(map[string]any{"expected_configuration_version": version, "configuration": gatewayConfiguration(routes)})
	}
	moved := append([]gatewayRoute{{"parcels.delete", "DELETE", "gwi-wanbexpress-parcels-delete", "/providers/wanbexpress/v1/parcels"}}, wanbRoutes...)
	configured := s.call(http.MethodPut, s.target+"/configuration", "owner", configure(1, moved))
	s.require(configured, http.StatusOK, "")
	lines := map[string]float64{}
	for _, route := range configured.body["configuration"].(map[string]any)["routes"].([]any) {
		lines[route.(map[string]any)["intent_id"].(string)] = route.(map[string]any)["line"].(float64)
	}
	if configured.body["configuration_version"] != float64(2) || lines["gwi-wanbexpress-whoami-get"] != 1 || lines["gwi-wanbexpress-parcels-delete"] != 4 {
		t.Fatalf("reconfigured: %v", configured.body)
	}
	s.expect("a configuration follows the version read and keeps every route", "owner", []exchange{
		{http.MethodPut, s.target + "/configuration", configure(1, moved), http.StatusPreconditionFailed, "PRECONDITION_FAILED"},
		{http.MethodPut, s.target + "/configuration", configure(2, wanbRoutes), http.StatusConflict, "GATEWAY_ROUTE_REMOVAL_UNAVAILABLE"},
	})
	// A release that lacks a route of the table is not handed over, and
	// nothing of the refusal stays.
	s.require(s.change(s.slot, "publisher", "ACTIVATE", 0, s.release, "", "missing"), http.StatusConflict, "ROUTE_NOT_IN_RELEASE")
	if rows := s.count("publication.slot") + s.count("publication.gateway_submission"); rows != 0 {
		t.Fatalf("the refusal left %d rows", rows)
	}
	s.expect("only the product owner configures a target", "publisher", []exchange{
		{http.MethodPut, s.target + "/configuration", configure(2, moved), http.StatusForbidden, "FORBIDDEN"},
	})
	if got := s.on("owner", "publication.gateway_target.create", "AC-09", true) + s.on("owner", "publication.gateway_target.configure", "AC-09", true); got != 2 {
		t.Fatalf("%d audit records of the registration and the configuration", got)
	}
}

func TestAnActivationQueuesARouteSubmissionPerLineForTheWorker(t *testing.T) {
	s := gatewayFor(t)
	first := s.change(s.slot, "publisher", "ACTIVATE", 0, s.release, "", "activate")
	s.require(first, http.StatusOK, "")
	op := first.id("operation_id")
	queuedNow := s.submissions()
	if len(queuedNow) != 3 {
		t.Fatalf("queued %v", queuedNow)
	}
	for i, q := range queuedNow {
		if q.line != i+1 || q.release != s.release || q.check != s.check || q.status != "PENDING" ||
			q.key != fmt.Sprintf("fabric-op:%s:%d", op, i+1) {
			t.Fatalf("submission %d: %+v", i, q)
		}
	}
	slot := s.call(http.MethodGet, s.slot, "author", "")
	routes := slot.body["routes"].([]any)
	if slot.status != http.StatusOK || slot.body["route_summary"] != "IN_PROGRESS" || slot.body["active_release_id"] != s.release ||
		len(routes) != 3 || routes[0].(map[string]any)["latest_submission"].(map[string]any)["status"] != "PENDING" {
		t.Fatalf("the slot: %d %v", slot.status, slot.body)
	}
	s.require(s.change(s.slot, "publisher", "WITHDRAW", 1, "", "stop the routes", "withdraw"), http.StatusConflict, "GATEWAY_WITHDRAW_UNAVAILABLE")
	s.require(s.change(s.slot, "publisher", "RESUBMIT", 1, s.release, "again", "release-named"), http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE")

	// The gateway took two of the three routes; a resubmission hands over
	// the third and supersedes what was not handed over.
	s.takeEffect(1, 2)
	if _, err := s.owner.Exec(t.Context(), `UPDATE publication.gateway_submission SET status = 'REJECTED', attempts = 1,
    body = '\x7b7d', body_digest = repeat('b', 64), expected_generation = 0, last_error = 'catalog', concluded_at = now()
WHERE line = 3 AND status = 'PENDING'`); err != nil {
		t.Fatal(err)
	}
	refused := s.call(http.MethodGet, s.slot, "author", "")
	if refused.body["route_summary"] != "NEEDS_ATTENTION" {
		t.Fatalf("a refused route: %v", refused.body)
	}
	again := s.change(s.slot, "publisher", "RESUBMIT", 1, "", "the gateway catalog was corrected", "resubmit")
	s.require(again, http.StatusOK, "")
	if again.body["release_id"] != s.release || again.body["previous_release_id"] != s.release || again.body["generation"] != float64(2) {
		t.Fatalf("the resubmission: %v", again.body)
	}
	all := s.submissions()
	if latest := all[len(all)-1]; len(all) != 4 || latest.line != 3 || latest.status != "PENDING" ||
		latest.key != fmt.Sprintf("fabric-op:%s:3", again.id("operation_id")) {
		t.Fatalf("after the resubmission: %+v", all)
	}
	s.takeEffect(3)
	done := s.call(http.MethodGet, s.slot, "author", "")
	if done.body["route_summary"] != "ALL_ACTIVE" {
		t.Fatalf("every route in effect: %v", done.body)
	}
	s.require(s.change(s.slot, "publisher", "RESUBMIT", 2, "", "once more", "once-more"), http.StatusConflict, "RELEASE_ALREADY_ACTIVE")

	// A paused target takes nothing until its owner records the generation.
	if _, err := s.owner.Exec(t.Context(), `UPDATE publication.gateway_state SET pause = 'GENERATION_CONFLICT'`); err != nil {
		t.Fatal(err)
	}
	_, _, next := s.released(strings.Replace(wanbSource, "version: v1", "version: v2", 1), s.revision, "2.0.0")
	s.require(s.change(s.slot, "publisher", "ACTIVATE", 2, next, "", "paused"), http.StatusConflict, "GATEWAY_TARGET_PAUSED")
	s.require(s.call(http.MethodPost, s.target+"/resumption", "publisher", `{"gateway_generation":3,"reason":"confirmed with the gateway operator"}`), http.StatusForbidden, "FORBIDDEN")
	resumed := s.call(http.MethodPost, s.target+"/resumption", "owner", `{"gateway_generation":3,"reason":"confirmed with the gateway operator"}`)
	if _, paused := resumed.body["paused"]; resumed.status != http.StatusOK || resumed.body["gateway_generation"] != float64(3) || paused {
		t.Fatalf("resumed: %d %v", resumed.status, resumed.body)
	}
	s.require(s.change(s.slot, "publisher", "ACTIVATE", 2, next, "", "next"), http.StatusOK, "")

	// A portal slot takes no resubmission; the gateway slot of the target
	// takes no other asset.
	portal, _ := s.target2()
	s.require(s.change(assetSlot(portal, s.asset), "publisher", "RESUBMIT", 0, "", "again", "portal"), http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE")
	s.require(s.change(s.target+"/assets/"+last(s.own), "publisher", "ACTIVATE", 0, s.release, "", "own"), http.StatusConflict, "ASSET_ORIGIN_MISMATCH")
}

// target2 registers an internal portal target of the fixture's product.
func (s *gatewayFixture) target2() (string, string) {
	return s.releaseFixture.target(internalSandbox, "engineering")
}

func TestABlockOfAGatewayTargetCancelsWhatWasNotHandedOverAndHidesNothing(t *testing.T) {
	s := gatewayFor(t)
	s.require(s.securityRole("guard", "security_admin", "owner"), http.StatusCreated, "")
	s.require(s.securityRole("checker", "security_reviewer", "owner"), http.StatusCreated, "")
	s.require(s.change(s.slot, "publisher", "ACTIVATE", 0, s.release, "", "activate"), http.StatusOK, "")
	s.takeEffect(1)
	id := last(s.target)
	blocks := "/v1/products/" + s.product + "/publication-targets/" + id + "/access-blocks"
	block := s.call(http.MethodPost, blocks, "guard", jsonBody(map[string]string{
		"api_asset_id": last(s.asset), "release_id": s.release, "reason": "incident 42",
	}))
	s.require(block, http.StatusCreated, "")
	statuses := map[string]int{}
	for _, q := range s.submissions() {
		statuses[q.status]++
	}
	if statuses["SUBMITTED"] != 1 || statuses["UNSENT_SUPERSEDED"] != 2 {
		t.Fatalf("after the block: %v", statuses)
	}
	blocked := s.call(http.MethodGet, s.slot, "author", "")
	if blocked.body["blocked"] != true || blocked.body["route_summary"] != "NEEDS_ATTENTION" {
		t.Fatalf("the blocked slot: %v", blocked.body)
	}
	s.require(s.change(s.slot, "publisher", "RESUBMIT", 1, "", "again", "blocked"), http.StatusConflict, "PUBLICATION_BLOCKED")
	s.require(s.change(s.slot, "publisher", "REDELIVER", 1, "", "again", "blocked-redelivery"), http.StatusConflict, "PUBLICATION_BLOCKED")
	cleared := s.call(http.MethodPost, blocks+"/"+block.id("access_block_id")+"/clearance", "checker", `{"reason":"incident 42 closed"}`)
	s.require(cleared, http.StatusOK, "")
	s.require(s.change(s.slot, "publisher", "RESUBMIT", 1, "", "after the incident", "after"), http.StatusOK, "")
	if latest := s.submissions(); len(latest) != 5 || latest[3].line != 2 || latest[4].line != 3 {
		t.Fatalf("after clearing: %+v", latest)
	}
}

// end records how the worker ends the pending route of the line that did not
// take effect: refused by the gateway, or taken and given up.
func (s *gatewayFixture) end(line int, status, state string) {
	s.t.Helper()
	tag, err := s.owner.Exec(s.t.Context(), `UPDATE publication.gateway_submission SET status = $2, gateway_state = NULLIF($3, ''),
    attempts = 1, body = '\x7b7d', body_digest = repeat('b', 64), expected_generation = 0, concluded_at = now()
WHERE line = $1 AND status = 'PENDING'`, line, status, state)
	if err != nil || tag.RowsAffected() != 1 {
		s.t.Fatalf("end line %d: %d rows, %v", line, tag.RowsAffected(), err)
	}
}

// queuedBy are the lines the operation queued, all of them pending under its
// keys.
func (s *gatewayFixture) queuedBy(operation string) []int {
	s.t.Helper()
	var lines []int
	for _, q := range s.submissions() {
		if q.key == fmt.Sprintf("fabric-op:%s:%d", operation, q.line) {
			if q.release != s.release || q.check != s.check || q.status != "PENDING" {
				s.t.Fatalf("queued %+v", q)
			}
			lines = append(lines, q.line)
		}
	}
	return lines
}

// activated is a gateway slot with every route of the release in effect.
func activatedGateway(t *testing.T) *gatewayFixture {
	t.Helper()
	s := gatewayFor(t)
	s.require(s.change(s.slot, "publisher", "ACTIVATE", 0, s.release, "", "activate"), http.StatusOK, "")
	s.takeEffect(1, 2, 3)
	return s
}

func TestARedeliveryQueuesEveryRouteWithoutMovingThePointer(t *testing.T) {
	s := activatedGateway(t)
	s.require(s.change(s.slot, "publisher", "RESUBMIT", 1, "", "again", "nothing-left"), http.StatusConflict, "RELEASE_ALREADY_ACTIVE")
	s.require(s.change(s.slot, "publisher", "REDELIVER", 1, s.release, "anew", "release-named"), http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE")
	s.require(s.change(s.slot, "publisher", "REDELIVER", 1, "", "", "no-reason"), http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE")
	s.require(s.change(s.slot, "publisher", "REDELIVER", 0, "", "anew", "stale"), http.StatusPreconditionFailed, "PRECONDITION_FAILED")

	redelivered := s.change(s.slot, "publisher", "REDELIVER", 1, "", "the gateway was configured anew", "redeliver")
	s.require(redelivered, http.StatusOK, "")
	if redelivered.body["action"] != "REDELIVER" || redelivered.body["release_id"] != s.release ||
		redelivered.body["previous_release_id"] != s.release || redelivered.body["generation"] != float64(2) {
		t.Fatalf("the redelivery: %v", redelivered.body)
	}
	op := redelivered.id("operation_id")
	if lines := s.queuedBy(op); !slices.Equal(lines, []int{1, 2, 3}) || len(s.submissions()) != 6 {
		t.Fatalf("queued the lines %v of %+v", lines, s.submissions())
	}
	again := s.change(s.slot, "publisher", "REDELIVER", 1, "", "the gateway was configured anew", "redeliver")
	if again.status != http.StatusOK || again.id("operation_id") != op || len(s.submissions()) != 6 {
		t.Fatalf("a retry: %d %v, %+v", again.status, again.body, s.submissions())
	}
	slot := s.call(http.MethodGet, s.slot, "author", "")
	if slot.body["active_release_id"] != s.release || slot.body["route_summary"] != "IN_PROGRESS" {
		t.Fatalf("the slot: %v", slot.body)
	}
	if got := s.on("publisher", "publication.redeliver", "AC-04", true); got != 1 {
		t.Fatalf("%d audit records of the redelivery", got)
	}
	if got := s.announced("fabric.publication.slot.redelivered"); got != 1 {
		t.Fatalf("%d events of the redelivery", got)
	}

	portal, _ := s.target2()
	s.require(s.change(assetSlot(portal, s.asset), "publisher", "REDELIVER", 0, "", "anew", "portal"), http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE")
	if _, err := s.owner.Exec(t.Context(), `UPDATE publication.gateway_state SET pause = 'GENERATION_CONFLICT'`); err != nil {
		t.Fatal(err)
	}
	s.require(s.change(s.slot, "publisher", "REDELIVER", 2, "", "anew", "paused"), http.StatusConflict, "GATEWAY_TARGET_PAUSED")
}

// A route that was in effect with the release and was then delivered again
// without taking effect is handed over again, and only it.
func TestAResubmissionHandsOverTheRouteARedeliveryLeftBehind(t *testing.T) {
	for name, failure := range map[string]struct{ status, state string }{
		"refused":  {"REJECTED", ""},
		"given up": {"SUBMITTED", "FAILED"},
	} {
		t.Run(name, func(t *testing.T) {
			s := activatedGateway(t)
			s.require(s.change(s.slot, "publisher", "REDELIVER", 1, "", "anew", "redeliver"), http.StatusOK, "")
			s.takeEffect(1, 3)
			s.end(2, failure.status, failure.state)
			slot := s.call(http.MethodGet, s.slot, "author", "")
			if slot.body["route_summary"] != "NEEDS_ATTENTION" {
				t.Fatalf("the slot: %v", slot.body)
			}
			again := s.change(s.slot, "publisher", "RESUBMIT", 2, "", "corrected", "resubmit")
			s.require(again, http.StatusOK, "")
			if lines := s.queuedBy(again.id("operation_id")); !slices.Equal(lines, []int{2}) || len(s.submissions()) != 7 {
				t.Fatalf("queued the lines %v of %+v", lines, s.submissions())
			}
			s.takeEffect(2)
			done := s.call(http.MethodGet, s.slot, "author", "")
			if done.body["route_summary"] != "ALL_ACTIVE" {
				t.Fatalf("every route in effect: %v", done.body)
			}
			s.require(s.change(s.slot, "publisher", "RESUBMIT", 3, "", "once more", "once-more"), http.StatusConflict, "RELEASE_ALREADY_ACTIVE")
		})
	}
}

// A resubmission supersedes what was not handed over, so it has to queue the
// routes of a redelivery the worker did not send yet.
func TestAResubmissionKeepsTheUnsentRoutesOfARedelivery(t *testing.T) {
	s := activatedGateway(t)
	s.require(s.change(s.slot, "publisher", "REDELIVER", 1, "", "anew", "redeliver"), http.StatusOK, "")
	s.takeEffect(1)
	again := s.change(s.slot, "publisher", "RESUBMIT", 2, "", "again", "resubmit")
	s.require(again, http.StatusOK, "")
	if lines := s.queuedBy(again.id("operation_id")); !slices.Equal(lines, []int{2, 3}) {
		t.Fatalf("queued the lines %v of %+v", lines, s.submissions())
	}
	statuses := map[string]int{}
	for _, q := range s.submissions() {
		statuses[q.status]++
	}
	if statuses["SUBMITTED"] != 4 || statuses["UNSENT_SUPERSEDED"] != 2 || statuses["PENDING"] != 2 {
		t.Fatalf("after the resubmission: %v", statuses)
	}
}
