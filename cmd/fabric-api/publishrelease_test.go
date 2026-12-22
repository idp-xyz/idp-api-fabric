package main

import (
	"fmt"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func releaseBody(reason string, destinations ...destination) string {
	listed := []map[string]any{}
	for _, d := range destinations {
		listed = append(listed, map[string]any{"kind": d.kind, "target_id": d.target, "expected_generation": d.generation})
	}
	body := map[string]any{"destinations": listed}
	if reason != "" {
		body["reason"] = reason
	}
	return jsonBody(body)
}

func (s *publishFixture) publishRelease(caller, release, key, body string) answer {
	s.t.Helper()
	return s.callWithHeaders(http.MethodPost, s.asset+"/releases/"+release+"/publish", s.token(caller), body, http.Header{"Idempotency-Key": {key}})
}

// actions are what a publish answered to have done, in the order asked.
func actions(got answer) []string {
	var done []string
	listed, _ := got.body["destinations"].([]any)
	for _, item := range listed {
		done = append(done, fmt.Sprint(item.(map[string]any)["operation"].(map[string]any)["action"]))
	}
	return done
}

func (s *publishFixture) serves(slot, release string, generation int) {
	s.t.Helper()
	read := s.call(http.MethodGet, slot, "publisher", "")
	if read.body["active_release_id"] != release || read.body["generation"] != float64(generation) {
		s.t.Fatalf("%s serves %v, want %s at generation %d", slot, read.body, release, generation)
	}
}

func TestAReleaseIsPromotedAndRolledBack(t *testing.T) {
	s := publishFor(t)
	old := s.release
	does := func(got answer, want ...string) {
		t.Helper()
		s.require(got, http.StatusOK, "")
		if got.header.Get("Cache-Control") != "no-store" || got.body["check_run"] != nil || !slices.Equal(actions(got), want) {
			t.Fatalf("did %v, want %v: %v", actions(got), want, got.body)
		}
	}

	// A release the destinations never served is activated on both.
	before := s.written()
	first := releaseBody("", s.toGateway(0), s.toPortal(0))
	got := s.publishRelease("publisher", old, "first", first)
	does(got, "ACTIVATE", "ACTIVATE")
	if release := got.body["release"].(map[string]any); release["release_id"] != old || release["version"] != "1.0.0" {
		t.Fatalf("the release: %v", release)
	}
	want := before
	want.slots, want.operations, want.submissions = 2, 2, before.submissions+len(wanbRoutes)
	if now := s.written(); now != want {
		t.Fatalf("written %+v, want %+v: nothing is checked or prepared", now, want)
	}
	s.serves(s.slot, old, 1)
	s.serves(s.portalSlot, old, 1)

	// The same request is answered again; another under its key is not.
	replay := s.publishRelease("publisher", old, "first", first)
	s.require(replay, http.StatusOK, "")
	if !reflect.DeepEqual(replay.body, got.body) || s.written() != want {
		t.Fatalf("the retry: %v, written %+v", replay.body, s.written())
	}
	s.require(s.publishRelease("publisher", old, "first", releaseBody("why", s.toGateway(0), s.toPortal(0))),
		http.StatusConflict, "IDEMPOTENCY_CONFLICT")
	s.require(s.publishRelease("publisher", old, "first", releaseBody("", s.toPortal(1))), http.StatusConflict, "IDEMPOTENCY_CONFLICT")
	s.require(s.publishRelease("publisher", old, "again", releaseBody("", s.toPortal(1))), http.StatusConflict, "RELEASE_ALREADY_ACTIVE")
	s.takeEffect(1, 2)

	// A newer release goes to the portal and is promoted to the gateway.
	revision := s.imported(wanbVersion(2))
	published := s.publish("publisher", "second", publishBody(revision, "2.0.0", "", nil, s.toPortal(1)))
	s.require(published, http.StatusOK, "")
	newer := published.body["release"].(map[string]any)["release_id"].(string)
	does(s.publishRelease("publisher", newer, "promote", releaseBody("", s.toGateway(1))), "ACTIVATE")
	s.serves(s.slot, newer, 2)
	s.takeEffect(1, 2)

	// The older one is returned to only with a reason, on both or on neither.
	before = s.written()
	s.needsReason(s.publishRelease("publisher", old, "back", releaseBody("", s.toPortal(2), s.toGateway(2))),
		"is being returned to it")
	s.require(s.publishRelease("publisher", old, "stale", releaseBody("broken", s.toPortal(2), s.toGateway(1))),
		http.StatusPreconditionFailed, "PRECONDITION_FAILED")
	if s.written() != before {
		t.Fatalf("a refused rollback wrote %+v beyond %+v", s.written(), before)
	}
	s.serves(s.portalSlot, newer, 2)
	back := releaseBody("broken", s.toPortal(2), s.toGateway(2))
	rolled := s.publishRelease("publisher", old, "back", back)
	does(rolled, "RESTORE", "RESTORE")
	s.serves(s.slot, old, 3)
	s.serves(s.portalSlot, old, 3)
	if now := s.written(); now.submissions != before.submissions+len(wanbRoutes) {
		t.Fatalf("queued %d routes", now.submissions-before.submissions)
	}
	s.takeEffect(1, 2)

	// Forward again is a return too: the gateway served the newer release
	// before, and last served the old one.
	s.needsReason(s.publishRelease("publisher", newer, "forward", releaseBody("", s.toGateway(3))), "is being returned to it")
	does(s.publishRelease("publisher", newer, "forward", releaseBody("fixed", s.toGateway(3))), "RESTORE")

	// A retry still answers with what it did, after the slots moved on.
	replay = s.publishRelease("publisher", old, "back", back)
	s.require(replay, http.StatusOK, "")
	if !reflect.DeepEqual(operationIDs(replay), operationIDs(rolled)) {
		t.Fatalf("the retry of the rollback: %v", replay.body)
	}

	// What a withdrawn slot served last is activated again without a reason.
	s.require(s.change(s.portalSlot, "publisher", "WITHDRAW", 3, "", "maintenance", "down"), http.StatusOK, "")
	does(s.publishRelease("publisher", old, "up", releaseBody("", s.toPortal(4))), "ACTIVATE")
	s.serves(s.portalSlot, old, 5)
}

func TestOnlyAPublisherPublishesAReleaseAndEveryAdmissionHolds(t *testing.T) {
	s := publishFor(t)
	s.require(s.securityRole("guard", "security_admin", "owner"), http.StatusCreated, "")
	both := releaseBody("", s.toPortal(0), s.toGateway(0))
	before := s.written()
	nothing := func(got answer, status int, code string) {
		t.Helper()
		s.require(got, status, code)
		if now := s.written(); now != before {
			t.Fatalf("written %+v, want nothing beyond %+v", now, before)
		}
	}
	for _, caller := range []string{"author", "owner", "guard"} {
		nothing(s.publishRelease(caller, s.release, "not-"+caller, both), http.StatusForbidden, "FORBIDDEN")
	}
	nothing(s.publishRelease("stranger", s.release, "stranger", both), http.StatusNotFound, "PRODUCT_NOT_FOUND")
	nothing(s.publishRelease("publisher", s.product, "no-release", both), http.StatusNotFound, "RELEASE_NOT_FOUND")
	nothing(s.publishRelease("publisher", s.release, "", both), http.StatusBadRequest, "REQUEST_INVALID")
	nothing(s.publishRelease("publisher", s.release, "none", releaseBody("")), http.StatusBadRequest, "REQUEST_INVALID")
	nothing(s.publishRelease("publisher", s.release, "twice", releaseBody("", s.toPortal(0), s.toPortal(0))),
		http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE")

	if _, err := s.owner.Exec(t.Context(), `UPDATE publication.gateway_state SET pause = 'GENERATION_CONFLICT'`); err != nil {
		t.Fatal(err)
	}
	nothing(s.publishRelease("publisher", s.release, "paused", both), http.StatusConflict, "GATEWAY_TARGET_PAUSED")
	if _, err := s.owner.Exec(t.Context(), `UPDATE publication.gateway_state SET pause = NULL`); err != nil {
		t.Fatal(err)
	}
	blocks := "/v1/products/" + s.product + "/publication-targets/" + last(s.target) + "/access-blocks"
	s.require(s.call(http.MethodPost, blocks, "guard", jsonBody(map[string]string{"api_asset_id": last(s.asset), "reason": "incident"})),
		http.StatusCreated, "")
	refused := s.refusals("publication.activate")
	nothing(s.publishRelease("publisher", s.release, "blocked", both), http.StatusConflict, "PUBLICATION_BLOCKED")
	if got := s.refusals("publication.activate") - refused; got != 1 {
		t.Fatalf("%d refusals of the publication on record, want one", got)
	}
}

// needsReason says the publication is refused for want of a reason, and what
// the refusal tells the caller.
func (s *publishFixture) needsReason(got answer, detail string) {
	s.t.Helper()
	s.require(got, http.StatusConflict, "PUBLISH_REASON_REQUIRED")
	if told, _ := got.body["detail"].(string); !strings.Contains(told, detail) {
		s.t.Fatalf("the refusal says %q, want %q in it", told, detail)
	}
}

// production is a second internal portal target and the slot of the asset on
// it.
func (s *publishFixture) production() (slot string, at func(generation int64) destination) {
	s.t.Helper()
	target, _ := s.releaseFixture.target([2]string{"internal", "production"}, "production")
	return target + "/assets/" + last(s.asset), func(generation int64) destination {
		return destination{"PORTAL", last(target), generation}
	}
}

func (s *publishFixture) publishedAs(source, version string, destinations ...destination) string {
	s.t.Helper()
	got := s.publish("publisher", "release-"+version, publishBody(s.imported(source), version, "", nil, destinations...))
	s.require(got, http.StatusOK, "")
	return got.body["release"].(map[string]any)["release_id"].(string)
}

// The sandbox takes 1.1 and 1.2 while production keeps 1.0. The check of 1.2
// compared it with 1.1, so putting it on production compares it with 1.0
// there, and a compatible change takes no reason. A publisher who is no
// author does it, and the operation of a single slot stays as strict as it
// was.
func TestAReleaseIsPromotedOverOneItsCheckDidNotCompareWith(t *testing.T) {
	s := publishFor(t)
	s.join(s.product, s.workspace, "owner", "only-publisher", "internal_publisher")
	slot, production := s.production()
	s.require(s.publishRelease("only-publisher", s.release, "prod", releaseBody("", production(0), s.toGateway(0))), http.StatusOK, "")
	s.takeEffect(1, 2)
	s.publishedAs(wanbVersion(2), "1.1.0", s.toPortal(0))
	newest := s.publishedAs(wanbVersion(3), "1.2.0", s.toPortal(1))

	s.require(s.change(slot, "only-publisher", "ACTIVATE", 1, newest, "a reason", "single"),
		http.StatusConflict, "COMPATIBILITY_BASELINE_MISMATCH")
	s.require(s.change(s.slot, "only-publisher", "ACTIVATE", 1, newest, "a reason", "single-gateway"),
		http.StatusConflict, "COMPATIBILITY_BASELINE_MISMATCH")

	body := releaseBody("", production(1), s.toGateway(1))
	got := s.publishRelease("only-publisher", newest, "promote", body)
	s.require(got, http.StatusOK, "")
	if !slices.Equal(actions(got), []string{"ACTIVATE", "ACTIVATE"}) {
		t.Fatalf("did %v", got.body)
	}
	s.serves(slot, newest, 2)
	s.serves(s.slot, newest, 2)
	replay := s.publishRelease("only-publisher", newest, "promote", body)
	s.require(replay, http.StatusOK, "")
	if !reflect.DeepEqual(replay.body, got.body) {
		t.Fatalf("the retry: %v", replay.body)
	}
}

// Production serves a contract with a path the older release has not, so
// putting that release on it breaks: it takes a reason, which the operation
// keeps. Where one destination of two needs it, neither changes.
func TestAnIncompatibleActivationTakesAReason(t *testing.T) {
	s := publishFor(t)
	slot, production := s.production()
	wider := strings.Replace(wanbVersion(2), "components:", "  /providers/wanbexpress/v1/extra:\n    get:\n      operationId: extra.get\n      responses:\n        '200': {description: OK}\ncomponents:", 1)
	served := s.publishedAs(wider, "2.0.0", s.toGateway(0))
	s.takeEffect(1, 2)

	before := s.written()
	both := releaseBody("", production(0), s.toGateway(1))
	s.needsReason(s.publishRelease("publisher", s.release, "break", both), "classified BREAKING")
	if s.written() != before {
		t.Fatalf("a refused publication wrote %+v beyond %+v", s.written(), before)
	}
	s.serves(s.slot, served, 1)

	got := s.publishRelease("publisher", s.release, "break", releaseBody("the path was a mistake", production(0), s.toGateway(1)))
	s.require(got, http.StatusOK, "")
	for _, destination := range got.body["destinations"].([]any) {
		operation := destination.(map[string]any)["operation"].(map[string]any)
		if operation["action"] != "ACTIVATE" || operation["reason"] != "the path was a mistake" {
			t.Fatalf("the operation: %v", operation)
		}
	}
	s.serves(slot, s.release, 1)
	s.serves(s.slot, s.release, 2)
}

func TestTheSameReleasePublicationSentTwiceAtOnceAnswersBoth(t *testing.T) {
	s := publishFor(t)
	s.require(s.publishRelease("publisher", s.release, "seed", releaseBody("", s.toPortal(0))), http.StatusOK, "")
	revision := s.imported(wanbVersion(2))
	published := s.publish("publisher", "second", publishBody(revision, "2.0.0", "", nil, s.toPortal(1)))
	s.require(published, http.StatusOK, "")
	releases := []string{s.release, published.body["release"].(map[string]any)["release_id"].(string)}
	// The portal slot goes back and forth between the two releases.
	for i := range 8 {
		body := releaseBody("back and forth", s.toPortal(int64(i+2)), s.toGateway(int64(i)))
		send := func() answer { return s.publishRelease("publisher", releases[i%2], fmt.Sprintf("twice-%d", i), body) }
		a, b := s.together(send, send)
		s.require(a, http.StatusOK, "")
		s.require(b, http.StatusOK, "")
		if !reflect.DeepEqual(a.body, b.body) {
			t.Fatalf("round %d: %v and %v", i, a.body, b.body)
		}
		s.takeEffect(1, 2)
	}
	if now := s.written(); now.operations != 2+16 {
		t.Fatalf("%d operations", now.operations)
	}
}
