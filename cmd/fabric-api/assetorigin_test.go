package main

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
)

// providerSource is the smallest contract of an external provider API that
// the rules of its scope pass: it says how the provider is called.
const providerSource = "openapi: 3.1.2\ninfo: {title: Carrier, version: v1}\nx-idp-provider-auth: {auth_scheme: API_KEY}\npaths: {}\n"

func providerAssetRegistration(workspace, key, kind, origin, provider string) string {
	return fmt.Sprintf(`{"workspace_id":%q,"asset_key":%q,"display_name":"Carrier API","domain_key":"carriers","api_kind":%q,"origin":%q,"provider_id":%q}`,
		workspace, key, kind, origin, provider)
}

func TestAnAssetKeepsTheOriginItWasRegisteredWith(t *testing.T) {
	s := start(t, "platform-admin")
	egress := s.register("platform-admin", "idp-egress", "alice")
	wanb := s.createWorkspace(egress, "alice", "wanbexpress")
	s.join(egress, wanb, "alice", "dana", "workspace_maintainer")
	path := "/v1/products/" + egress + "/assets"

	external := s.call(http.MethodPost, path, "dana", providerAssetRegistration(wanb, "wanb-parcels", "HTTP", "EXTERNAL_PROVIDER", "wanbexpress"))
	if external.status != http.StatusCreated || external.body["origin"] != "EXTERNAL_PROVIDER" || external.body["provider_id"] != "wanbexpress" {
		t.Fatalf("external provider API registration: status %d, body %v", external.status, external.body)
	}
	read := s.call(http.MethodGet, external.header.Get("Location"), "dana", "")
	if read.status != http.StatusOK || read.body["origin"] != "EXTERNAL_PROVIDER" || read.body["provider_id"] != "wanbexpress" {
		t.Fatalf("read external provider API: status %d, body %v", read.status, read.body)
	}
	own := s.call(http.MethodPost, path, "dana", assetRegistration(wanb, "tracking-api", "Tracking API", "HTTP"))
	if _, named := own.body["provider_id"]; own.status != http.StatusCreated || own.body["origin"] != "IDP_OWNED" || named {
		t.Fatalf("an asset without an origin is IDP's own: status %d, body %v", own.status, own.body)
	}
	s.expect("an origin goes with a provider exactly when it is external", "dana", []exchange{
		{http.MethodPost, path, providerAssetRegistration(wanb, "own-with-provider", "HTTP", "IDP_OWNED", "wanbexpress"), http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE"},
		{http.MethodPost, path, fmt.Sprintf(`{"workspace_id":%q,"asset_key":"no-provider","display_name":"Carrier API","domain_key":"carriers","api_kind":"HTTP","origin":"EXTERNAL_PROVIDER"}`, wanb), http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE"},
		{http.MethodPost, path, providerAssetRegistration(wanb, "carrier-events", "EVENT", "EXTERNAL_PROVIDER", "wanbexpress"), http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE"},
		{http.MethodPost, path, providerAssetRegistration(wanb, "shouting-provider", "HTTP", "EXTERNAL_PROVIDER", "WanB"), http.StatusBadRequest, "REQUEST_INVALID"},
	})
}

// The API of an external provider is documentation for IDP's own engineers:
// a partner portal never serves it, whoever publishes it.
func TestAnExternalProviderAPIIsPublishedToInternalPortalsOnly(t *testing.T) {
	s := publicationFor(t)
	registered := s.call(http.MethodPost, "/v1/products/"+s.product+"/assets", "maintainer",
		providerAssetRegistration(s.workspace, "wanb-parcels", "HTTP", "EXTERNAL_PROVIDER", "wanbexpress"))
	s.require(registered, http.StatusCreated, "")
	s.asset = registered.header.Get("Location")
	s.revisions = s.asset + "/revisions"
	internal, _ := s.target(internalSandbox, "engineering")
	partner, _ := s.target([2]string{"partner", "sandbox"}, "cargopai-developers")
	_, _, release := s.released(providerSource, "", "1.0.0")

	s.require(s.change(assetSlot(partner, s.asset), "publisher", "ACTIVATE", 0, release, "", "partner"), http.StatusConflict, "ASSET_ORIGIN_MISMATCH")
	if slots := s.count("publication.slot"); slots != 0 {
		t.Fatalf("the refusal left %d slots", slots)
	}
	s.require(s.change(assetSlot(internal, s.asset), "publisher", "ACTIVATE", 0, release, "", "internal"), http.StatusOK, "")
}

// The revision of an external provider API is checked under the rule set of
// its scope: the baseline and what the egress gateway takes. A rule nothing
// waives keeps a release from being prepared; the declaration of how the
// provider is called can be waived for a reason. IDP's own API is checked
// under the baseline alone.
func TestAnExternalProviderAPIIsCheckedForWhatTheGatewayTakes(t *testing.T) {
	s := gatewayFor(t)
	outcomes := func(revisions, revision, check string) map[string]any {
		t.Helper()
		read := s.call(http.MethodGet, revisions+"/"+revision+"/check-runs/"+check, "author", "")
		s.require(read, http.StatusOK, "")
		statuses := map[string]any{}
		for _, raw := range read.body["outcomes"].([]any) {
			item := raw.(map[string]any)
			statuses[item["rule_id"].(string)] = item["status"]
		}
		return statuses
	}
	passed := outcomes(s.revisions, s.revision, s.check)
	if len(passed) != 27 || passed["F04-GOV-029"] != "PASS" || passed["F04-GOV-030"] != "PASS" ||
		passed["F04-GOV-031"] != "PASS" || passed["F04-GOV-032"] != "PASS" {
		t.Fatalf("the WanB contract: %v", passed)
	}

	outside, outsideCheck := s.checkedRevision(strings.Replace(wanbSource, "/providers/wanbexpress/v1/whoami", "/whoami", 1), "")
	if got := outcomes(s.revisions, outside, outsideCheck)["F04-GOV-030"]; got != "FAIL" {
		t.Fatalf("a path outside the provider's entry: %v", got)
	}
	s.require(s.prepare(outside, outsideCheck, "9.0.0", "publisher"), http.StatusConflict, "RELEASE_BLOCKED")

	undeclared, undeclaredCheck := s.checkedRevision(strings.Replace(wanbSource,
		"x-idp-provider-auth: {auth_scheme: API_KEY, credential_in: header, credential_name: Authorization, scheme_prefix: Hc-OweDeveloper}\n", "", 1), "")
	s.require(s.prepare(undeclared, undeclaredCheck, "9.1.0", "publisher"), http.StatusConflict, "WAIVER_REQUIRED")
	s.require(s.prepare(undeclared, undeclaredCheck, "9.1.0", "publisher", waiver{"F04-GOV-031", "the binding is settled with the gateway owner"}),
		http.StatusCreated, "")

	own := s.own + "/revisions"
	imported := s.call(http.MethodPost, own, "author", uploadRevision("openapi.yaml", revisionSource))
	s.require(imported, http.StatusCreated, "")
	checked := s.call(http.MethodPost, own+"/"+imported.id("revision_id")+"/check-runs", "author", "")
	s.require(checked, http.StatusCreated, "")
	ownCheck := checked.body["check_run"].(map[string]any)["check_run_id"].(string)
	if held := outcomes(own, imported.id("revision_id"), ownCheck); len(held) != 23 || held["F04-GOV-030"] != nil {
		t.Fatalf("an API of IDP is held to %d rules, want the 23 of the baseline", len(held))
	}
}
