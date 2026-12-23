package main

import (
	"fmt"
	"net/http"
	"slices"
	"sync"
	"testing"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/platform/db/pgtest"
)

// care sends a change of the asset made from the version the asset is at now,
// as the owner of the product reads it.
func (s *releaseFixture) care(method, path, actor, body string) answer {
	s.t.Helper()
	asset, _, _ := cutLifecycle(path)
	read := s.call(http.MethodGet, asset, "owner", "")
	s.require(read, http.StatusOK, "")
	return s.from(method, path, actor, body, read.header.Get("ETag"))
}

func cutLifecycle(path string) (string, bool, bool) {
	const suffix = "/lifecycle"
	if len(path) > len(suffix) && path[len(path)-len(suffix):] == suffix {
		return path[:len(path)-len(suffix)], true, true
	}
	return path, false, false
}

func (s *releaseFixture) from(method, path, actor, body, etag string) answer {
	s.t.Helper()
	headers := http.Header{}
	if etag != "" {
		headers.Set("If-Match", etag)
	}
	return s.callWithHeaders(method, path, s.token(actor), body, headers)
}

func (s *releaseFixture) move(asset, actor, lifecycle string, more map[string]string) answer {
	s.t.Helper()
	body := map[string]string{"lifecycle": lifecycle}
	for k, v := range more {
		body[k] = v
	}
	return s.care(http.MethodPost, asset+"/lifecycle", actor, jsonBody(body))
}

var because = map[string]string{"reason": "Replaced by the new API"}

func (s *releaseFixture) registerAsset(key string) string {
	s.t.Helper()
	created := s.call(http.MethodPost, "/v1/products/"+s.product+"/assets", "maintainer",
		assetRegistration(s.workspace, key, "API "+key, "HTTP"))
	s.require(created, http.StatusCreated, "")
	return created.header.Get("Location")
}

// careList is a page of a list that may say more than its items, as the board
// does.
func (s *releaseFixture) careList(path, actor string) (items []map[string]any, next string) {
	s.t.Helper()
	got := s.call(http.MethodGet, path, actor, "")
	s.require(got, http.StatusOK, "")
	listed, _ := got.body["items"].([]any)
	for _, item := range listed {
		items = append(items, item.(map[string]any))
	}
	next, _ = got.body["next_page_token"].(string)
	return items, next
}

func (s *releaseFixture) listedKeys(path, actor string) []string {
	s.t.Helper()
	items, _ := s.careList(path, actor)
	keys := []string{}
	for _, item := range items {
		if asset, ok := item["asset"].(map[string]any); ok {
			item = asset
		}
		if key, ok := item["asset_key"].(string); ok {
			keys = append(keys, key)
		} else {
			keys = append(keys, fmt.Sprint(item["api_asset_id"]))
		}
	}
	return keys
}

func TestAnAssetIsDescribedByWhoeverCaresForIt(t *testing.T) {
	s := publicationFor(t)
	principal := func(subject string) map[string]string {
		return map[string]string{"issuer": s.issuer.URL(), "subject": subject}
	}
	read := s.call(http.MethodGet, s.asset, "author", "")
	s.require(read, http.StatusOK, "")
	etag := read.header.Get("ETag")
	if etag != `"1"` || read.body["version"] != float64(1) || read.body["created_by"].(map[string]any)["subject"] != "maintainer" {
		t.Fatalf("a new asset reads %v %v", etag, read.body)
	}
	change := jsonBody(map[string]any{
		"display_name": "Shipping", "domain_key": "logistics", "responsible": principal("author"), "contact": "企业微信群：物流接口",
	})
	s.require(s.from(http.MethodPatch, s.asset, "maintainer", change, ""), http.StatusPreconditionRequired, "PRECONDITION_REQUIRED")
	for actor, want := range map[string]int{"author": http.StatusForbidden, "publisher": http.StatusForbidden, "stranger": http.StatusNotFound, "platform-admin": http.StatusNotFound} {
		if got := s.from(http.MethodPatch, s.asset, actor, change, etag); got.status != want {
			t.Errorf("%s changes the asset: %d %v, want %d", actor, got.status, got.body, want)
		}
	}
	changed := s.from(http.MethodPatch, s.asset, "maintainer", change, etag)
	s.require(changed, http.StatusOK, "")
	if changed.header.Get("ETag") != `"2"` || changed.body["display_name"] != "Shipping" || changed.body["domain_key"] != "logistics" ||
		changed.body["contact"] != "企业微信群：物流接口" || changed.body["responsible"].(map[string]any)["subject"] != "author" ||
		changed.body["asset_key"] != "shipping-api" {
		t.Fatalf("changed asset %v %v", changed.header, changed.body)
	}
	s.require(s.from(http.MethodPatch, s.asset, "maintainer", change, etag), http.StatusPreconditionFailed, "PRECONDITION_FAILED")
	again := s.from(http.MethodPatch, s.asset, "maintainer", change, `"2"`)
	if again.status != http.StatusOK || again.header.Get("ETag") != `"2"` {
		t.Fatalf("a change to what the asset says: %d %v", again.status, again.header)
	}
	s.require(s.from(http.MethodPatch, s.asset, "owner",
		jsonBody(map[string]any{"display_name": "Shipping", "domain_key": "logistics", "responsible": principal("stranger")}), `"2"`),
		http.StatusUnprocessableEntity, "ASSET_RESPONSIBLE_NOT_MEMBER")
	// The owner clears the responsible person and the contact.
	cleared := s.from(http.MethodPatch, s.asset, "owner", jsonBody(map[string]any{"display_name": "Shipping", "domain_key": "logistics"}), `"2"`)
	s.require(cleared, http.StatusOK, "")
	if cleared.body["responsible"] != nil || cleared.body["contact"] != nil {
		t.Fatalf("cleared asset %v", cleared.body)
	}
	registered := s.call(http.MethodPost, "/v1/products/"+s.product+"/assets", "maintainer", jsonBody(map[string]any{
		"workspace_id": s.workspace, "asset_key": "quotes", "display_name": "Quotes", "domain_key": "shipping", "api_kind": "HTTP",
		"responsible": principal("author"), "contact": "#quotes",
	}))
	s.require(registered, http.StatusCreated, "")
	if registered.body["contact"] != "#quotes" || registered.body["responsible"].(map[string]any)["subject"] != "author" {
		t.Fatalf("registered with a responsible person: %v", registered.body)
	}
	s.require(s.call(http.MethodPost, "/v1/products/"+s.product+"/assets", "maintainer", jsonBody(map[string]any{
		"workspace_id": s.workspace, "asset_key": "others", "display_name": "Others", "domain_key": "shipping", "api_kind": "HTTP",
		"responsible": principal("stranger"),
	})), http.StatusUnprocessableEntity, "ASSET_RESPONSIBLE_NOT_MEMBER")

	for rule, want := range map[string]int{"AC-12": 1, "AC-65": 1} {
		if got := s.recorded(func(row audited) bool {
			return row.Action == "asset.update" && row.Outcome == "SUCCEEDED" && row.Rule == rule
		}); len(got) != want {
			t.Errorf("audit records of an update under %s: %v", rule, got)
		}
	}
	if got := s.recorded(func(row audited) bool { return row.Action == "asset.update" && row.Outcome == "DENIED" }); len(got) != 4 {
		t.Errorf("refused updates on record: %v", got)
	}
	var events int
	if err := s.owner.QueryRow(t.Context(), `SELECT count(*) FROM bento.outbox WHERE event_type = 'fabric.apicatalog.asset.updated'`).Scan(&events); err != nil || events != 2 {
		t.Fatalf("update events %d, %v", events, err)
	}
	for _, statement := range []string{
		`UPDATE apicatalog.api_asset SET asset_key = 'other', aggregate_version = aggregate_version + 1`,
		`UPDATE apicatalog.api_asset SET display_name = 'No version'`,
	} {
		if _, err := s.owner.Exec(t.Context(), statement); err == nil {
			t.Errorf("the table allowed %s", statement)
		}
	}
}

func TestADeprecatedAssetIsServedAndARetiredOneTakesNoWork(t *testing.T) {
	s := publicationFor(t)
	replacement := s.registerAsset("shipping-next")
	revision, check, release := s.released(revisionSource, "", "1.0.0")
	portal, _ := s.target([2]string{"internal", "sandbox"}, "engineering")
	slot := assetSlot(portal, s.asset)
	s.require(s.change(slot, "publisher", "ACTIVATE", 0, release, "", "activate-1"), http.StatusOK, "")

	s.require(s.move(s.asset, "maintainer", "DEPRECATED", nil), http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE")
	s.require(s.move(s.asset, "author", "DEPRECATED", because), http.StatusForbidden, "FORBIDDEN")
	s.require(s.move(s.asset, "maintainer", "DEPRECATED", map[string]string{"reason": "x", "sunset_date": "2020-01-01"}),
		http.StatusUnprocessableEntity, "ASSET_SUNSET_PAST")
	s.require(s.move(s.asset, "maintainer", "DEPRECATED", map[string]string{"reason": "x", "replacement_api_asset_id": last(s.asset)}),
		http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE")
	s.require(s.move(s.asset, "maintainer", "DEPRECATED", map[string]string{"reason": "x", "replacement_api_asset_id": s.product}),
		http.StatusUnprocessableEntity, "ASSET_REPLACEMENT_INVALID")
	today := time.Now().UTC().Format(time.DateOnly)
	deprecated := s.move(s.asset, "maintainer", "DEPRECATED",
		map[string]string{"reason": "Use the next one", "sunset_date": today, "replacement_api_asset_id": last(replacement)})
	s.require(deprecated, http.StatusOK, "")
	detail := deprecated.body["lifecycle_detail"].(map[string]any)
	if deprecated.body["lifecycle"] != "DEPRECATED" || detail["reason"] != "Use the next one" || detail["sunset_date"] != today ||
		detail["replacement_api_asset_id"] != last(replacement) || detail["changed_by"].(map[string]any)["subject"] != "maintainer" {
		t.Fatalf("deprecated asset %v", deprecated.body)
	}
	s.requireArtifact(slot, s.call(http.MethodGet, s.asset+"/releases/"+release, "author", "").id("artifact_digest"), revisionSource)
	s.require(s.move(s.asset, "maintainer", "EXPERIMENTAL", nil), http.StatusConflict, "ASSET_LIFECYCLE_TRANSITION")
	// The same deprecation again is no change; another reason is one.
	said := map[string]string{"reason": "Use the next one", "sunset_date": today, "replacement_api_asset_id": last(replacement)}
	same := s.move(s.asset, "maintainer", "DEPRECATED", said)
	s.require(same, http.StatusOK, "")
	said["reason"] = "Use the next one by Friday"
	reworded := s.move(s.asset, "maintainer", "DEPRECATED", said)
	s.require(reworded, http.StatusOK, "")
	if same.header.Get("ETag") != deprecated.header.Get("ETag") || reworded.header.Get("ETag") == same.header.Get("ETag") ||
		reworded.body["lifecycle_detail"].(map[string]any)["reason"] != said["reason"] {
		t.Fatalf("said again %v %v, reworded %v %v", same.header, same.body, reworded.header, reworded.body)
	}
	if got := s.recorded(func(row audited) bool {
		return row.Action == "asset.lifecycle" && row.Outcome == "SUCCEEDED" && row.ResourceID == last(s.asset)
	}); occurrences(got) != 2 {
		t.Errorf("records of the deprecation and its rewording: %v", got)
	}
	s.require(s.move(replacement, "maintainer", "DEPRECATED", map[string]string{"reason": "x", "replacement_api_asset_id": last(s.asset)}), http.StatusOK, "")
	s.require(s.move(replacement, "maintainer", "STABLE", nil), http.StatusOK, "")

	inEffect := s.move(s.asset, "maintainer", "RETIRED", because)
	s.require(inEffect, http.StatusConflict, "ASSET_IN_EFFECT")
	// Confirming gateway routes says nothing of documentation.
	s.require(s.retireWithRoutesRemoved(s.asset), http.StatusConflict, "ASSET_IN_EFFECT")
	serving := inEffect.body["active_destinations"].([]any)
	if len(serving) != 1 || serving[0].(map[string]any)["portal_key"] != "engineering" || serving[0].(map[string]any)["kind"] != "PORTAL" ||
		serving[0].(map[string]any)["release_id"] != release {
		t.Fatalf("where it is in effect: %v", serving)
	}
	s.require(s.change(slot, "publisher", "WITHDRAW", 1, "", "retiring", "withdraw-1"), http.StatusOK, "")
	// With no gateway route to speak of, the confirmation is not recorded.
	retired := s.retireWithRoutesRemoved(s.asset)
	s.require(retired, http.StatusOK, "")
	if _, recorded := retired.body["lifecycle_detail"].(map[string]any)["gateway_routes_removed"]; recorded {
		t.Fatalf("a confirmation of nothing is recorded: %v", retired.body)
	}

	// No new work, by any way there is of making it.
	s.require(s.call(http.MethodPost, s.revisions, "author", uploadRevision("openapi.yaml", checkSource)), http.StatusConflict, "ASSET_RETIRED")
	s.require(s.call(http.MethodPost, s.revisions+"/"+revision+"/check-runs", "author", ""), http.StatusConflict, "ASSET_RETIRED")
	s.require(s.prepare(revision, check, "2.0.0", "publisher"), http.StatusConflict, "ASSET_RETIRED")
	s.require(s.change(slot, "publisher", "RESTORE", 2, release, "back", "restore-1"), http.StatusConflict, "ASSET_RETIRED")
	s.require(s.change(slot, "publisher", "ACTIVATE", 2, release, "", "activate-2"), http.StatusConflict, "ASSET_RETIRED")
	// A publish checks, which takes an author, and publishes.
	s.join(s.product, s.workspace, "owner", "publisher", "internal_author")
	publishing := jsonBody(map[string]any{"revision_id": revision, "version": "3.0.0", "destinations": []map[string]any{
		{"kind": "PORTAL", "target_id": last(portal), "expected_generation": 2}}})
	s.require(s.callWithHeaders(http.MethodPost, s.asset+"/publish", s.token("publisher"), publishing,
		http.Header{"Idempotency-Key": {"publish-1"}}), http.StatusConflict, "ASSET_RETIRED")
	s.require(s.callWithHeaders(http.MethodPost, s.asset+"/releases/"+release+"/publish", s.token("publisher"),
		jsonBody(map[string]any{"reason": "back", "destinations": []map[string]any{
			{"kind": "PORTAL", "target_id": last(portal), "expected_generation": 2}}}),
		http.Header{"Idempotency-Key": {"publish-2"}}), http.StatusConflict, "ASSET_RETIRED")
	// The history is kept, and the same request again answers as before.
	s.require(s.call(http.MethodGet, s.revisions+"/"+revision, "author", ""), http.StatusOK, "")
	s.require(s.change(slot, "publisher", "ACTIVATE", 0, release, "", "activate-1"), http.StatusOK, "")

	base := "/v1/products/" + s.product
	for _, list := range []string{base + "/assets", base + "/release-board"} {
		if keys := s.listedKeys(list, "maintainer"); len(keys) != 1 {
			t.Errorf("%s lists %v, want the one that is in service", list, keys)
		}
		if keys := s.listedKeys(list+"?include_retired=true", "maintainer"); len(keys) != 2 {
			t.Errorf("%s with the retired lists %v", list, keys)
		}
		if keys := s.listedKeys(list+"?include_retired=true&page_size=1", "maintainer"); len(keys) != 1 {
			t.Errorf("%s in pages of one: %v", list, keys)
		}
		if _, next := s.careList(list+"?page_size=1", "maintainer"); next != "" {
			t.Errorf("%s: a page follows that holds only a retired asset", list)
		}
	}
	facts := func(query string) int {
		items, _ := s.careList(base+"/activity"+query, "maintainer")
		return len(items)
	}
	if without, with, named := facts(""), facts("?include_retired=true"), facts("?api_asset_id="+last(s.asset)); without != 0 || with == 0 || named != with {
		t.Errorf("activity: %d without retired, %d with, %d of the asset named", without, with, named)
	}
	s.require(s.call(http.MethodGet, s.asset, "maintainer", ""), http.StatusOK, "")
	s.require(s.move(replacement, "maintainer", "DEPRECATED", map[string]string{"reason": "x", "replacement_api_asset_id": last(s.asset)}),
		http.StatusUnprocessableEntity, "ASSET_REPLACEMENT_INVALID")

	// Restored, it takes work again.
	s.require(s.move(s.asset, "maintainer", "STABLE", nil), http.StatusOK, "")
	s.require(s.change(slot, "publisher", "RESTORE", 2, release, "back", "restore-2"), http.StatusOK, "")
	if got := s.recorded(func(row audited) bool {
		return row.Action == "asset.lifecycle" && row.Outcome == "SUCCEEDED" && row.Rule == "AC-66" && row.ResourceID == last(s.asset)
	}); len(got) == 0 {
		t.Error("no audit record of the lifecycle")
	}
}

// retireWithRoutesRemoved retires an asset, confirming that the gateway no
// longer has its routes.
func (s *releaseFixture) retireWithRoutesRemoved(asset string) answer {
	s.t.Helper()
	return s.care(http.MethodPost, asset+"/lifecycle", "maintainer",
		jsonBody(map[string]any{"lifecycle": "RETIRED", "reason": "gone", "gateway_routes_removed": true}))
}

func TestAnAPIThroughTheGatewayIsRetiredOnTheConfirmationThatItsRoutesAreGone(t *testing.T) {
	s := gatewayFor(t)
	s.require(s.change(s.slot, "publisher", "ACTIVATE", 0, s.release, "", "activate-1"), http.StatusOK, "")
	statuses := func() (lines []string) {
		for _, q := range s.submissions() {
			lines = append(lines, q.status)
		}
		return lines
	}
	asked := s.move(s.asset, "maintainer", "RETIRED", because)
	s.require(asked, http.StatusConflict, "ASSET_IN_EFFECT")
	if serving := asked.body["active_destinations"].([]any); len(serving) != 1 || serving[0].(map[string]any)["kind"] != "GATEWAY_ROUTE" {
		t.Fatalf("where it is in effect: %v", serving)
	}
	// The worker has begun to send the first route: the gateway may have it.
	if _, err := s.owner.Exec(t.Context(), `UPDATE publication.gateway_submission SET attempts = 1 WHERE line = 1`); err != nil {
		t.Fatal(err)
	}
	s.require(s.retireWithRoutesRemoved(s.asset), http.StatusConflict, "ASSET_DELIVERY_PENDING")
	if got := statuses(); !slices.Equal(got, []string{"PENDING", "PENDING", "PENDING"}) {
		t.Fatalf("a refused retirement changed the queue: %v", got)
	}
	s.takeEffect(1)
	retired := s.retireWithRoutesRemoved(s.asset)
	s.require(retired, http.StatusOK, "")
	detail := retired.body["lifecycle_detail"].(map[string]any)
	if detail["gateway_routes_removed"] != true || detail["changed_by"].(map[string]any)["subject"] != "maintainer" {
		t.Fatalf("retired %v", retired.body)
	}
	read := s.call(http.MethodGet, s.asset, "publisher", "")
	if s.require(read, http.StatusOK, ""); read.body["lifecycle_detail"].(map[string]any)["gateway_routes_removed"] != true {
		t.Fatalf("read again %v", read.body)
	}
	// What was never sent is not sent any more.
	if got := statuses(); !slices.Equal(got, []string{"SUBMITTED", "UNSENT_SUPERSEDED", "UNSENT_SUPERSEDED"}) {
		t.Fatalf("the queue of a retired asset: %v", got)
	}
	s.require(s.change(s.slot, "publisher", "REDELIVER", 1, "", "again", "redeliver-0"), http.StatusConflict, "ASSET_RETIRED")

	restored := s.move(s.asset, "maintainer", "STABLE", nil)
	s.require(restored, http.StatusOK, "")
	if _, kept := restored.body["lifecycle_detail"].(map[string]any)["gateway_routes_removed"]; kept {
		t.Fatalf("a restored asset keeps the confirmation: %v", restored.body)
	}
	// The slot still says the release is active. A resubmission sends only
	// what did not take effect; a redelivery sends every route.
	s.require(s.change(s.slot, "publisher", "RESUBMIT", 1, "", "back", "resubmit-1"), http.StatusOK, "")
	if got := statuses(); !slices.Equal(got[3:], []string{"PENDING", "PENDING"}) {
		t.Fatalf("a resubmission queued %v", got[3:])
	}
	s.takeEffect(2, 3)
	s.require(s.change(s.slot, "publisher", "RESUBMIT", 2, "", "back", "resubmit-2"), http.StatusConflict, "RELEASE_ALREADY_ACTIVE")
	s.require(s.change(s.slot, "publisher", "REDELIVER", 2, "", "back", "redeliver-1"), http.StatusOK, "")
	if got := statuses(); !slices.Equal(got[5:], []string{"PENDING", "PENDING", "PENDING"}) {
		t.Fatalf("a redelivery queued %v", got[5:])
	}
}

func TestOnlyAnAssetRegisteredByMistakeIsRemoved(t *testing.T) {
	s := publicationFor(t)
	mistake := s.registerAsset("mistake")
	named := s.registerAsset("named")
	s.require(s.move(mistake, "maintainer", "DEPRECATED", map[string]string{"reason": "x", "replacement_api_asset_id": last(named)}), http.StatusOK, "")
	s.require(s.care(http.MethodDelete, named, "maintainer", ""), http.StatusConflict, "ASSET_REFERENCED")
	s.require(s.from(http.MethodDelete, mistake, "maintainer", "", ""), http.StatusPreconditionRequired, "PRECONDITION_REQUIRED")
	s.require(s.from(http.MethodDelete, mistake, "maintainer", "", `"1"`), http.StatusPreconditionFailed, "PRECONDITION_FAILED")
	s.require(s.care(http.MethodDelete, mistake, "author", ""), http.StatusForbidden, "FORBIDDEN")
	s.require(s.care(http.MethodDelete, mistake, "maintainer", ""), http.StatusNoContent, "")
	s.require(s.call(http.MethodGet, mistake, "maintainer", ""), http.StatusNotFound, "API_ASSET_NOT_FOUND")
	s.require(s.care(http.MethodDelete, named, "owner", ""), http.StatusNoContent, "")

	s.require(s.call(http.MethodPost, s.revisions, "author", uploadRevision("openapi.yaml", revisionSource)), http.StatusCreated, "")
	s.require(s.care(http.MethodDelete, s.asset, "owner", ""), http.StatusConflict, "ASSET_HAS_REVISIONS")
	if got := s.recorded(func(row audited) bool { return row.ResourceID == last(mistake) && row.Outcome == "SUCCEEDED" }); len(got) != 3 {
		t.Errorf("the records of the removed asset are kept: %v", got)
	}
}

// Each writer below is stopped behind the outbox, which every one of them
// writes last, so it holds what it locked. The other writer is then sent and
// found waiting on a lock before the first is let go: the two truly overlap,
// in the order named.
func (s *releaseFixture) overlap(first, second func() answer) (answer, answer) {
	s.t.Helper()
	gate, err := pgtest.Connect(s.t, s.database.Migrator).Begin(s.t.Context())
	if err != nil {
		s.t.Fatal(err)
	}
	defer func() { _ = gate.Rollback(s.t.Context()) }()
	if _, err := gate.Exec(s.t.Context(), `LOCK TABLE bento.outbox IN EXCLUSIVE MODE`); err != nil {
		s.t.Fatal(err)
	}
	var firstAnswer, secondAnswer answer
	var sent sync.WaitGroup
	sent.Add(2)
	go func() { defer sent.Done(); firstAnswer = first() }()
	s.waiting(1)
	go func() { defer sent.Done(); secondAnswer = second() }()
	s.waiting(2)
	if err := gate.Commit(s.t.Context()); err != nil {
		s.t.Fatal(err)
	}
	sent.Wait()
	return firstAnswer, secondAnswer
}

// send is a request made ready on the goroutine of the test, to be sent from
// another one.
func (s *releaseFixture) send(method, path, actor, body string, headers http.Header) func() answer {
	token := s.token(actor)
	return func() answer { return s.callWithHeaders(method, path, token, body, headers) }
}

func (s *releaseFixture) version(asset string) string {
	s.t.Helper()
	read := s.call(http.MethodGet, asset, "owner", "")
	s.require(read, http.StatusOK, "")
	return read.header.Get("ETag")
}

func TestRetirementAndPublicationAtOnceNeverLeaveARetiredAssetServed(t *testing.T) {
	retire := func(s *releaseFixture) func() answer {
		return s.send(http.MethodPost, s.asset+"/lifecycle", "maintainer",
			jsonBody(map[string]string{"lifecycle": "RETIRED", "reason": "at once"}), http.Header{"If-Match": {s.version(s.asset)}})
	}
	type work struct {
		// prepare readies what the work needs and returns it.
		prepare func(*releaseFixture) func() answer
		done    int
	}
	activate := func(s *releaseFixture) func() answer {
		_, _, release := s.released(revisionSource, "", "1.0.0")
		portal, _ := s.target([2]string{"internal", "sandbox"}, "engineering")
		return s.send(http.MethodPost, assetSlot(portal, s.asset)+"/operations", "publisher",
			jsonBody(map[string]any{"action": "ACTIVATE", "expected_generation": 0, "release_id": release}),
			http.Header{"Idempotency-Key": {"at-once-1"}})
	}
	publish := func(s *releaseFixture) func() answer {
		s.join(s.product, s.workspace, "owner", "publisher", "internal_author")
		revision, _ := s.checkedRevision(revisionSource, "")
		portal, _ := s.target([2]string{"internal", "sandbox"}, "engineering")
		return s.send(http.MethodPost, s.asset+"/publish", "publisher",
			jsonBody(map[string]any{"revision_id": revision, "version": "1.0.0", "destinations": []map[string]any{
				{"kind": "PORTAL", "target_id": last(portal), "expected_generation": 0}}}),
			http.Header{"Idempotency-Key": {"at-once-2"}})
	}
	imports := func(s *releaseFixture) func() answer {
		return s.send(http.MethodPost, s.revisions, "author", uploadRevision("openapi.yaml", revisionSource), nil)
	}
	checking := func(s *releaseFixture) func() answer {
		imported := s.call(http.MethodPost, s.revisions, "author", uploadRevision("openapi.yaml", revisionSource))
		s.require(imported, http.StatusCreated, "")
		return s.send(http.MethodPost, s.revisions+"/"+imported.id("revision_id")+"/check-runs", "author", "", nil)
	}
	preparing := func(s *releaseFixture) func() answer {
		revision, check := s.checkedRevision(revisionSource, "")
		return s.send(http.MethodPost, s.asset+"/releases", "publisher",
			jsonBody(map[string]any{"revision_id": revision, "check_run_id": check, "version": "1.0.0"}), nil)
	}
	for name, w := range map[string]work{
		"an activation": {activate, http.StatusOK}, "a publish": {publish, http.StatusOK},
		"an import": {imports, http.StatusCreated}, "a check": {checking, http.StatusCreated},
		"a release": {preparing, http.StatusCreated},
	} {
		serves := name == "an activation" || name == "a publish"
		t.Run(name+" first", func(t *testing.T) {
			s := publicationFor(t)
			working := w.prepare(s)
			did, retired := s.overlap(working, retire(s))
			s.require(did, w.done, "")
			if serves {
				s.require(retired, http.StatusConflict, "ASSET_IN_EFFECT")
			} else {
				s.require(retired, http.StatusOK, "")
			}
			s.requireNoRetiredServed()
		})
		t.Run("retirement before "+name, func(t *testing.T) {
			s := publicationFor(t)
			working := w.prepare(s)
			retired, did := s.overlap(retire(s), working)
			s.require(retired, http.StatusOK, "")
			s.require(did, http.StatusConflict, "ASSET_RETIRED")
			s.requireNoRetiredServed()
		})
	}
}

func (s *releaseFixture) requireNoRetiredServed() {
	s.t.Helper()
	var served, orphans int
	if err := s.owner.QueryRow(s.t.Context(), `SELECT
(SELECT count(*) FROM publication.slot sl JOIN apicatalog.api_asset a USING (api_asset_id)
  WHERE a.lifecycle = 'RETIRED' AND sl.active_release_id IS NOT NULL),
(SELECT count(*) FROM contractregistry.contract_revision r
  WHERE NOT EXISTS (SELECT 1 FROM apicatalog.api_asset a WHERE a.api_asset_id = r.api_asset_id))`).Scan(&served, &orphans); err != nil {
		s.t.Fatal(err)
	}
	if served != 0 || orphans != 0 {
		s.t.Fatalf("%d slots serve a retired asset and %d revisions have no asset", served, orphans)
	}
}

func TestRemovalAndWhatNamesAnAssetAtOnce(t *testing.T) {
	remove := func(s *releaseFixture, asset string) func() answer {
		return s.send(http.MethodDelete, asset, "maintainer", "", http.Header{"If-Match": {s.version(asset)}})
	}
	t.Run("an import first", func(t *testing.T) {
		s := publicationFor(t)
		importing := s.send(http.MethodPost, s.revisions, "author", uploadRevision("openapi.yaml", revisionSource), nil)
		imported, removed := s.overlap(importing, remove(s, s.asset))
		s.require(imported, http.StatusCreated, "")
		s.require(removed, http.StatusConflict, "ASSET_HAS_REVISIONS")
		s.requireNoRetiredServed()
	})
	t.Run("removal before an import", func(t *testing.T) {
		s := publicationFor(t)
		importing := s.send(http.MethodPost, s.revisions, "author", uploadRevision("openapi.yaml", revisionSource), nil)
		removed, imported := s.overlap(remove(s, s.asset), importing)
		s.require(removed, http.StatusNoContent, "")
		s.require(imported, http.StatusNotFound, "API_ASSET_NOT_FOUND")
		s.requireNoRetiredServed()
	})
	gateway := func(s *releaseFixture) (string, func() answer) {
		registered := s.call(http.MethodPost, "/v1/products/"+s.product+"/assets", "maintainer",
			providerAssetRegistration(s.workspace, "wanb-express", "HTTP", "EXTERNAL_PROVIDER", "wanbexpress"))
		s.require(registered, http.StatusCreated, "")
		asset := registered.header.Get("Location")
		return asset, s.send(http.MethodPost, "/v1/products/"+s.product+"/gateway-route-targets", "owner",
			gatewayRegistration(last(asset), "wanb-test", "egress-test", "sandbox", "wanbexpress", wanbRoutes), nil)
	}
	t.Run("a gateway target first", func(t *testing.T) {
		s := publicationFor(t)
		asset, register := gateway(s)
		registered, removed := s.overlap(register, remove(s, asset))
		s.require(registered, http.StatusCreated, "")
		s.require(removed, http.StatusConflict, "ASSET_REFERENCED")
	})
	t.Run("removal before a gateway target", func(t *testing.T) {
		s := publicationFor(t)
		asset, register := gateway(s)
		removed, registered := s.overlap(remove(s, asset), register)
		s.require(removed, http.StatusNoContent, "")
		if registered.status != http.StatusNotFound {
			t.Fatalf("a target of a removed asset: %d %v", registered.status, registered.body)
		}
		if targets := s.count("publication.gateway_target"); targets != 0 {
			t.Fatalf("%d targets name a removed asset", targets)
		}
	})
}
