package main

import (
	"cmp"
	"fmt"
	"maps"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

// workbenchWorld is a product with something on every destination it has and
// somebody of every role. The asset of the fixture is WanB's API, with a
// gateway route target; "own" is an API of IDP in the same workspace, and
// "ops" one of another workspace.
type workbenchWorld struct {
	*gatewayFixture
	operations string
}

var workbenchReaders = []string{
	"owner", "security", "sec-reviewer", "auditor", "maintainer", "author", "reviewer", "publisher",
	"eng-maintainer", "eng-reader", "eng-reviewer", "eng-publisher", "eng-internal", "ops-reader", "ops-internal",
	"platform-admin", "stranger",
}

func workbenchFor(t *testing.T) *workbenchWorld {
	t.Helper()
	g := gatewayFor(t)
	w := &workbenchWorld{gatewayFixture: g, operations: g.createWorkspace(g.product, "owner", "operations")}
	for subject, role := range map[string]string{
		"maintainer": "workspace_maintainer", "author": "internal_author", "reviewer": "internal_reviewer",
		"publisher": "internal_publisher", "ops-reader": "internal_author", "ops-internal": "internal_reader",
	} {
		g.join(g.product, w.operations, "owner", subject, role)
	}
	for subject, role := range map[string]string{
		"eng-maintainer": "workspace_maintainer", "eng-reader": "internal_author", "eng-reviewer": "internal_reviewer",
		"eng-publisher": "internal_publisher", "eng-internal": "internal_reader",
	} {
		g.join(g.product, g.workspace, "owner", subject, role)
	}
	for subject, role := range map[string][2]string{
		"security": {"security_admin", "owner"}, "sec-reviewer": {"security_reviewer", "owner"},
		"auditor": {"internal_auditor", "platform-admin"},
	} {
		g.require(g.securityRole(subject, role[0], role[1]), http.StatusCreated, "")
	}

	engineering, _ := g.releaseFixture.target(internalSandbox, "engineering")
	production, _ := g.releaseFixture.target([2]string{"internal", "production"}, "production")
	own := &releaseFixture{reviewFixture: &reviewFixture{
		stack: g.stack, product: g.product, workspace: g.workspace, revisions: g.own + "/revisions",
	}, asset: g.own}
	ops := g.assetIn(g.product, w.operations, "ops-api")
	g.assetIn(g.product, w.operations, "untouched")

	// More releases than the board shows, the first of them still served.
	revision, check, first := own.released(revisionSource, "", "1.0.0")
	for _, version := range []string{"1.0.1", "1.0.2", "1.0.3", "1.0.4", "1.0.5", "1.0.6"} {
		g.require(own.prepare(revision, check, version, "publisher"), http.StatusCreated, "")
	}
	g.require(g.change(assetSlot(engineering, g.own), "publisher", "ACTIVATE", 0, first, "", "own"), http.StatusOK, "")
	g.require(g.change(assetSlot(production, g.own), "publisher", "ACTIVATE", 0, first, "", "own-production"), http.StatusOK, "")
	g.require(g.change(assetSlot(production, g.own), "publisher", "WITHDRAW", 1, "", "not yet", "own-withdraw"), http.StatusOK, "")

	_, _, released := ops.released(revisionSource, "", "1.0.0")
	g.require(g.change(assetSlot(engineering, ops.asset), "publisher", "ACTIVATE", 0, released, "", "ops"), http.StatusOK, "")
	blocks := engineering + "/access-blocks"
	g.require(g.call(http.MethodPost, blocks, "security", jsonBody(map[string]string{
		"api_asset_id": last(ops.asset), "reason": "incident",
	})), http.StatusCreated, "")

	// One route in effect, one the gateway refused, one not sent yet.
	g.require(g.change(assetSlot(engineering, g.asset), "publisher", "ACTIVATE", 0, g.release, "", "wanb-portal"), http.StatusOK, "")
	g.require(g.change(g.slot, "publisher", "ACTIVATE", 0, g.release, "", "wanb"), http.StatusOK, "")
	g.takeEffect(1)
	if _, err := g.owner.Exec(t.Context(), `UPDATE publication.gateway_submission
SET status = 'REJECTED', last_error = 'not in the catalog', concluded_at = now() WHERE line = 2`); err != nil {
		t.Fatal(err)
	}
	return w
}

// read is what a single read answers, nil where it is refused.
func (w *workbenchWorld) read(path, subject string) map[string]any {
	got := w.call(http.MethodGet, path, subject, "")
	if got.status != http.StatusOK {
		return nil
	}
	return got.body
}

func objects(value any) []map[string]any {
	listed, _ := value.([]any)
	result := []map[string]any{}
	for _, item := range listed {
		result = append(result, item.(map[string]any))
	}
	return result
}

// pick is the named members of the object, those it has.
func pick(from map[string]any, members ...string) map[string]any {
	picked := map[string]any{}
	for _, member := range members {
		if value, found := from[member]; found {
			picked[member] = value
		}
	}
	return picked
}

// destinations are the targets of the product as their own lists show them to
// the subject, the gateway route targets of the assets given.
func (w *workbenchWorld) destinations(subject string, assets []map[string]any) (portals, gateways []map[string]any) {
	base := "/v1/products/" + w.product
	portals = objects(w.read(base+"/publication-targets?page_size=100", subject)["items"])
	for _, gateway := range objects(w.read(base+"/gateway-route-targets?page_size=100", subject)["items"]) {
		if slices.ContainsFunc(assets, func(a map[string]any) bool { return a["api_asset_id"] == gateway["api_asset_id"] }) {
			gateways = append(gateways, gateway)
		}
	}
	return portals, gateways
}

// revisionSequence is what the read of the revision says, where it is read.
func (w *workbenchWorld) revisionSequence(asset string, revision any, subject string, into map[string]any) {
	if read := w.read(asset+"/revisions/"+revision.(string), subject); read != nil {
		into["revision_sequence"] = read["revision_sequence"]
	}
}

// placements is what the single reads of the slots of an asset answer the
// subject, by target; nil where they are refused.
func (w *workbenchWorld) placements(asset, subject string, gateways []map[string]any) map[string]any {
	publications := w.read(asset+"/publications?page_size=100", subject)
	if publications == nil {
		return nil
	}
	base, id := "/v1/products/"+w.product, last(asset)
	result := map[string]any{}
	placement := func(kind, target, path string, slot map[string]any) {
		want := pick(slot, "generation", "visibility", "active_release_id", "blocked", "route_summary", "paused", "routes")
		want["kind"], want["target_id"] = kind, target
		if operations := objects(w.read(path+"/operations?page_size=100", subject)["items"]); len(operations) > 0 {
			operation := operations[len(operations)-1]
			want["changed_at"], want["changed_by"] = operation["occurred_at"], operation["performed_by"]
		}
		if active, found := slot["active_release_id"]; found {
			if release := w.read(asset+"/releases/"+active.(string), subject); release != nil {
				want["version"], want["revision_id"] = release["version"], release["revision_id"]
				w.revisionSequence(asset, release["revision_id"], subject, want)
			}
		}
		result[target] = want
	}
	for _, slot := range objects(publications["items"]) {
		target := slot["publication_target_id"].(string)
		placement("PORTAL", target, base+"/publication-targets/"+target+"/assets/"+id, slot)
	}
	for _, gateway := range gateways {
		if gateway["api_asset_id"] != id {
			continue
		}
		target := gateway["gateway_route_target_id"].(string)
		path := base + "/gateway-route-targets/" + target + "/assets/" + id
		placement("GATEWAY_ROUTE", target, path, w.read(path, subject))
	}
	return result
}

// The board says of each asset what the single reads answer the same caller,
// field by field, and no more; and refuses whom the list of assets refuses.
func TestTheBoardSaysWhatTheSingleReadsAnswer(t *testing.T) {
	w := workbenchFor(t)
	if _, err := w.owner.Exec(t.Context(), `UPDATE publication.gateway_state SET pause = 'GENERATION_CONFLICT'`); err != nil {
		t.Fatal(err)
	}
	base := "/v1/products/" + w.product
	// The name of the workspace of an asset is told to every caller who is
	// given the asset; the owner reads the names from their own list.
	names := map[any]any{}
	for _, workspace := range objects(w.read(base+"/workspaces?page_size=100", "owner")["items"]) {
		names[workspace["workspace_id"]] = workspace["display_name"]
	}
	seen := map[string]bool{}
	for _, subject := range workbenchReaders {
		listing := w.call(http.MethodGet, base+"/assets?page_size=100", subject, "")
		audits := len(w.audit())
		board := w.call(http.MethodGet, base+"/release-board?page_size=100", subject, "")
		if listing.status != http.StatusOK {
			if board.status != listing.status || board.code() != listing.code() {
				t.Errorf("%s: the board answers %d %v, the list of assets %d %v", subject, board.status, board.body, listing.status, listing.body)
			}
			continue
		}
		if board.status != http.StatusOK || len(w.audit()) != audits {
			t.Fatalf("%s: the board answers %d %v with %d audit records", subject, board.status, board.body, len(w.audit())-audits)
		}
		assets, items := objects(listing.body["items"]), objects(board.body["items"])
		if len(items) != len(assets) {
			t.Fatalf("%s: the board holds %d assets, the list %d", subject, len(items), len(assets))
		}
		portals, gateways := w.destinations(subject, assets)
		var destinations []map[string]any
		for _, portal := range portals {
			want := pick(portal, "environment", "audience", "portal_key")
			want["kind"], want["target_id"] = "PORTAL", portal["publication_target_id"]
			destinations = append(destinations, want)
		}
		for _, gateway := range gateways {
			want := pick(gateway, "environment", "gateway_pool", "gateway_key", "api_asset_id", "paused")
			want["kind"], want["target_id"] = "GATEWAY_ROUTE", gateway["gateway_route_target_id"]
			destinations = append(destinations, want)
		}
		if got := objects(board.body["destinations"]); !reflect.DeepEqual(got, destinations) {
			t.Errorf("%s: destinations\n %v\nwant\n %v", subject, got, destinations)
		}
		for i, item := range items {
			if !reflect.DeepEqual(item["asset"], any(assets[i])) {
				t.Errorf("%s: the asset %v, the list shows %v", subject, item["asset"], assets[i])
			}
			asset := base + "/assets/" + assets[i]["api_asset_id"].(string)
			want := map[string]any{"asset": item["asset"], "workspace_name": names[assets[i]["workspace_id"]]}
			if want["workspace_name"] == nil {
				t.Fatalf("no workspace of %v", assets[i])
			}
			// The summary of the latest check is that of the check run.
			overview, _ := assets[i]["overview"].(map[string]any)
			if check, found := overview["latest_check"].(map[string]any); found {
				revision := overview["latest_revision"].(map[string]any)["revision_id"].(string)
				run := w.read(asset+"/revisions/"+revision+"/check-runs/"+check["check_run_id"].(string), subject)
				if !reflect.DeepEqual(check["summary"], run["check_run"].(map[string]any)["summary"]) {
					t.Errorf("%s: the overview counts %v, the check run %v", subject, check["summary"], run["check_run"])
				}
				seen["summary"] = true
			}
			if releases := w.read(asset+"/releases?page_size=100", subject); releases != nil {
				all := objects(releases["items"])
				latest := []any{}
				for n := len(all) - 1; n >= 0 && len(latest) < 5; n-- {
					release := pick(all[n], "release_id", "revision_id", "version", "prepared_at", "prepared_by")
					w.revisionSequence(asset, all[n]["revision_id"], subject, release)
					latest = append(latest, release)
				}
				want["releases"], want["release_count"] = latest, float64(len(all))
				seen["releases"] = seen["releases"] || len(all) > 5
			} else {
				seen["no releases"] = true
			}
			got := map[string]any{}
			for member, value := range item {
				got[member] = value
			}
			placed, has := got["placements"]
			delete(got, "placements")
			// Whoever is given placements is given what is blocked, and
			// nobody else.
			if _, blocks := got["blocks"].([]any); blocks != has {
				t.Errorf("%s: %s has blocks %t and placements %t", subject, asset, blocks, has)
			}
			delete(got, "blocks")
			if !reflect.DeepEqual(got, want) {
				t.Errorf("%s: %s reads\n %v\nwant\n %v", subject, asset, got, want)
			}
			wanted := w.placements(asset, subject, gateways)
			if has != (wanted != nil) {
				t.Errorf("%s: %s has placements %t, the single reads %t", subject, asset, has, wanted != nil)
				continue
			}
			byTarget := map[string]any{}
			for _, placement := range objects(placed) {
				byTarget[placement["target_id"].(string)] = placement
				seen["blocked"] = seen["blocked"] || placement["blocked"] == true
				seen["paused"] = seen["paused"] || placement["paused"] != nil
				seen["attention"] = seen["attention"] || placement["route_summary"] == "NEEDS_ATTENTION"
				seen["empty route"] = seen["empty route"] || placement["route_summary"] == "NOT_PUBLISHED"
				seen["withdrawn"] = seen["withdrawn"] || placement["visibility"] == "WITHDRAWN"
				seen["version"] = seen["version"] || placement["version"] != nil
				seen["no version"] = seen["no version"] || placement["active_release_id"] != nil && placement["version"] == nil
			}
			if has && !reflect.DeepEqual(byTarget, wanted) {
				t.Errorf("%s: %s is placed\n %v\nwant\n %v", subject, asset, byTarget, wanted)
			}
		}
	}
	for _, what := range []string{"releases", "no releases", "blocked", "paused", "attention", "withdrawn", "version", "no version", "summary"} {
		if !seen[what] {
			t.Errorf("no caller was shown %q: the comparison proves nothing of it", what)
		}
	}

	// A workspace and a page narrow the board as they narrow the list.
	query := "?page_size=1&workspace_id=" + w.operations
	listed, next := w.page(base+"/assets"+query, "owner")
	board := w.call(http.MethodGet, base+"/release-board"+query, "owner", "")
	w.require(board, http.StatusOK, "")
	token, _ := board.body["next_page_token"].(string)
	if items := objects(board.body["items"]); len(items) != 1 || token == "" || next == "" || !reflect.DeepEqual(items[0]["asset"], any(listed[0])) {
		t.Fatalf("a page of one: %v", board.body)
	}
	second := w.call(http.MethodGet, base+"/release-board"+query+"&page_token="+token, "owner", "")
	if items := objects(second.body["items"]); second.status != http.StatusOK || len(items) != 1 || second.body["next_page_token"] != nil {
		t.Fatalf("the second page: %d %v", second.status, second.body)
	}
	w.require(w.call(http.MethodGet, base+"/release-board?page_token="+next, "owner", ""), http.StatusBadRequest, "PAGE_TOKEN_INVALID")
}

// facts is the activity the single reads of the subject add up to, by
// activity_id.
func (w *workbenchWorld) facts(subject string) map[string]map[string]any {
	base := "/v1/products/" + w.product
	assets := objects(w.read(base+"/assets?page_size=100", subject)["items"])
	portals, gateways := w.destinations(subject, assets)
	facts := map[string]map[string]any{}
	for _, asset := range assets {
		path := base + "/assets/" + asset["api_asset_id"].(string)
		fact := func(kind string, id, at any, members map[string]any) {
			members["activity_id"], members["kind"], members["occurred_at"] = id, kind, at
			members["api_asset_id"], members["asset_name"] = asset["api_asset_id"], asset["display_name"]
			members["workspace_id"] = asset["workspace_id"]
			facts[id.(string)] = members
		}
		for _, revision := range objects(w.read(path+"/revisions?page_size=100", subject)["items"]) {
			imported := pick(revision, "revision_id", "revision_sequence")
			imported["performed_by"] = revision["imported_by"]
			fact("REVISION_IMPORTED", revision["revision_id"], revision["created_at"], imported)
			checks := w.read(path+"/revisions/"+revision["revision_id"].(string)+"/check-runs?page_size=100", subject)
			for _, check := range objects(checks["items"]) {
				members := pick(check, "check_run_id", "revision_id")
				members["check_status"], members["revision_sequence"] = check["status"], revision["revision_sequence"]
				members["performed_by"] = check["requested_by"]
				fact("CHECK_COMPLETED", check["check_run_id"], check["completed_at"], members)
			}
		}
		releases := map[any]map[string]any{}
		for _, release := range objects(w.read(path+"/releases?page_size=100", subject)["items"]) {
			releases[release["release_id"]] = release
			members := pick(release, "release_id", "version", "revision_id")
			members["performed_by"] = release["prepared_by"]
			w.revisionSequence(path, release["revision_id"], subject, members)
			fact("RELEASE_PREPARED", release["release_id"], release["prepared_at"], members)
		}
		described := func(members map[string]any, release any) {
			if read, found := releases[release]; found {
				members["version"], members["revision_id"] = read["version"], read["revision_id"]
				w.revisionSequence(path, read["revision_id"], subject, members)
			}
		}
		changes := func(kind, target string, environment any, slot string) {
			for _, operation := range objects(w.read(slot+"/operations?page_size=100", subject)["items"]) {
				members := pick(operation, "release_id", "action", "reason", "performed_by")
				members["destination"] = map[string]any{"kind": kind, "target_id": target, "environment": environment}
				described(members, operation["release_id"])
				if previous, found := releases[operation["previous_release_id"]]; found {
					members["previous_version"] = previous["version"]
				}
				fact("PUBLICATION_CHANGED", operation["operation_id"], operation["occurred_at"], members)
			}
		}
		for _, portal := range portals {
			target := portal["publication_target_id"].(string)
			changes("PORTAL", target, portal["environment"], base+"/publication-targets/"+target+"/assets/"+last(path))
		}
		for _, gateway := range gateways {
			if gateway["api_asset_id"] != asset["api_asset_id"] {
				continue
			}
			target := gateway["gateway_route_target_id"].(string)
			slot := base + "/gateway-route-targets/" + target + "/assets/" + last(path)
			changes("GATEWAY_ROUTE", target, gateway["environment"], slot)
			for _, route := range objects(w.read(slot, subject)["routes"]) {
				latest, _ := route["latest_submission"].(map[string]any)
				if latest == nil || latest["status"] != "REJECTED" {
					continue
				}
				members := map[string]any{
					"release_id": latest["release_id"], "reason": latest["last_error"], "route_operation_id": route["operation_id"],
					"destination": map[string]any{"kind": "GATEWAY_ROUTE", "target_id": target, "environment": gateway["environment"]},
				}
				described(members, latest["release_id"])
				fact("ROUTE_FAILED", latest["submission_id"], latest["concluded_at"], members)
			}
		}
	}
	return facts
}

// walked is the whole activity of a query, read a page of size at a time,
// each full but the last.
func (w *workbenchWorld) walked(subject, query string, size int) []map[string]any {
	w.t.Helper()
	path := fmt.Sprintf("/v1/products/%s/activity?page_size=%d%s", w.product, size, query)
	var facts []map[string]any
	for target := path; len(facts) < 500; {
		items, next := w.page(target, subject)
		facts = append(facts, items...)
		if next == "" {
			return facts
		}
		if len(items) != size {
			w.t.Fatalf("%s reads a page of %d of %d that is not the last", subject, len(items), size)
		}
		target = path + "&page_token=" + next
	}
	w.t.Fatalf("%s: the activity does not end", subject)
	return nil
}

// newestFirst orders facts as the list does.
func newestFirst(a, b map[string]any) int {
	at := func(fact map[string]any) time.Time {
		parsed, err := time.Parse(time.RFC3339Nano, fact["occurred_at"].(string))
		if err != nil {
			panic(err)
		}
		return parsed
	}
	return cmp.Or(at(b).Compare(at(a)), strings.Compare(b["activity_id"].(string), a["activity_id"].(string)))
}

func TestTheActivityIsWhatTheSingleReadsAnswer(t *testing.T) {
	w := workbenchFor(t)
	path := "/v1/products/" + w.product + "/activity"
	kinds := map[any]int{}
	for _, subject := range workbenchReaders {
		listing := w.call(http.MethodGet, "/v1/products/"+w.product+"/assets", subject, "")
		if listing.status != http.StatusOK {
			got := w.call(http.MethodGet, path, subject, "")
			if got.status != listing.status || got.code() != listing.code() {
				t.Errorf("%s: the activity answers %d %v, the list of assets %d %v", subject, got.status, got.body, listing.status, listing.body)
			}
			continue
		}
		want := slices.SortedFunc(maps.Values(w.facts(subject)), newestFirst)
		got := w.walked(subject, "", 100)
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s reads %d facts, want %d:\n %v\nwant\n %v", subject, len(got), len(want), got, want)
		}
		for _, fact := range got {
			kinds[fact["kind"]]++
		}
		if small := w.walked(subject, "", 7); !reflect.DeepEqual(small, got) {
			t.Errorf("%s: pages of 7 hold %d facts, pages of 100 %d", subject, len(small), len(got))
		}
	}
	for _, kind := range []string{"REVISION_IMPORTED", "CHECK_COMPLETED", "RELEASE_PREPARED", "PUBLICATION_CHANGED", "ROUTE_FAILED"} {
		if kinds[kind] == 0 {
			t.Errorf("no caller was shown %s", kind)
		}
		filtered := w.walked("owner", "&kind="+kind, 3)
		for _, fact := range filtered {
			if fact["kind"] != kind {
				t.Errorf("kind=%s lists %v", kind, fact)
			}
		}
		all := w.walked("owner", "", 100)
		if want := slices.DeleteFunc(all, func(f map[string]any) bool { return f["kind"] != kind }); !reflect.DeepEqual(filtered, want) {
			t.Errorf("kind=%s lists %d facts, want %d", kind, len(filtered), len(want))
		}
	}
	for _, c := range []struct {
		query, member, value string
	}{{"&api_asset_id=" + last(w.own), "api_asset_id", last(w.own)}, {"&workspace_id=" + w.operations, "workspace_id", w.operations}} {
		filtered := w.walked("owner", c.query, 100)
		want := slices.DeleteFunc(w.walked("owner", "", 100), func(f map[string]any) bool { return f[c.member] != c.value })
		if len(filtered) == 0 || !reflect.DeepEqual(filtered, want) {
			t.Errorf("%s lists %d facts, want %d", c.query, len(filtered), len(want))
		}
	}
	w.require(w.call(http.MethodGet, path+"?api_asset_id="+last(w.own), "ops-reader", ""), http.StatusNotFound, "API_ASSET_NOT_FOUND")

	// Facts of one instant are told apart by their identifiers, so that a
	// page may end between any two of them.
	before := w.walked("owner", "", 100)
	tx, err := w.owner.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	const instant = `'2026-12-01T00:00:00.000001Z'`
	for _, statement := range []string{
		`SET LOCAL session_replication_role = replica`,
		`UPDATE contractregistry.source_snapshot SET captured_at = ` + instant,
		`UPDATE policyreview.check_run SET started_at = ` + instant + `, completed_at = ` + instant,
		`UPDATE contractregistry.contract_release SET prepared_at = ` + instant,
		`UPDATE publication.operation SET occurred_at = ` + instant,
		`UPDATE publication.gateway_submission SET concluded_at = ` + instant + ` WHERE concluded_at IS NOT NULL`,
	} {
		if _, err := tx.Exec(t.Context(), statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	one := w.walked("owner", "", 1)
	ids := told(one, "activity_id")
	want := told(before, "activity_id")
	slices.Sort(want)
	slices.Reverse(want)
	if !slices.Equal(ids, want) {
		t.Fatalf("pages of one at one instant:\n %v\nwant\n %v", ids, want)
	}
}
