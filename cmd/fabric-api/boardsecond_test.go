package main

import (
	"net/http"
	"reflect"
	"slices"
	"testing"

	"go.idp.xyz/idp-api-fabric/internal/platform/db"
	publicationdb "go.idp.xyz/idp-api-fabric/internal/publication/adapters/postgres"
	publicationdomain "go.idp.xyz/idp-api-fabric/internal/publication/domain"
)

// board reads the whole board of the product of the fixture: its
// destinations by target and its items by asset.
func (s *releaseFixture) board(subject string) (destinations, items map[string]map[string]any) {
	s.t.Helper()
	got := s.call(http.MethodGet, "/v1/products/"+s.product+"/release-board?page_size=100", subject, "")
	s.require(got, http.StatusOK, "")
	destinations, items = map[string]map[string]any{}, map[string]map[string]any{}
	for _, destination := range objects(got.body["destinations"]) {
		destinations[destination["target_id"].(string)] = destination
	}
	for _, item := range objects(got.body["items"]) {
		items[item["asset"].(map[string]any)["api_asset_id"].(string)] = item
	}
	return destinations, items
}

// The configuration a target was registered for is removed. The board says
// so of that target and of no other, nothing there is served any more, and
// what was published there can still be taken down and blocked.
func TestATargetWhoseConfigurationWasRemovedIsDisabled(t *testing.T) {
	g := gatewayFor(t)
	s := g.releaseFixture
	engineering, config := s.target(internalSandbox, "engineering")
	s.target([2]string{"internal", "production"}, "production")
	partners, partnerConfig := s.target([2]string{"partner", "sandbox"}, "partner-developers")
	s.require(s.securityRole("guard", "security_admin", "owner"), http.StatusCreated, "")
	s.require(s.securityRole("clearer", "security_reviewer", "owner"), http.StatusCreated, "")
	slot := engineering + "/assets/" + last(s.asset)
	second := s.prepare(g.revision, g.check, "1.0.1", "publisher")
	s.require(second, http.StatusCreated, "")
	s.require(s.change(slot, "publisher", "ACTIVATE", 0, g.release, "", "first"), http.StatusOK, "")
	s.require(s.change(slot, "publisher", "ACTIVATE", 1, second.id("release_id"), "", "second"), http.StatusOK, "")
	s.require(s.call(http.MethodGet, slot+"/artifact", "author", ""), http.StatusOK, "")

	disabled := func() []string {
		t.Helper()
		destinations, _ := s.board("publisher")
		var targets []string
		for id, destination := range destinations {
			if value, given := destination["disabled"]; given {
				if value != true {
					t.Fatalf("disabled is %v", value)
				}
				targets = append(targets, id)
			}
		}
		slices.Sort(targets)
		return targets
	}
	if got := disabled(); got != nil {
		t.Fatalf("disabled before any removal: %v", got)
	}
	s.require(s.call(http.MethodDelete, config, "owner", ""), http.StatusNoContent, "")
	if got := disabled(); !slices.Equal(got, []string{last(engineering)}) {
		t.Fatalf("disabled %v, want the engineering target", got)
	}
	s.require(s.call(http.MethodDelete, partnerConfig, "owner", ""), http.StatusNoContent, "")
	want := []string{last(engineering), last(partners)}
	slices.Sort(want)
	if got := disabled(); !slices.Equal(got, want) {
		t.Fatalf("disabled %v, want %v", got, want)
	}
	// Configuring the pair again is another configuration, which the
	// target was not registered for.
	s.require(s.call(http.MethodPost, "/v1/products/"+s.product+"/audience-configs", "owner",
		jsonBody(map[string]string{"audience": "internal", "environment": "sandbox"})), http.StatusCreated, "")
	if got := disabled(); !slices.Equal(got, want) {
		t.Fatalf("disabled after the pair was configured again: %v", got)
	}

	for _, reader := range []string{"author", "publisher", "owner"} {
		s.require(s.call(http.MethodGet, slot+"/artifact", reader, ""), http.StatusNotFound, "AUDIENCE_CONFIG_NOT_FOUND")
	}
	s.require(s.change(slot, "publisher", "ACTIVATE", 2, g.release, "", "again"), http.StatusNotFound, "AUDIENCE_CONFIG_NOT_FOUND")
	s.require(s.change(slot, "publisher", "RESTORE", 2, g.release, "back", "restore"), http.StatusNotFound, "AUDIENCE_CONFIG_NOT_FOUND")
	block := s.call(http.MethodPost, engineering+"/access-blocks", "guard", jsonBody(map[string]string{"reason": "incident"}))
	s.require(block, http.StatusCreated, "")
	s.require(s.change(slot, "publisher", "WITHDRAW", 2, "", "retired", "down"), http.StatusOK, "")
	s.require(s.call(http.MethodPost, block.header.Get("Location")+"/clearance", "clearer", jsonBody(map[string]string{"reason": "done"})),
		http.StatusOK, "")
}

// blocks says of an asset on a target what the admission's HasBlock says, for
// every release and for none, on destinations with a slot and without.
func TestTheBoardsBlocksAreWhatTheAdmissionRefuses(t *testing.T) {
	g := gatewayFor(t)
	s := g.releaseFixture
	engineering, _ := s.target(internalSandbox, "engineering")
	production, _ := s.target([2]string{"internal", "production"}, "production")
	third, _ := s.target([2]string{"partner", "sandbox"}, "partner-developers")
	s.require(s.securityRole("guard", "security_admin", "owner"), http.StatusCreated, "")
	s.require(s.securityRole("clearer", "security_reviewer", "owner"), http.StatusCreated, "")
	second := s.prepare(g.revision, g.check, "1.0.1", "publisher")
	s.require(second, http.StatusCreated, "")
	own := &releaseFixture{reviewFixture: &reviewFixture{
		stack: s.stack, product: s.product, workspace: s.workspace, revisions: g.own + "/revisions",
	}, asset: g.own}
	_, _, other := own.released(revisionSource, "", "1.0.0")
	releases := map[string][]string{last(s.asset): {"", g.release, second.id("release_id")}, last(own.asset): {"", other}}
	targets := []string{last(engineering), last(production), last(third), last(g.target)}

	block := func(target string, members map[string]string) string {
		t.Helper()
		members["reason"] = "incident"
		got := s.call(http.MethodPost, "/v1/products/"+s.product+"/publication-targets/"+target+"/access-blocks", "guard", jsonBody(members))
		s.require(got, http.StatusCreated, "")
		return got.header.Get("Location")
	}
	asset := last(s.asset)
	// The whole of production; on engineering one release, and the asset
	// besides; all of the gateway target; on the partner target a release of the other
	// asset, and a block that was cleared.
	block(targets[1], map[string]string{})
	block(targets[1], map[string]string{"api_asset_id": asset, "release_id": g.release})
	block(targets[0], map[string]string{"api_asset_id": asset, "release_id": second.id("release_id")})
	block(targets[0], map[string]string{"api_asset_id": asset})
	block(targets[3], map[string]string{})
	block(targets[2], map[string]string{"api_asset_id": last(own.asset), "release_id": other})
	cleared := block(targets[2], map[string]string{"api_asset_id": asset})
	s.require(s.call(http.MethodPost, cleared+"/clearance", "clearer", jsonBody(map[string]string{"reason": "done"})), http.StatusOK, "")

	database, err := db.Open(t.Context(), s.database.Application)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(database.Close)
	store := publicationdb.NewStore(database.Framework)
	for _, subject := range []string{"publisher", "guard"} {
		_, items := s.board(subject)
		for asset, ids := range releases {
			listed, given := items[asset]["blocks"].([]any)
			if !given {
				t.Fatalf("%s: the item of %s has no blocks: %v", subject, asset, items[asset])
			}
			for _, target := range targets {
				for _, release := range ids {
					want, err := store.HasBlock(t.Context(), publicationdomain.Target{ID: target, ProductID: s.product}, asset, release)
					if err != nil {
						t.Fatal(err)
					}
					// The gateway route target is a destination of one asset
					// and is not named to the other.
					if target == targets[3] && asset != last(s.asset) {
						want = false
					}
					got := slices.ContainsFunc(objects(listed), func(entry map[string]any) bool {
						return entry["target_id"] == target && (entry["release_id"] == nil || entry["release_id"] == release)
					})
					if got != want {
						t.Errorf("%s: asset %s, target %s, release %q: blocks says %t, the admission %t", subject, asset, target, release, got, want)
					}
				}
			}
		}
		// Each pair once, the whole asset on a target before its releases,
		// and nothing of who or why.
		var onEngineering []map[string]any
		for _, entry := range objects(items[asset]["blocks"]) {
			if entry["target_id"] == targets[0] {
				onEngineering = append(onEngineering, entry)
			}
		}
		want := []map[string]any{{"target_id": targets[0]}, {"target_id": targets[0], "release_id": second.id("release_id")}}
		if !reflect.DeepEqual(onEngineering, want) {
			t.Errorf("%s: on engineering %v, want %v", subject, onEngineering, want)
		}
	}
}
