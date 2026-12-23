package main

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"

	"go.idp.xyz/idp-api-fabric/internal/platform/db/pgtest"
)

// accessFixture is a publication fixture with an internal reader, "reader",
// and nobody else added: "shipper" is nobody in the product.
type accessFixture struct{ *releaseFixture }

func accessFor(t *testing.T) *accessFixture {
	t.Helper()
	s := &accessFixture{publicationFor(t)}
	s.join(s.product, s.workspace, "owner", "reader", "internal_reader")
	return s
}

func (s *accessFixture) post(path, caller, key string, body any) answer {
	s.t.Helper()
	headers := http.Header{}
	if key != "" {
		headers.Set("Idempotency-Key", key)
	}
	return s.callWithHeaders(http.MethodPost, path, s.token(caller), jsonBody(body), headers)
}

// consumer registers a consumer application of the caller.
func (s *accessFixture) consumer(caller, name string) string {
	s.t.Helper()
	got := s.post("/v1/consumers", caller, "register-"+caller+"-"+name, map[string]any{"name": name, "client_id": name})
	s.require(got, http.StatusCreated, "")
	return got.id("consumer_id")
}

func (s *accessFixture) ask(caller, consumer, environment string, more map[string]any) answer {
	s.t.Helper()
	body := map[string]any{"consumer_id": consumer, "environment": environment, "purpose": "下单"}
	for key, value := range more {
		body[key] = value
	}
	return s.post(s.asset+"/access-grants", caller, "", body)
}

func (s *accessFixture) decide(grant, caller, action, note, version string) answer {
	s.t.Helper()
	body := map[string]any{"action": action}
	if note != "" {
		body["note"] = note
	}
	headers := http.Header{}
	if version != "" {
		headers.Set("If-Match", `"`+version+`"`)
	}
	return s.callWithHeaders(http.MethodPost, s.asset+"/access-grants/"+grant+"/transitions", s.token(caller), jsonBody(body), headers)
}

// listed reads a list and returns a member of each of its items.
func (s *accessFixture) listed(path, caller, member string) []string {
	s.t.Helper()
	got := s.call(http.MethodGet, path, caller, "")
	s.require(got, http.StatusOK, "")
	found := []string{}
	for _, item := range objects(got.body["items"]) {
		found = append(found, fmt.Sprint(item[member]))
	}
	return found
}

func (s *accessFixture) total(path, caller string) float64 {
	s.t.Helper()
	got := s.call(http.MethodGet, path, caller, "")
	s.require(got, http.StatusOK, "")
	return got.body["total"].(float64)
}

func (s *accessFixture) events(kind string) int {
	s.t.Helper()
	var found int
	if err := s.owner.QueryRow(s.t.Context(), `SELECT count(*) FROM bento.outbox WHERE event_type = $1`,
		"fabric.developeraccess."+kind).Scan(&found); err != nil {
		s.t.Fatal(err)
	}
	return found
}

func (s *accessFixture) audited(action, rule string) int {
	s.t.Helper()
	return occurrences(s.recorded(func(row audited) bool { return row.Action == action && row.Rule == rule }))
}

func TestAConsumerIsRegisteredReadAndChangedByWhoHoldsIt(t *testing.T) {
	s := accessFor(t)
	body := map[string]any{"name": "MyShop 后端", "contact": "企业微信群", "client_id": "myshop-backend"}
	first := s.post("/v1/consumers", "shipper", "once", body)
	s.require(first, http.StatusCreated, "")
	id := first.id("consumer_id")
	path := "/v1/consumers/" + id
	if first.header.Get("ETag") != `"1"` || first.header.Get("Location") != path || first.body["may_edit"] != true ||
		first.body["owner"].(map[string]any)["subject"] != "shipper" {
		t.Fatalf("registered %v %v", first.header, first.body)
	}
	again := s.post("/v1/consumers", "shipper", "once", body)
	s.require(again, http.StatusCreated, "")
	if again.id("consumer_id") != id || s.count("developeraccess.consumer_application") != 1 || s.events("consumer.registered") != 1 {
		t.Fatalf("a retry registered anew: %v", again.body)
	}
	s.require(s.post("/v1/consumers", "shipper", "once", map[string]any{"name": "other"}), http.StatusConflict, "IDEMPOTENCY_CONFLICT")
	s.require(s.post("/v1/consumers", "shipper", "secret", map[string]any{"name": "a", "client_id": strings.Repeat("9f3a", 16)}),
		http.StatusUnprocessableEntity, "CONSUMER_SECRET_REJECTED")
	s.require(s.post("/v1/consumers", "shipper", "issuer", map[string]any{"name": "a",
		"owner": map[string]string{"issuer": "https://elsewhere.example", "subject": "x"}}),
		http.StatusUnprocessableEntity, "OWNER_ISSUER_NOT_TRUSTED")
	s.require(s.post("/v1/consumers", "shipper", "", map[string]any{"name": "a"}), http.StatusBadRequest, "REQUEST_INVALID")

	// Nobody else reads it until it asks for an API of their product.
	for _, caller := range []string{"reader", "maintainer", "owner", "platform-admin"} {
		s.require(s.call(http.MethodGet, path, caller, ""), http.StatusNotFound, "CONSUMER_NOT_FOUND")
	}
	change := func(caller, version, name string) answer {
		headers := http.Header{}
		if version != "" {
			headers.Set("If-Match", version)
		}
		return s.callWithHeaders(http.MethodPut, path, s.token(caller), jsonBody(map[string]any{"name": name}), headers)
	}
	s.require(change("shipper", "", "b"), http.StatusPreconditionRequired, "PRECONDITION_REQUIRED")
	changed := change("shipper", `"1"`, "MyShop")
	s.require(changed, http.StatusOK, "")
	if changed.header.Get("ETag") != `"2"` || changed.body["name"] != "MyShop" || changed.body["contact"] != "" {
		t.Fatalf("changed %v", changed.body)
	}
	s.require(change("shipper", `"1"`, "c"), http.StatusPreconditionFailed, "PRECONDITION_FAILED")
	s.require(change("maintainer", `"2"`, "c"), http.StatusNotFound, "CONSUMER_NOT_FOUND")

	// A recorded use makes it the maintainers' to read, not to change.
	mine := s.consumer("reader", "reports")
	s.require(s.ask("reader", mine, "sandbox", nil), http.StatusCreated, "")
	other := "/v1/consumers/" + mine
	s.require(s.call(http.MethodGet, other, "maintainer", ""), http.StatusOK, "")
	s.require(s.call(http.MethodGet, other, "owner", ""), http.StatusOK, "")
	s.require(s.call(http.MethodGet, other, "author", ""), http.StatusNotFound, "CONSUMER_NOT_FOUND")
	s.require(s.callWithHeaders(http.MethodPut, other, s.token("maintainer"), jsonBody(map[string]any{"name": "x"}),
		http.Header{"If-Match": {`"1"`}}), http.StatusForbidden, "FORBIDDEN")

	ofProduct := "/v1/consumers?product_id=" + s.product
	if got := s.listed(ofProduct, "maintainer", "consumer_id"); !slices.Equal(got, []string{mine}) {
		t.Fatalf("the consumers of the product: %v", got)
	}
	s.require(s.call(http.MethodGet, ofProduct, "author", ""), http.StatusForbidden, "FORBIDDEN")
	s.require(s.call(http.MethodGet, ofProduct, "shipper", ""), http.StatusNotFound, "PRODUCT_NOT_FOUND")
	if got := s.listed("/v1/consumers", "shipper", "consumer_id"); !slices.Equal(got, []string{id}) {
		t.Fatalf("shipper holds %v", got)
	}
	second, third := s.consumer("shipper", "two"), s.consumer("shipper", "three")
	page := s.call(http.MethodGet, "/v1/consumers?page_size=2", "shipper", "")
	s.require(page, http.StatusOK, "")
	rest := s.listed("/v1/consumers?page_size=2&page_token="+page.body["next_page_token"].(string), "shipper", "consumer_id")
	if items := objects(page.body["items"]); len(items) != 2 || items[0]["consumer_id"] != third || items[1]["consumer_id"] != second ||
		!slices.Equal(rest, []string{id}) {
		t.Fatalf("pages: %v then %v", page.body, rest)
	}
	if s.audited("consumer.read", "DENY-03") == 0 || s.audited("consumer.register", "AC-70") != 4 ||
		s.audited("consumer.change", "AC-72") != 1 {
		t.Fatalf("the trail: %v", s.audit())
	}
}

func TestAccessIsAskedForAndDecided(t *testing.T) {
	s := accessFor(t)
	mine := s.consumer("reader", "reports")
	theirs := s.consumer("author", "tooling")
	outside := s.consumer("shipper", "outside")
	grants := s.asset + "/access-grants"

	s.require(s.ask("shipper", outside, "sandbox", nil), http.StatusNotFound, "PRODUCT_NOT_FOUND")
	s.require(s.ask("reader", theirs, "sandbox", nil), http.StatusNotFound, "CONSUMER_NOT_FOUND")
	s.require(s.ask("reader", mine, "sandbox", map[string]any{"existing": true}), http.StatusForbidden, "FORBIDDEN")
	s.require(s.ask("reader", mine, "sandbox", map[string]any{"note": "x"}), http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE")

	asked := s.ask("reader", mine, "sandbox", nil)
	s.require(asked, http.StatusCreated, "")
	grant := asked.id("grant_id")
	if asked.body["status"] != "REQUESTED" || asked.body["version"] != float64(1) || asked.body["asset_name"] == "" ||
		fmt.Sprint(asked.body["actions"]) != "[WITHDRAW]" || asked.header.Get("Location") != grants+"/"+grant {
		t.Fatalf("asked %v", asked.body)
	}
	s.require(s.ask("reader", mine, "sandbox", nil), http.StatusConflict, "ACCESS_GRANT_EXISTS")

	requests := "/v1/products/" + s.product + "/access-requests"
	if s.total(requests, "maintainer") != 1 || s.total(requests, "owner") != 1 || s.total(requests, "author") != 0 {
		t.Fatal("the requests that wait are for who decides")
	}
	s.require(s.call(http.MethodGet, requests, "shipper", ""), http.StatusNotFound, "PRODUCT_NOT_FOUND")

	s.require(s.decide(grant, "author", "APPROVE", "", "1"), http.StatusNotFound, "ACCESS_GRANT_NOT_FOUND")
	s.require(s.decide(grant, "reader", "APPROVE", "", "1"), http.StatusForbidden, "FORBIDDEN")
	s.require(s.decide(grant, "maintainer", "WITHDRAW", "", "1"), http.StatusForbidden, "FORBIDDEN")
	s.require(s.decide(grant, "maintainer", "APPROVE", "", ""), http.StatusPreconditionRequired, "PRECONDITION_REQUIRED")
	s.require(s.decide(grant, "maintainer", "REJECT", "", "1"), http.StatusUnprocessableEntity, "REASON_REQUIRED")
	s.require(s.decide(grant, "maintainer", "END", "x", "1"), http.StatusConflict, "ACCESS_GRANT_STATE")

	// Two decide the same request at once: one decision is made.
	holder := pgtest.Connect(t, s.database.Migrator)
	tx, err := holder.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(t.Context(), `SELECT 1 FROM developeraccess.access_grant WHERE grant_id = $1 FOR UPDATE`, grant); err != nil {
		t.Fatal(err)
	}
	answers := make(chan answer, 2)
	go func() { answers <- s.decide(grant, "maintainer", "APPROVE", "", "1") }()
	go func() { answers <- s.decide(grant, "owner", "REJECT", "不需要", "1") }()
	s.waiting(2)
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	a, b := <-answers, <-answers
	if a.status != http.StatusOK {
		a, b = b, a
	}
	s.require(a, http.StatusOK, "")
	s.require(b, http.StatusPreconditionFailed, "PRECONDITION_FAILED")
	if a.header.Get("ETag") != `"2"` {
		t.Fatalf("decided %v", a.body)
	}
	if a.body["status"] == "REJECTED" {
		// Asked again after a rejection, and approved.
		again := s.ask("reader", mine, "sandbox", nil)
		s.require(again, http.StatusCreated, "")
		grant = again.id("grant_id")
		s.require(s.decide(grant, "maintainer", "APPROVE", "", "1"), http.StatusOK, "")
	}
	ended := s.decide(grant, "owner", "END", "停用了", "2")
	s.require(ended, http.StatusOK, "")
	if ended.body["status"] != "ENDED" || ended.body["end_reason"] != "停用了" || fmt.Sprint(ended.body["actions"]) != "[]" {
		t.Fatalf("ended %v", ended.body)
	}

	// A request is taken back by who holds the application.
	again := s.ask("reader", mine, "production", nil)
	s.require(again, http.StatusCreated, "")
	s.require(s.decide(again.id("grant_id"), "reader", "WITHDRAW", "", "1"), http.StatusOK, "")

	// A maintainer records a use that is there, for an application it names
	// somebody else the owner of.
	registered := s.post("/v1/consumers", "maintainer", "legacy", map[string]any{"name": "legacy",
		"owner": map[string]string{"issuer": s.issuer.URL(), "subject": "shipper"}})
	s.require(registered, http.StatusCreated, "")
	legacy := registered.id("consumer_id")
	recorded := s.ask("maintainer", legacy, "production", map[string]any{"existing": true, "note": "早就在用"})
	s.require(recorded, http.StatusCreated, "")
	if recorded.body["status"] != "APPROVED" || recorded.body["recorded"] != true {
		t.Fatalf("recorded %v", recorded.body)
	}
	s.require(s.ask("maintainer", outside, "production", map[string]any{"existing": true}), http.StatusNotFound, "CONSUMER_NOT_FOUND")

	// Who decides reads every grant; anybody else its own.
	s.require(s.ask("author", theirs, "sandbox", nil), http.StatusCreated, "")
	all := s.listed(grants, "maintainer", "grant_id")
	own := s.listed(grants, "author", "grant_id")
	if len(all) < 4 || len(own) != 1 {
		t.Fatalf("maintainer reads %v, author reads %v", all, own)
	}
	if got := s.listed(grants+"?status=APPROVED", "owner", "status"); !slices.Equal(got, []string{"APPROVED"}) {
		t.Fatalf("approved: %v", got)
	}
	for caller, want := range map[string][2]bool{"maintainer": {true, true}, "reader": {false, true}} {
		got := s.call(http.MethodGet, grants, caller, "")
		if got.body["may_decide"] != want[0] || got.body["may_request"] != want[1] {
			t.Errorf("%s: %v", caller, got.body)
		}
	}
	if got := s.listed("/v1/caller/access-grants", "shipper", "status"); !slices.Equal(got, []string{"APPROVED"}) {
		t.Fatalf("shipper's access: %v", got)
	}
	s.require(s.call(http.MethodGet, grants+"/"+recorded.id("grant_id"), "shipper", ""), http.StatusOK, "")
	s.require(s.call(http.MethodGet, grants+"/"+recorded.id("grant_id"), "author", ""), http.StatusNotFound, "ACCESS_GRANT_NOT_FOUND")
	s.require(s.call(http.MethodGet, grants, "shipper", ""), http.StatusNotFound, "PRODUCT_NOT_FOUND")

	if s.events("grant.recorded") != 1 || s.events("grant.ended") != 1 || s.events("grant.withdrawn") != 1 ||
		s.audited("access.record", "AC-74") != 1 || s.audited("access.withdraw", "AC-75") != 1 ||
		s.audited("access.approve", "DENY-03") != 2 {
		t.Fatalf("the trail: %v", s.audit())
	}

	// A suspended product takes no new access and still ends what it has.
	s.suspend("SUSPENDED")
	s.require(s.ask("reader", mine, "sandbox", nil), http.StatusConflict, "PRODUCT_NOT_ACTIVE")
	s.require(s.decide(recorded.id("grant_id"), "maintainer", "END", "停", "1"), http.StatusOK, "")
}

func TestAnAnnouncementReachesAndIsAcknowledgedByWhoUsesTheAPI(t *testing.T) {
	s := accessFor(t)
	announcements := s.asset + "/announcements"
	mine := s.consumer("reader", "reports")
	asked := s.ask("reader", mine, "sandbox", nil)
	s.require(asked, http.StatusCreated, "")
	registered := s.post("/v1/consumers", "maintainer", "legacy", map[string]any{"name": "legacy",
		"owner": map[string]string{"issuer": s.issuer.URL(), "subject": "shipper"}})
	s.require(registered, http.StatusCreated, "")
	legacy := registered.id("consumer_id")
	s.require(s.ask("maintainer", legacy, "production", map[string]any{"existing": true}), http.StatusCreated, "")

	body := map[string]any{"kind": "DEPRECATION", "title": "旧版停用", "body": "请迁移。\n详见文档。", "effective_on": "2027-03-01"}
	for _, caller := range []string{"author", "reader"} {
		s.require(s.post(announcements, caller, "a", body), http.StatusForbidden, "FORBIDDEN")
	}
	s.require(s.post(announcements, "shipper", "a", body), http.StatusNotFound, "PRODUCT_NOT_FOUND")
	published := s.post(announcements, "publisher", "a", body)
	s.require(published, http.StatusCreated, "")
	id := published.id("announcement_id")
	replay := s.post(announcements, "publisher", "a", body)
	s.require(replay, http.StatusCreated, "")
	if replay.id("announcement_id") != id || s.events("announcement.published") != 1 || published.body["current"] != true {
		t.Fatalf("published %v, then %v", published.body, replay.body)
	}
	s.require(s.post(announcements, "publisher", "a", map[string]any{"kind": "CHANGE", "title": "t", "body": "b"}),
		http.StatusConflict, "IDEMPOTENCY_CONFLICT")

	// Whoever reads the API reads them; whose application is still to
	// acknowledge is told so.
	// The maintainer registered an application that uses the API.
	for caller, awaiting := range map[string]int{"reader": 0, "author": 0, "maintainer": 1} {
		got := s.call(http.MethodGet, announcements+"?current=true", caller, "")
		s.require(got, http.StatusOK, "")
		items := objects(got.body["items"])
		if len(items) != 1 || len(objects(items[0]["awaiting"])) != awaiting || got.body["may_publish"] != (caller == "maintainer") {
			t.Fatalf("%s: %v", caller, got.body)
		}
	}
	// The request of the reader is not approved: nothing waits for it.
	unread := "/v1/caller/announcements"
	if s.total(unread, "reader") != 0 || s.total(unread, "shipper") != 1 {
		t.Fatal("unread announcements are of approved access")
	}
	s.require(s.decide(asked.id("grant_id"), "maintainer", "APPROVE", "", "1"), http.StatusOK, "")
	got := s.call(http.MethodGet, unread, "reader", "")
	s.require(got, http.StatusOK, "")
	item := objects(got.body["items"])[0]
	if item["asset_name"] == "" || item["product_name"] == "" ||
		objects(item["announcement"].(map[string]any)["awaiting"])[0]["consumer_id"] != mine {
		t.Fatalf("unread %v", got.body)
	}

	acks := announcements + "/" + id + "/acknowledgements"
	ack := func(caller, consumer string) answer {
		return s.post(acks, caller, "", map[string]any{"consumer_id": consumer})
	}
	s.require(ack("maintainer", legacy), http.StatusOK, "") // It registered the application.
	s.require(ack("author", mine), http.StatusNotFound, "CONSUMER_NOT_FOUND")
	s.require(ack("author", s.consumer("author", "tooling")), http.StatusConflict, "ACKNOWLEDGEMENT_NOT_EXPECTED")
	s.require(ack("shipper", s.consumer("shipper", "idle")), http.StatusNotFound, "ANNOUNCEMENT_NOT_FOUND")
	again := ack("shipper", legacy)
	s.require(again, http.StatusOK, "")
	if again.body["acknowledged_by"].(map[string]any)["subject"] != "maintainer" || s.events("announcement.acknowledged") != 1 {
		t.Fatalf("a second acknowledgement: %v", again.body)
	}
	if s.total(unread, "shipper") != 0 {
		t.Fatal("an acknowledged announcement is not unread")
	}

	recipients := s.call(http.MethodGet, acks+"?page_size=1", "publisher", "")
	s.require(recipients, http.StatusOK, "")
	if recipients.body["total"] != float64(2) || recipients.body["acknowledged"] != float64(1) || recipients.body["next_page_token"] == nil {
		t.Fatalf("recipients %v", recipients.body)
	}
	rest := s.call(http.MethodGet, acks+"?page_token="+recipients.body["next_page_token"].(string), "owner", "")
	s.require(rest, http.StatusOK, "")
	if len(objects(rest.body["items"])) != 1 {
		t.Fatalf("the rest %v", rest.body)
	}
	s.require(s.call(http.MethodGet, acks, "reader", ""), http.StatusForbidden, "FORBIDDEN")

	withdrawal := announcements + "/" + id + "/withdrawal"
	s.require(s.post(withdrawal, "author", "", map[string]any{"reason": "改期"}), http.StatusForbidden, "FORBIDDEN")
	withdrawn := s.post(withdrawal, "maintainer", "", map[string]any{"reason": "改期"})
	s.require(withdrawn, http.StatusOK, "")
	if withdrawn.body["current"] != false || withdrawn.body["withdrawal_reason"] != "改期" {
		t.Fatalf("withdrawn %v", withdrawn.body)
	}
	s.require(s.post(withdrawal, "maintainer", "", map[string]any{"reason": "改期"}), http.StatusConflict, "ANNOUNCEMENT_WITHDRAWN")
	s.require(ack("reader", mine), http.StatusConflict, "ANNOUNCEMENT_WITHDRAWN")
	if s.total(unread, "reader") != 0 || len(s.listed(announcements+"?current=true", "reader", "title")) != 0 ||
		len(s.listed(announcements, "reader", "title")) != 1 {
		t.Fatal("a withdrawn announcement stays in the history only")
	}
	if s.audited("announcement.publish", "AC-77") != 1 || s.audited("announcement.publish", "DENY-03") != 3 ||
		s.audited("announcement.withdraw", "AC-78") != 1 || s.audited("announcement.acknowledge", "AC-80") != 1 {
		t.Fatal("the trail", s.audited("announcement.publish", "AC-77"), s.audited("announcement.publish", "DENY-03"),
			s.audited("announcement.withdraw", "AC-78"), s.audited("announcement.acknowledge", "AC-80"))
	}
}

func TestTheChangelogTellsWhatWasPublishedAndNothingElse(t *testing.T) {
	s := accessFor(t)
	portal, _ := s.target(internalSandbox, "engineering")
	slot := assetSlot(portal, s.asset)
	added := strings.Replace(wanbSource, "components:", `  /providers/wanbexpress/v1/labels:
    get:
      operationId: labels.get
      responses:
        '200': {description: OK}
components:`, 1)
	removed := strings.Replace(added, `  /providers/wanbexpress/v1/whoami:
    get:
      operationId: whoami.get
      responses:
        '200': {description: OK}
`, "", 1)
	first, _, one := s.released(wanbSource, "", "1.9.0")
	second, _, two := s.released(added, first, "1.10.0")
	revision, check := s.checkedRevision(removed, second)
	breaking := s.prepare(revision, check, "2.0.0", "publisher", waiver{"F04-GOV-013", "nobody calls it"})
	s.require(breaking, http.StatusCreated, "")
	three := breaking.id("release_id")
	// A draft that nothing published.
	s.checkedRevision(strings.Replace(removed, "labels.get", "secret.draft", 1), "")

	changelog := s.asset + "/changelog"
	if got := s.listed(changelog, "reader", "version"); len(got) != 0 {
		t.Fatalf("before anything was published: %v", got)
	}
	s.require(s.change(slot, "publisher", "ACTIVATE", 0, one, "首次发布", "k1"), http.StatusOK, "")
	s.require(s.change(slot, "publisher", "ACTIVATE", 1, two, "加了面单", "k2"), http.StatusOK, "")
	s.require(s.change(slot, "publisher", "ACTIVATE", 2, three, "去掉 whoami", "k3"), http.StatusOK, "")

	read := func(caller string) []map[string]any {
		t.Helper()
		got := s.call(http.MethodGet, changelog, caller, "")
		s.require(got, http.StatusOK, "")
		return objects(got.body["items"])
	}
	items := read("reader")
	changes := func(i int) map[string]any { return items[i]["changes"].(map[string]any) }
	if len(items) != 3 || items[0]["version"] != "2.0.0" || items[1]["version"] != "1.10.0" || items[2]["version"] != "1.9.0" {
		t.Fatalf("versions: %v", items)
	}
	if changes(0)["status"] != "COMPARED" || changes(0)["breaking"] != float64(1) || changes(0)["compared_version"] != "1.10.0" ||
		changes(1)["added"] != float64(1) || changes(1)["breaking"] != float64(0) || changes(2)["status"] != "FIRST" {
		t.Fatalf("changes: %v", items)
	}
	detail := objects(changes(1)["items"])[0]
	if detail["code"] != "PATH_ADDED" || detail["category"] != "ADDED" || detail["path"] != "/providers/wanbexpress/v1/labels" {
		t.Fatalf("detail %v", detail)
	}
	publication := objects(items[0]["publications"])[0]
	if publication["current"] != true || publication["reason"] != "去掉 whoami" || publication["environment"] != "sandbox" ||
		publication["audience"] != "internal" || publication["portal_key"] != "engineering" {
		t.Fatalf("publication %v", publication)
	}
	if strings.Contains(fmt.Sprint(items), "secret") {
		t.Fatal("a draft leaked")
	}

	page := s.call(http.MethodGet, changelog+"?page_size=2", "reader", "")
	s.require(page, http.StatusOK, "")
	if got := s.listed(changelog+"?page_size=2&page_token="+page.body["next_page_token"].(string), "reader", "version"); !slices.Equal(got, []string{"1.9.0"}) {
		t.Fatalf("second page %v", got)
	}
	s.require(s.call(http.MethodGet, changelog+"?page_size=51", "reader", ""), http.StatusBadRequest, "REQUEST_INVALID")
	s.require(s.call(http.MethodGet, changelog, "shipper", ""), http.StatusNotFound, "PRODUCT_NOT_FOUND")
	s.require(s.securityRole("guard", "security_admin", "owner"), http.StatusCreated, "")
	s.require(s.call(http.MethodGet, changelog, "guard", ""), http.StatusForbidden, "FORBIDDEN")

	// A blocked release is named and not compared for who only reads what
	// is published.
	s.require(s.call(http.MethodPost, "/v1/products/"+s.product+"/publication-targets/"+last(portal)+"/access-blocks", "guard",
		jsonBody(map[string]string{"api_asset_id": last(s.asset), "release_id": two, "reason": "incident"})), http.StatusCreated, "")
	items = read("reader")
	if items[1]["blocked"] != true || changes(0)["status"] != "WITHHELD" || changes(1)["status"] != "WITHHELD" ||
		len(objects(changes(1)["items"])) != 0 || items[0]["blocked"] != false {
		t.Fatalf("blocked: %v", items)
	}
	items = read("author")
	if changes(0)["status"] != "COMPARED" || changes(1)["status"] != "COMPARED" {
		t.Fatalf("who reads the revisions compares them all the same: %v", items)
	}

	// A release published to partners alone is not told to who reads only
	// what was published to IDP.
	s.ownerDoes(`ALTER TABLE publication.target DISABLE TRIGGER USER`)
	s.ownerDoes(`UPDATE publication.target SET audience = 'partner'`)
	if got := read("reader"); len(got) != 0 {
		t.Fatalf("partner publications told to a reader: %v", got)
	}
	if got := read("author"); len(got) != 3 {
		t.Fatalf("who reads the revisions reads every target: %v", got)
	}
}

func (s *accessFixture) ownerDoes(statement string) {
	s.t.Helper()
	if _, err := s.owner.Exec(s.t.Context(), statement); err != nil {
		s.t.Fatal(err)
	}
}

var announced = map[string]any{"kind": "CHANGE", "title": "字段调整", "body": "见文档。"}

func TestARetiredAPITakesNoNewAccessAndIsStillAnnouncedAbout(t *testing.T) {
	s := accessFor(t)
	mine, other := s.consumer("reader", "reports"), s.consumer("author", "tooling")
	approved := s.ask("reader", mine, "sandbox", nil)
	s.require(approved, http.StatusCreated, "")
	s.require(s.decide(approved.id("grant_id"), "maintainer", "APPROVE", "", "1"), http.StatusOK, "")
	open := s.ask("author", other, "sandbox", nil)
	s.require(open, http.StatusCreated, "")
	s.require(s.move(s.asset, "maintainer", "RETIRED", because), http.StatusOK, "")

	s.require(s.ask("reader", mine, "production", nil), http.StatusConflict, "ASSET_RETIRED")
	s.require(s.ask("maintainer", mine, "production", map[string]any{"existing": true}), http.StatusConflict, "ASSET_RETIRED")
	s.require(s.decide(open.id("grant_id"), "maintainer", "APPROVE", "", "1"), http.StatusConflict, "ASSET_RETIRED")
	s.require(s.decide(open.id("grant_id"), "maintainer", "REJECT", "已下线", "1"), http.StatusOK, "")

	grants := s.call(http.MethodGet, s.asset+"/access-grants", "maintainer", "")
	s.require(grants, http.StatusOK, "")
	if grants.body["may_request"] != false {
		t.Fatalf("a retired API offers access: %v", grants.body)
	}
	// What was agreed stays, and whoever uses the API is still told.
	if got := s.call(http.MethodGet, s.asset+"/access-grants/"+approved.id("grant_id"), "reader", ""); got.body["status"] != "APPROVED" {
		t.Fatalf("the agreed access of a retired API: %d %v", got.status, got.body)
	}
	notice := s.post(s.asset+"/announcements", "maintainer", "gone", announced)
	s.require(notice, http.StatusCreated, "")
	s.require(s.post(s.asset+"/announcements/"+notice.id("announcement_id")+"/acknowledgements", "reader", "", map[string]any{"consumer_id": mine}), http.StatusOK, "")
}

func TestRemovalAndAccessOrAnAnnouncementAtOnce(t *testing.T) {
	writes := map[string]func(*accessFixture) func() answer{
		"a request": func(s *accessFixture) func() answer {
			mine := s.consumer("reader", "reports")
			return s.send(http.MethodPost, s.asset+"/access-grants", "reader",
				jsonBody(map[string]any{"consumer_id": mine, "environment": "sandbox", "purpose": "下单"}), nil)
		},
		"an announcement": func(s *accessFixture) func() answer {
			return s.send(http.MethodPost, s.asset+"/announcements", "maintainer", jsonBody(announced),
				http.Header{"Idempotency-Key": {"at-once"}})
		},
	}
	remove := func(s *accessFixture) func() answer {
		return s.send(http.MethodDelete, s.asset, "maintainer", "", http.Header{"If-Match": {s.version(s.asset)}})
	}
	for name, prepare := range writes {
		t.Run(name+" first", func(t *testing.T) {
			s := accessFor(t)
			write := prepare(s)
			wrote, removed := s.overlap(write, remove(s))
			s.require(wrote, http.StatusCreated, "")
			s.require(removed, http.StatusConflict, "ASSET_REFERENCED")
		})
		t.Run("removal before "+name, func(t *testing.T) {
			s := accessFor(t)
			write := prepare(s)
			removed, wrote := s.overlap(remove(s), write)
			s.require(removed, http.StatusNoContent, "")
			s.require(wrote, http.StatusNotFound, "API_ASSET_NOT_FOUND")
			if left := s.count("developeraccess.access_grant") + s.count("developeraccess.announcement"); left != 0 {
				t.Fatalf("%d rows name a removed asset", left)
			}
		})
	}
}

func TestRetirementAndNewAccessAtOnce(t *testing.T) {
	retire := func(s *accessFixture) func() answer {
		return s.send(http.MethodPost, s.asset+"/lifecycle", "maintainer",
			jsonBody(map[string]string{"lifecycle": "RETIRED", "reason": "at once"}), http.Header{"If-Match": {s.version(s.asset)}})
	}
	writes := map[string]func(*accessFixture) (func() answer, int){
		"a request": func(s *accessFixture) (func() answer, int) {
			mine := s.consumer("reader", "reports")
			return s.send(http.MethodPost, s.asset+"/access-grants", "reader",
				jsonBody(map[string]any{"consumer_id": mine, "environment": "sandbox", "purpose": "下单"}), nil), http.StatusCreated
		},
		"an approval": func(s *accessFixture) (func() answer, int) {
			asked := s.ask("reader", s.consumer("reader", "reports"), "sandbox", nil)
			s.require(asked, http.StatusCreated, "")
			return s.send(http.MethodPost, s.asset+"/access-grants/"+asked.id("grant_id")+"/transitions", "maintainer",
				jsonBody(map[string]any{"action": "APPROVE"}), http.Header{"If-Match": {`"1"`}}), http.StatusOK
		},
	}
	for name, prepare := range writes {
		t.Run(name+" first", func(t *testing.T) {
			s := accessFor(t)
			write, done := prepare(s)
			wrote, retired := s.overlap(write, retire(s))
			s.require(wrote, done, "")
			s.require(retired, http.StatusOK, "")
		})
		t.Run("retirement before "+name, func(t *testing.T) {
			s := accessFor(t)
			write, _ := prepare(s)
			retired, wrote := s.overlap(retire(s), write)
			s.require(retired, http.StatusOK, "")
			s.require(wrote, http.StatusConflict, "ASSET_RETIRED")
		})
	}
}
