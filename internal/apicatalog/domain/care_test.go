package domain

import (
	"errors"
	"testing"
	"time"
)

func careAsset(t *testing.T) Asset {
	t.Helper()
	asset, err := Register("4a6bfe1e-3f4d-4c43-9a43-0d8e3f6f1a01", "4a6bfe1e-3f4d-4c43-9a43-0d8e3f6f1a02",
		"4a6bfe1e-3f4d-4c43-9a43-0d8e3f6f1a03", "parcels", "Parcels", "shipping", KindHTTP, OriginIDPOwned, "",
		Principal{Issuer: "https://idp.test", Subject: "dana"}, time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	return asset
}

func TestTheLifecycleChangesOnlyInTheAllowedWays(t *testing.T) {
	all := []Lifecycle{Experimental, Stable, Deprecated, Retired}
	allowed := map[[2]Lifecycle]bool{
		{Experimental, Stable}: true, {Stable, Experimental}: true,
		{Experimental, Deprecated}: true, {Stable, Deprecated}: true, {Deprecated, Stable}: true,
		{Deprecated, Deprecated}: true,
		{Experimental, Retired}:  true, {Stable, Retired}: true, {Deprecated, Retired}: true,
		{Retired, Experimental}: true, {Retired, Stable}: true, {Retired, Deprecated}: true,
	}
	by, now := Principal{Issuer: "https://idp.test", Subject: "dana"}, time.Date(2026, 12, 23, 23, 0, 0, 0, time.UTC)
	for _, from := range all {
		for _, to := range all {
			asset := careAsset(t)
			asset.Lifecycle = from
			change := LifecycleChange{To: to}
			if to == Deprecated || to == Retired {
				change.Reason = "because"
			}
			moved, _, err := asset.Move(change, by, now)
			if allowed[[2]Lifecycle{from, to}] {
				if err != nil || moved.Lifecycle != to || moved.Version != asset.Version+1 || moved.Note.ChangedBy != by {
					t.Errorf("%s to %s: %+v, %v", from, to, moved, err)
				}
			} else if !errors.Is(err, ErrTransition) {
				t.Errorf("%s to %s: %v, want it refused", from, to, err)
			}
		}
	}
}

func TestEndingAnAssetSaysWhy(t *testing.T) {
	now := time.Date(2026, 12, 23, 23, 0, 0, 0, time.UTC)
	for name, c := range map[string]struct {
		change LifecycleChange
		valid  bool
	}{
		"deprecated without a reason":        {LifecycleChange{To: Deprecated}, false},
		"retired without a reason":           {LifecycleChange{To: Retired}, false},
		"a sunset today":                     {LifecycleChange{To: Deprecated, Reason: "r", SunsetDate: "2026-12-23"}, true},
		"a sunset yesterday":                 {LifecycleChange{To: Deprecated, Reason: "r", SunsetDate: "2026-12-22"}, false},
		"retired after its sunset":           {LifecycleChange{To: Retired, Reason: "r", SunsetDate: "2026-12-22"}, true},
		"a sunset of a stable asset":         {LifecycleChange{To: Stable, SunsetDate: "2027-01-01"}, false},
		"a replacement of a stable asset":    {LifecycleChange{To: Stable, Replacement: "4a6bfe1e-3f4d-4c43-9a43-0d8e3f6f1a09"}, false},
		"a reason of spaces around":          {LifecycleChange{To: Retired, Reason: " r"}, false},
		"a sunset that is no date":           {LifecycleChange{To: Deprecated, Reason: "r", SunsetDate: "soon"}, false},
		"a lifecycle there is not":           {LifecycleChange{To: "GONE"}, false},
		"back to stable with nothing to say": {LifecycleChange{To: Stable}, true},
		"gateway routes of a retirement":     {LifecycleChange{To: Retired, Reason: "r", GatewayRoutesRemoved: true}, true},
		"gateway routes of a deprecation":    {LifecycleChange{To: Deprecated, Reason: "r", GatewayRoutesRemoved: true}, false},
	} {
		_, _, err := careAsset(t).Move(c.change, Principal{}, now)
		if (err == nil) != c.valid || err != nil && !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestADeprecationIsSaidAnew(t *testing.T) {
	by, then := Principal{Issuer: "https://idp.test", Subject: "dana"}, time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC)
	said := LifecycleChange{To: Deprecated, Reason: "r", SunsetDate: "2026-12-10"}
	deprecated, _, err := careAsset(t).Move(said, by, then)
	if err != nil {
		t.Fatal(err)
	}
	later := then.AddDate(0, 1, 0)
	same, changed, err := deprecated.Move(said, by, later)
	if err != nil || changed || same.Version != deprecated.Version || same.Note != deprecated.Note {
		t.Fatalf("the same words: %+v, %t, %v", same, changed, err)
	}
	// The date has passed: it may stay, and another passed one may not come.
	said.Reason = "another reason"
	reworded, changed, err := deprecated.Move(said, by, later)
	if err != nil || !changed || reworded.Version != deprecated.Version+1 || reworded.Note.Reason != said.Reason {
		t.Fatalf("another reason: %+v, %t, %v", reworded, changed, err)
	}
	said.SunsetDate = "2026-12-11"
	if _, _, err := deprecated.Move(said, by, later); !errors.Is(err, ErrSunsetPast) {
		t.Fatalf("another passed date: %v", err)
	}
}

func TestADescriptionIsReplacedAsAWhole(t *testing.T) {
	asset := careAsset(t)
	same, changed, err := asset.Describe(asset.Description())
	if err != nil || changed || same.Version != 1 {
		t.Fatalf("the same description: %+v, %t, %v", same, changed, err)
	}
	next := Description{DisplayName: "Parcels", DomainKey: "shipping", Contact: "企业微信群：物流接口",
		Responsible: Principal{Issuer: "https://idp.test", Subject: "mia"}}
	described, changed, err := asset.Describe(next)
	if err != nil || !changed || described.Version != 2 || described.Description() != next || described.Key != asset.Key {
		t.Fatalf("another description: %+v, %t, %v", described, changed, err)
	}
	long := make([]rune, 201)
	for i := range long {
		long[i] = '字'
	}
	for name, bad := range map[string]Description{
		"no name":         {DomainKey: "shipping"},
		"half a person":   {DisplayName: "P", DomainKey: "shipping", Responsible: Principal{Subject: "mia"}},
		"a long contact":  {DisplayName: "P", DomainKey: "shipping", Contact: string(long)},
		"two lines":       {DisplayName: "P", DomainKey: "shipping", Contact: "a\nb"},
		"a domain in CJK": {DisplayName: "P", DomainKey: "物流"},
	} {
		if _, _, err := asset.Describe(bad); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", name, err)
		}
	}
}
