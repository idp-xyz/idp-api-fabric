package domain

import (
	"errors"
	"testing"
	"time"
)

func TestAnAssetIsIDPsOwnOrAnExternalProvidersHTTPAPI(t *testing.T) {
	const (
		id        AssetID     = "4a6bfe1e-3f4d-4c43-9a43-0d8e3f6f1a01"
		product   ProductID   = "4a6bfe1e-3f4d-4c43-9a43-0d8e3f6f1a02"
		workspace WorkspaceID = "4a6bfe1e-3f4d-4c43-9a43-0d8e3f6f1a03"
	)
	caller, now := Principal{Issuer: "https://idp.test", Subject: "dana"}, time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC)
	register := func(kind Kind, origin Origin, provider ProviderID) (Asset, error) {
		return Register(id, product, workspace, "wanb-parcels", "WanB parcels", "shipping", kind, origin, provider, caller, now)
	}

	own, err := register(KindEvent, OriginIDPOwned, "")
	if err != nil || own.Origin != OriginIDPOwned || own.ProviderID != "" {
		t.Fatalf("IDP's own event API: %+v, %v", own, err)
	}
	external, err := register(KindHTTP, OriginExternalProvider, "wanbexpress")
	if err != nil || external.Origin != OriginExternalProvider || external.ProviderID != "wanbexpress" {
		t.Fatalf("external provider API: %+v, %v", external, err)
	}
	for name, refused := range map[string]struct {
		kind     Kind
		origin   Origin
		provider ProviderID
	}{
		"no origin":                          {KindHTTP, "", ""},
		"an unknown origin":                  {KindHTTP, "PARTNER", ""},
		"IDP's own API naming a provider":    {KindHTTP, OriginIDPOwned, "wanbexpress"},
		"an external API without a provider": {KindHTTP, OriginExternalProvider, ""},
		"a provider the gateway refuses":     {KindHTTP, OriginExternalProvider, "WanB"},
		"a one letter provider":              {KindHTTP, OriginExternalProvider, "w"},
		"an external event API":              {KindEvent, OriginExternalProvider, "wanbexpress"},
	} {
		if _, err := register(refused.kind, refused.origin, refused.provider); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: registered, error %v", name, err)
		}
	}
}
