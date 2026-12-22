package main

import (
	"context"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/platform/db/pgtest"
)

// publishFixture is the gateway fixture with an internal portal target beside
// the gateway route target, and a caller, "publisher", who is both an author
// and a publisher of the workspace.
type publishFixture struct {
	*gatewayFixture
	portal, portalSlot string
}

func publishFor(t *testing.T) *publishFixture {
	t.Helper()
	g := gatewayFor(t)
	s := &publishFixture{gatewayFixture: g}
	// The portal target sorts before the gateway route target, so that its
	// slot is changed first and a refusal of the gateway has something of
	// the portal to take back.
	base := "/v1/products/" + g.product
	config := g.call(http.MethodPost, base+"/audience-configs", "owner", jsonBody(map[string]string{"audience": "internal", "environment": "sandbox"}))
	g.require(config, http.StatusCreated, "")
	for i := 0; s.portal == ""; i++ {
		target := g.call(http.MethodPost, base+"/publication-targets", "owner", jsonBody(map[string]string{
			"audience_config_id": config.id("audience_config_id"), "portal_key": fmt.Sprintf("engineering-%d", i),
		}))
		g.require(target, http.StatusCreated, "")
		if target.id("publication_target_id") < last(g.target) {
			s.portal = target.header.Get("Location")
		}
		if i == 2000 {
			t.Fatal("no portal target sorts before the gateway route target")
		}
	}
	s.portalSlot = s.portal + "/assets/" + last(g.asset)
	g.join(g.product, g.workspace, "owner", "publisher", "internal_author")
	return s
}

func wanbVersion(n int) string {
	return strings.Replace(wanbSource, "version: v1", fmt.Sprintf("version: v%d", n), 1)
}

func (s *publishFixture) imported(source string) string {
	s.t.Helper()
	imported := s.call(http.MethodPost, s.revisions, "author", uploadRevision("openapi.yaml", source))
	s.require(imported, http.StatusCreated, "")
	return imported.id("revision_id")
}

type destination struct {
	kind, target string
	generation   int64
}

func (s *publishFixture) toPortal(generation int64) destination {
	return destination{"PORTAL", last(s.portal), generation}
}

func (s *publishFixture) toGateway(generation int64) destination {
	return destination{"GATEWAY_ROUTE", last(s.target), generation}
}

func publishBody(revision, version, reason string, waivers []waiver, destinations ...destination) string {
	listed := []map[string]any{}
	for _, d := range destinations {
		listed = append(listed, map[string]any{"kind": d.kind, "target_id": d.target, "expected_generation": d.generation})
	}
	body := map[string]any{"revision_id": revision, "version": version, "destinations": listed}
	if reason != "" {
		body["reason"] = reason
	}
	if len(waivers) > 0 {
		given := []map[string]string{}
		for _, w := range waivers {
			given = append(given, map[string]string{"rule_id": w.rule, "reason": w.reason})
		}
		body["waivers"] = given
	}
	return jsonBody(body)
}

func (s *publishFixture) publish(caller, key, body string) answer {
	s.t.Helper()
	return s.callWithHeaders(http.MethodPost, s.asset+"/publish", s.token(caller), body, http.Header{"Idempotency-Key": {key}})
}

// written is what a publish can write, counted.
type written struct{ checks, releases, slots, operations, submissions int }

func (s *publishFixture) written() written {
	s.t.Helper()
	return written{
		checks: s.count("policyreview.check_run"), releases: s.count("contractregistry.contract_release"),
		slots: s.count("publication.slot"), operations: s.count("publication.operation"),
		submissions: s.count("publication.gateway_submission"),
	}
}

func (s *publishFixture) refusals(action string) int {
	s.t.Helper()
	return occurrences(s.recorded(func(row audited) bool { return row.Action == action && row.Rule == "DENY-03" }))
}

func operationIDs(got answer) []string {
	var ids []string
	listed, _ := got.body["destinations"].([]any)
	for _, item := range listed {
		ids = append(ids, item.(map[string]any)["operation"].(map[string]any)["operation_id"].(string))
	}
	return ids
}

func TestOnePublishChecksPreparesAndPublishesToBothDestinations(t *testing.T) {
	s := publishFor(t)
	revision := s.imported(wanbVersion(2))
	before := s.written()
	got := s.publish("publisher", "first", publishBody(revision, "2.0.0", "first publish", nil, s.toGateway(0), s.toPortal(0)))
	s.require(got, http.StatusOK, "")
	after := s.written()
	if want := (written{before.checks + 1, before.releases + 1, 2, 2, 3}); after != want {
		t.Fatalf("written %+v, want %+v", after, want)
	}
	release := got.body["release"].(map[string]any)
	check := got.body["check_run"].(map[string]any)
	listed := got.body["destinations"].([]any)
	if release["version"] != "2.0.0" || release["revision_id"] != revision || release["check_run_id"] != check["check_run_id"] ||
		len(listed) != 2 || listed[0].(map[string]any)["kind"] != "GATEWAY_ROUTE" || listed[1].(map[string]any)["kind"] != "PORTAL" ||
		got.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("the answer: %v", got.body)
	}
	for _, slot := range []string{s.slot, s.portalSlot} {
		read := s.call(http.MethodGet, slot, "author", "")
		if read.body["active_release_id"] != release["release_id"] || read.body["generation"] != float64(1) {
			t.Fatalf("%s: %v", slot, read.body)
		}
	}
	for _, q := range s.submissions() {
		if q.status != "PENDING" || q.release != release["release_id"] {
			t.Fatalf("queued %+v", q)
		}
	}
}

func TestAPublishARefusedDestinationStopsLeavesOnlyItsCheck(t *testing.T) {
	s := publishFor(t)
	s.require(s.securityRole("guard", "security_admin", "owner"), http.StatusCreated, "")
	revision := s.imported(wanbVersion(2))
	before := s.written()
	nothing := func(when string, got answer, status int, code string) {
		t.Helper()
		s.require(got, status, code)
		now := s.written()
		now.checks = before.checks
		if now != before {
			t.Fatalf("%s: written %+v, want nothing but the check beyond %+v", when, now, before)
		}
	}
	body := func(gateway int64) string {
		return publishBody(revision, "2.0.0", "", nil, s.toPortal(0), s.toGateway(gateway))
	}

	if _, err := s.owner.Exec(t.Context(), `UPDATE publication.gateway_state SET pause = 'GENERATION_CONFLICT'`); err != nil {
		t.Fatal(err)
	}
	nothing("paused", s.publish("publisher", "paused", body(0)), http.StatusConflict, "GATEWAY_TARGET_PAUSED")
	if _, err := s.owner.Exec(t.Context(), `UPDATE publication.gateway_state SET pause = NULL`); err != nil {
		t.Fatal(err)
	}
	nothing("stale", s.publish("publisher", "stale", body(4)), http.StatusPreconditionFailed, "PRECONDITION_FAILED")
	if got := s.refusals("publication.activate"); got != 0 {
		t.Fatalf("%d refusals on record before the block", got)
	}

	blocks := "/v1/products/" + s.product + "/publication-targets/" + last(s.target) + "/access-blocks"
	s.require(s.call(http.MethodPost, blocks, "guard", jsonBody(map[string]string{"api_asset_id": last(s.asset), "reason": "incident"})),
		http.StatusCreated, "")
	nothing("blocked", s.publish("publisher", "blocked", body(0)), http.StatusConflict, "PUBLICATION_BLOCKED")
	if got := s.refusals("publication.activate"); got != 1 {
		t.Fatalf("%d refusals of the publish on record, want one", got)
	}
	// The single endpoint writes the same record for the same refusal.
	s.require(s.change(s.slot, "publisher", "ACTIVATE", 0, s.release, "", "single"), http.StatusConflict, "PUBLICATION_BLOCKED")
	records := s.recorded(func(row audited) bool { return row.Action == "publication.activate" && row.Rule == "DENY-03" })
	if len(records) != 1 || occurrences(records) != 2 {
		t.Fatalf("the refusals of the two endpoints: %v", records)
	}
	if got := s.written().checks; got != before.checks+1 {
		t.Fatalf("%d checks, want the one the publishes share beyond %d", got, before.checks)
	}
}

func TestARetriedPublishAnswersWhatWasRecorded(t *testing.T) {
	s := publishFor(t)
	// The release of the first publish is the one the fixture prepared.
	initial := publishBody(s.revision, "1.0.0", "", nil, s.toPortal(0), s.toGateway(0))
	first := s.publish("publisher", "initial", initial)
	s.require(first, http.StatusOK, "")
	revision := s.imported(wanbVersion(2))
	body := publishBody(revision, "2.0.0", "second", nil, s.toPortal(1), s.toGateway(1))
	second := s.publish("publisher", "second", body)
	s.require(second, http.StatusOK, "")
	before := s.written()
	// The slots serve the release by now, so that no baseline would be
	// chosen and another check made.
	again := s.publish("publisher", "second", body)
	s.require(again, http.StatusOK, "")
	if !reflect.DeepEqual(again.body, second.body) || s.written() != before {
		t.Fatalf("the retry: %v, written %+v after %+v", again.body, s.written(), before)
	}
	// Nor does it matter that the target would take nothing now, or that
	// the slots have moved on.
	s.require(s.publish("publisher", "third", publishBody(s.imported(wanbVersion(3)), "3.0.0", "", nil, s.toPortal(2), s.toGateway(2))),
		http.StatusOK, "")
	if _, err := s.owner.Exec(t.Context(), `UPDATE publication.gateway_state SET pause = 'GENERATION_CONFLICT'`); err != nil {
		t.Fatal(err)
	}
	before = s.written()
	for body, key := range map[string]string{body: "second", initial: "initial"} {
		got := s.publish("publisher", key, body)
		s.require(got, http.StatusOK, "")
		want := second
		if key == "initial" {
			want = first
		}
		if !reflect.DeepEqual(got.body, want.body) || s.written() != before {
			t.Fatalf("the retry of %s: %v", key, got.body)
		}
	}

	conflicts := map[string]string{
		"version":            publishBody(revision, "2.0.1", "second", nil, s.toPortal(1), s.toGateway(1)),
		"revision":           publishBody(s.revision, "2.0.0", "second", nil, s.toPortal(1), s.toGateway(1)),
		"reason":             publishBody(revision, "2.0.0", "another", nil, s.toPortal(1), s.toGateway(1)),
		"no reason":          publishBody(revision, "2.0.0", "", nil, s.toPortal(1), s.toGateway(1)),
		"waivers":            publishBody(revision, "2.0.0", "second", []waiver{{"F04-GOV-031", "why"}}, s.toPortal(1), s.toGateway(1)),
		"generation":         publishBody(revision, "2.0.0", "second", nil, s.toPortal(2), s.toGateway(1)),
		"fewer destinations": publishBody(revision, "2.0.0", "second", nil, s.toPortal(1)),
		"other destinations": publishBody(revision, "2.0.0", "second", nil, s.toPortal(1), destination{"GATEWAY_ROUTE", last(s.target), 0}),
	}
	for what, changed := range conflicts {
		got := s.publish("publisher", "second", changed)
		if got.status != http.StatusConflict || got.code() != "IDEMPOTENCY_CONFLICT" || s.written() != before {
			t.Errorf("the key with other %s: %d %v", what, got.status, got.body)
		}
	}
	for what, invalid := range map[string]string{
		"the same target twice":   publishBody(revision, "4.0.0", "", nil, s.toPortal(1), s.toPortal(1)),
		"two targets of one kind": publishBody(revision, "4.0.0", "", nil, s.toPortal(1), destination{"PORTAL", last(s.target), 0}),
		"an untrimmed reason":     publishBody(revision, "4.0.0", " why ", nil, s.toPortal(3)),
	} {
		got := s.publish("publisher", "invalid", invalid)
		if got.status != http.StatusUnprocessableEntity || got.code() != "REQUEST_UNPROCESSABLE" || s.written() != before {
			t.Errorf("%s: %d %v", what, got.status, got.body)
		}
	}
}

func (s *publishFixture) together(first, second func() answer) (a, b answer) {
	s.t.Helper()
	start := make(chan struct{})
	var calls sync.WaitGroup
	calls.Go(func() { <-start; a = first() })
	calls.Go(func() { <-start; b = second() })
	close(start)
	calls.Wait()
	return a, b
}

func TestTheSamePublishSentTwiceAtOnceAnswersBothWithOneResult(t *testing.T) {
	s := publishFor(t)
	for i := range 8 {
		revision := s.imported(wanbVersion(i + 2))
		body := publishBody(revision, fmt.Sprintf("%d.0.0", i+2), "", nil, s.toPortal(int64(i)), s.toGateway(int64(i)))
		key := fmt.Sprintf("twice-%d", i)
		before := s.written()
		send := func() answer { return s.publish("publisher", key, body) }
		a, b := s.together(send, send)
		s.require(a, http.StatusOK, "")
		s.require(b, http.StatusOK, "")
		if !reflect.DeepEqual(a.body, b.body) {
			t.Fatalf("round %d: %v and %v", i, a.body, b.body)
		}
		now := s.written()
		if now.releases != before.releases+1 || now.operations != before.operations+2 || now.checks != before.checks+1 {
			t.Fatalf("round %d: written %+v after %+v", i, now, before)
		}
	}
}

func TestOfTwoPublishesAtOnceOneWins(t *testing.T) {
	s := publishFor(t)
	generation := int64(0)
	for i := range 12 {
		one, other := s.imported(wanbVersion(2*i+2)), s.imported(wanbVersion(2*i+3))
		before := s.written()
		versions := [2]string{fmt.Sprintf("%d.0.0", 2*i+2), fmt.Sprintf("%d.0.0", 2*i+3)}
		if i%3 == 2 {
			// Two publishes under one version.
			versions[1] = versions[0]
		}
		a, b := s.together(
			func() answer {
				return s.publish("publisher", fmt.Sprintf("a-%d", i),
					publishBody(one, versions[0], "", nil, s.toPortal(generation), s.toGateway(generation)))
			},
			func() answer {
				return s.publish("publisher", fmt.Sprintf("b-%d", i),
					publishBody(other, versions[1], "", nil, s.toGateway(generation), s.toPortal(generation)))
			})
		if a.status != http.StatusOK {
			a, b = b, a
		}
		s.require(a, http.StatusOK, "")
		lost := b.status == http.StatusPreconditionFailed && b.code() == "PRECONDITION_FAILED" ||
			b.status == http.StatusConflict && (b.code() == "RELEASE_VERSION_CONFLICT" || b.code() == "COMPATIBILITY_BASELINE_AMBIGUOUS")
		now := s.written()
		if !lost || now.releases != before.releases+1 || now.operations != before.operations+2 {
			t.Fatalf("round %d: the loser %d %v, written %+v after %+v\n%s", i, b.status, b.body, now, before, s.log.String())
		}
		generation++
	}
	if strings.Contains(s.log.String(), "deadlock") {
		t.Fatalf("a deadlock:\n%s", s.log.String())
	}
}

func TestAPublishMakesANewCheckWhereTheOldOneIsStale(t *testing.T) {
	s := publishFor(t)
	// The check of the fixture's revision becomes one of older tools.
	if _, err := s.owner.Exec(t.Context(), `ALTER TABLE policyreview.check_run DISABLE TRIGGER USER;
UPDATE policyreview.check_run SET tool_manifest = tool_manifest || ' '::bytea,
    tool_digest = 'sha256:' || encode(sha256(tool_manifest || ' '::bytea), 'hex');
ALTER TABLE policyreview.check_run ENABLE TRIGGER USER`); err != nil {
		t.Fatal(err)
	}
	before := s.written()
	got := s.publish("publisher", "stale", publishBody(s.revision, "1.0.1", "", nil, s.toPortal(0)))
	s.require(got, http.StatusOK, "")
	if check := got.body["check_run"].(map[string]any)["check_run_id"]; check == s.check || s.written().checks != before.checks+1 {
		t.Fatalf("the publish rests on %v, %+v", check, s.written())
	}
}

func TestAPublishComparesWithWhatTheDestinationsServedLast(t *testing.T) {
	s := publishFor(t)
	// The portal serves the first revision and the gateway nothing.
	s.require(s.publish("publisher", "portal", publishBody(s.revision, "1.0.0", "", nil, s.toPortal(0))), http.StatusOK, "")
	second := s.imported(wanbVersion(2))
	got := s.publish("publisher", "both", publishBody(second, "2.0.0", "", nil, s.toPortal(1), s.toGateway(0)))
	s.require(got, http.StatusOK, "")
	baseline := func(got answer) any {
		comparison, _ := got.body["check_run"].(map[string]any)["compatibility"].(map[string]any)
		if comparison == nil {
			return nil
		}
		return comparison["baseline"].(map[string]any)["revision_id"]
	}
	if baseline(got) != s.revision {
		t.Fatalf("compared with %v, want %s", baseline(got), s.revision)
	}
	// The gateway moves on by itself: the destinations serve different
	// revisions.
	third := s.imported(wanbVersion(3))
	s.require(s.publish("publisher", "gateway", publishBody(third, "3.0.0", "", nil, s.toGateway(1))), http.StatusOK, "")
	fourth := s.imported(wanbVersion(4))
	before := s.written()
	s.require(s.publish("publisher", "ambiguous", publishBody(fourth, "4.0.0", "", nil, s.toPortal(2), s.toGateway(2))),
		http.StatusConflict, "COMPATIBILITY_BASELINE_AMBIGUOUS")
	if s.written() != before {
		t.Fatalf("written %+v after %+v", s.written(), before)
	}
	// Publishing what one destination serves needs the baseline of the
	// other alone.
	caught := s.publish("publisher", "catch-up", publishBody(third, "3.0.0", "", nil, s.toPortal(2)))
	s.require(caught, http.StatusOK, "")
	if baseline(caught) != second {
		t.Fatalf("compared with %v, want %s", baseline(caught), second)
	}
}

func TestAPublishNeedsBothAnAuthorAndAPublisher(t *testing.T) {
	s := publishFor(t)
	s.join(s.product, s.workspace, "owner", "releaser", "internal_publisher")
	revision := s.imported(wanbVersion(2))
	before := s.written()
	body := publishBody(revision, "2.0.0", "", nil, s.toPortal(0), s.toGateway(0))
	for i, c := range []struct{ caller, action string }{
		{"author", "publication.activate"}, {"releaser", "revision.check"},
	} {
		s.require(s.publish(c.caller, fmt.Sprintf("role-%d", i), body), http.StatusForbidden, "FORBIDDEN")
		if got := s.refusals(c.action); got != 1 || s.written() != before {
			t.Fatalf("%s: %d refusals of %s, written %+v after %+v", c.caller, got, c.action, s.written(), before)
		}
	}
}

func TestAPublishItsCheckStopsNamesTheCheck(t *testing.T) {
	s := publishFor(t)
	outside := s.imported(strings.Replace(wanbSource, "/providers/wanbexpress/v1/whoami", "/whoami", 1))
	undeclared := s.imported(strings.Replace(wanbSource,
		"x-idp-provider-auth: {auth_scheme: API_KEY, credential_in: header, credential_name: Authorization, scheme_prefix: Hc-OweDeveloper}\n", "", 1))
	for _, c := range []struct{ revision, code string }{{outside, "RELEASE_BLOCKED"}, {undeclared, "WAIVER_REQUIRED"}} {
		before := s.written()
		got := s.publish("publisher", c.code, publishBody(c.revision, "9.0.0", "", nil, s.toPortal(0)))
		s.require(got, http.StatusConflict, c.code)
		now := s.written()
		if now.checks != before.checks+1 || now.releases != before.releases || now.operations != before.operations {
			t.Fatalf("%s: written %+v after %+v", c.code, now, before)
		}
		s.require(s.call(http.MethodGet, s.revisions+"/"+c.revision+"/check-runs/"+got.id("check_run_id"), "author", ""), http.StatusOK, "")
	}
	waivers := []waiver{{"F04-GOV-031", "the binding is settled with the gateway owner"}}
	body := publishBody(undeclared, "9.0.0", "", waivers, s.toPortal(0))
	first := s.publish("publisher", "WAIVER_REQUIRED", body)
	s.require(first, http.StatusOK, "")
	again := s.publish("publisher", "WAIVER_REQUIRED", body)
	if again.status != http.StatusOK || !reflect.DeepEqual(again.body, first.body) {
		t.Fatalf("the retry with waivers: %d %v", again.status, again.body)
	}
}

// holdGateway locks the gateway route target, which a publish to it waits
// for after it has changed the portal slot.
func (s *publishFixture) holdGateway() (release func()) {
	s.t.Helper()
	holding, err := pgtest.Connect(s.t, s.database.Migrator).Begin(s.t.Context())
	if err != nil {
		s.t.Fatal(err)
	}
	if _, err := holding.Exec(s.t.Context(), `SELECT 1 FROM publication.target WHERE target_id = $1 FOR UPDATE`, last(s.target)); err != nil {
		s.t.Fatal(err)
	}
	return func() {
		s.t.Helper()
		if err := holding.Rollback(s.t.Context()); err != nil {
			s.t.Fatal(err)
		}
	}
}

func TestAPublishGoesOnWhenItsCallerGoesAway(t *testing.T) {
	s := publishFor(t)
	revision := s.imported(wanbVersion(2))
	body := publishBody(revision, "2.0.0", "", nil, s.toPortal(0), s.toGateway(0))
	release := s.holdGateway()
	ctx, leave := context.WithCancel(t.Context())
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, s.server.URL+s.asset+"/publish", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+s.token("publisher"))
	request.Header.Set("Idempotency-Key", "gone")
	gone := make(chan error, 1)
	go func() {
		response, err := http.DefaultClient.Do(request)
		if err == nil {
			_ = response.Body.Close()
		}
		gone <- err
	}()
	s.waiting(1)
	leave()
	if <-gone == nil {
		t.Fatal("the caller stayed")
	}
	// The server notices that the caller left while the publish waits.
	time.Sleep(200 * time.Millisecond)
	release()
	deadline := time.Now().Add(15 * time.Second)
	for s.count("publication.operation") != 2 {
		if time.Now().After(deadline) {
			t.Fatalf("the publish did not end: %+v\n%s", s.written(), s.log.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestAPublishThatRunsOutOfTimeLeavesNothingHalfDone(t *testing.T) {
	limit := publishTimeLimit
	publishTimeLimit = 3 * time.Second
	t.Cleanup(func() { publishTimeLimit = limit })
	s := publishFor(t)
	revision := s.imported(wanbVersion(2))
	body := publishBody(revision, "2.0.0", "", nil, s.toPortal(0), s.toGateway(0))
	before := s.written()
	release := s.holdGateway()
	s.require(s.publish("publisher", "slow", body), http.StatusServiceUnavailable, "OUTCOME_UNCERTAIN")
	release()
	now := s.written()
	now.checks = before.checks
	if now != before {
		t.Fatalf("written %+v after %+v", now, before)
	}
	s.require(s.publish("publisher", "slow", body), http.StatusOK, "")
}
