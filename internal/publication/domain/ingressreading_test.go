package domain

import (
	"testing"
	"time"
)

func TestAnExcerptDiffersByWhatItSaysNotByItsOrder(t *testing.T) {
	registered := IngressTarget{Pool: "ingress-test", GatewayEnvironment: "TEST", Backends: []IngressBackend{
		{Key: "shop", PublicHostname: "api.example.test", ServiceRef: "service:shop/api",
			PathPrefixes: []string{"/api", "/v2"}, Methods: []string{"GET", "POST"},
			Handwritten: []IngressRoute{{Path: "/api/orders", Methods: []string{"GET", "POST"}}, {Path: "/api/items", Methods: []string{"GET"}}},
			AssetID:     "bound"},
		{Key: "orders", PublicHostname: "api.example.test", ServiceRef: "service:orders/api", PathPrefixes: []string{"/"}},
	}}
	same := func() IngressExcerpt {
		return IngressExcerpt{Pool: "ingress-test", GatewayEnvironment: "TEST", Backends: []ExcerptBackend{
			{Key: "orders", PublicHostname: "api.example.test", ServiceRef: "service:orders/api", PathPrefixes: []string{"/"},
				Methods: []string{}, Handwritten: []IngressRoute{}},
			{Key: "shop", PublicHostname: "api.example.test", ServiceRef: "service:shop/api",
				PathPrefixes: []string{"/v2", "/api"}, Methods: []string{"POST", "GET"},
				Handwritten: []IngressRoute{{Path: "/api/items", Methods: []string{"GET"}}, {Path: "/api/orders", Methods: []string{"POST", "GET"}}}},
		}}
	}
	if registered.Differs(same()) {
		t.Error("the same excerpt in another order differs")
	}
	for name, change := range map[string]func(*IngressExcerpt){
		"another pool":     func(e *IngressExcerpt) { e.Pool = "ingress-test-b" },
		"a backend left":   func(e *IngressExcerpt) { e.Backends = e.Backends[1:] },
		"a host":           func(e *IngressExcerpt) { e.Backends[0].PublicHostname = "other.example.test" },
		"a service":        func(e *IngressExcerpt) { e.Backends[0].ServiceRef = "service:orders/next" },
		"a prefix":         func(e *IngressExcerpt) { e.Backends[1].PathPrefixes = []string{"/api"} },
		"a method":         func(e *IngressExcerpt) { e.Backends[1].Methods = []string{"GET"} },
		"a route by hand":  func(e *IngressExcerpt) { e.Backends[1].Handwritten = e.Backends[1].Handwritten[1:] },
		"a method by hand": func(e *IngressExcerpt) { e.Backends[1].Handwritten[0].Methods = []string{"DELETE"} },
		"a route moved over": func(e *IngressExcerpt) {
			e.Backends[0].Handwritten, e.Backends[1].Handwritten = e.Backends[1].Handwritten, nil
		},
	} {
		excerpt := same()
		change(&excerpt)
		if !registered.Differs(excerpt) {
			t.Errorf("%s: does not differ", name)
		}
	}
}

func TestAFailureStandsOnlyWhileItIsNewerThanTheRead(t *testing.T) {
	now := time.Date(2026, 12, 24, 0, 0, 0, 0, time.UTC)
	for _, c := range []struct {
		reading IngressReading
		want    string
	}{
		{IngressReading{}, ""},
		{IngressReading{ReadAt: now}, ""},
		{IngressReading{Failure: ReadingInvalid, FailedAt: now}, ReadingInvalid},
		{IngressReading{ReadAt: now, Failure: ReadingInvalid, FailedAt: now.Add(-time.Second)}, ""},
		{IngressReading{ReadAt: now, Failure: ReadingInvalid, FailedAt: now.Add(time.Second)}, ReadingInvalid},
	} {
		if got := c.reading.Failing(); got != c.want {
			t.Errorf("%+v: %q, want %q", c.reading, got, c.want)
		}
	}
}
