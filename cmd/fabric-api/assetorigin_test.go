package main

import (
	"fmt"
	"net/http"
	"testing"
)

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
	_, _, release := s.released(revisionSource, "", "1.0.0")

	s.require(s.change(assetSlot(partner, s.asset), "publisher", "ACTIVATE", 0, release, "", "partner"), http.StatusConflict, "ASSET_ORIGIN_MISMATCH")
	if slots := s.count("publication.slot"); slots != 0 {
		t.Fatalf("the refusal left %d slots", slots)
	}
	s.require(s.change(assetSlot(internal, s.asset), "publisher", "ACTIVATE", 0, release, "", "internal"), http.StatusOK, "")
}
