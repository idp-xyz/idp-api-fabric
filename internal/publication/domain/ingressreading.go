package domain

import (
	"errors"
	"slices"
	"strings"
	"time"
)

// IngressExcerptFormat names the form of the excerpt the gateway makes.
const IngressExcerptFormat = "idp-ingress-target/v1"

// Why the gateway's excerpt of a pool was not read.
const (
	ReadingUnsupported = "UNSUPPORTED"
	ReadingUnreachable = "UNREACHABLE"
	ReadingInvalid     = "INVALID"
)

var (
	// ErrExcerptUnsupported says the gateway has no excerpt to give: an
	// older build, or a pool that is no ingress.
	ErrExcerptUnsupported = errors.New("the gateway does not give the excerpt of its pool")
	// ErrExcerptInvalid says an answer is not an excerpt.
	ErrExcerptInvalid = errors.New("the answer of the gateway is not an excerpt of an ingress pool")
)

// IngressExcerpt is what the gateway says of an ingress pool, in the form a
// target is registered with.
type IngressExcerpt struct {
	Pool               string           `json:"gateway_pool"`
	GatewayEnvironment string           `json:"gateway_environment"`
	Backends           []ExcerptBackend `json:"backends"`
}

// ExcerptBackend is one application of an excerpt.
type ExcerptBackend struct {
	Key            string         `json:"backend_key"`
	PublicHostname string         `json:"public_hostname"`
	ServiceRef     string         `json:"backend_service_ref"`
	PathPrefixes   []string       `json:"path_prefixes"`
	Methods        []string       `json:"methods"`
	Handwritten    []IngressRoute `json:"handwritten_routes"`
}

// Target is the target the excerpt would register for the endpoint of the key,
// so that ValidateIngressTarget judges both by the same rules.
func (e IngressExcerpt) Target(gatewayKey string) IngressTarget {
	environment := "sandbox"
	if e.GatewayEnvironment == "PROD" {
		environment = "production"
	}
	target := IngressTarget{
		Target:     Target{Environment: environment},
		GatewayKey: gatewayKey, Pool: e.Pool, GatewayEnvironment: e.GatewayEnvironment,
	}
	for _, b := range e.Backends {
		target.Backends = append(target.Backends, IngressBackend{
			Key: b.Key, PublicHostname: b.PublicHostname, ServiceRef: b.ServiceRef,
			PathPrefixes: b.PathPrefixes, Methods: b.Methods, Handwritten: b.Handwritten,
		})
	}
	return target
}

// IngressReading is what Fabric last read of a pool from its gateway.
type IngressReading struct {
	// Excerpt is nil, and ReadAt zero, while no read succeeded.
	Excerpt    *IngressExcerpt
	Generation int64
	ReadAt     time.Time
	// Failure is the reason of the latest read that failed, at FailedAt.
	Failure  string
	FailedAt time.Time
}

// Failing is the reason the latest read failed, empty where it succeeded or
// none was made.
func (r IngressReading) Failing() string {
	if r.FailedAt.After(r.ReadAt) {
		return r.Failure
	}
	return ""
}

// Differs says whether an excerpt says something else than the one registered
// for the target. The order of its lists says nothing.
func (t IngressTarget) Differs(e IngressExcerpt) bool {
	read := e.Target(t.GatewayKey)
	return t.Pool != read.Pool || t.GatewayEnvironment != read.GatewayEnvironment ||
		!slices.Equal(described(t.Backends), described(read.Backends))
}

// described is one line per thing an excerpt says of the backends, sorted.
func described(backends []IngressBackend) []string {
	var lines []string
	add := func(parts ...string) { lines = append(lines, strings.Join(parts, "\x00")) }
	for _, b := range backends {
		add(b.Key, "backend", b.PublicHostname, b.ServiceRef)
		for _, prefix := range b.PathPrefixes {
			add(b.Key, "prefix", prefix)
		}
		for _, method := range b.Methods {
			add(b.Key, "method", method)
		}
		for _, route := range b.Handwritten {
			for _, method := range route.Methods {
				add(b.Key, "route", method, route.Path)
			}
		}
	}
	slices.Sort(lines)
	return lines
}
