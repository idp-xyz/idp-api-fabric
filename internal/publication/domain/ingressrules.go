package domain

import (
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"
)

var (
	ErrBackendNotFound = errors.New("the ingress target has no such backend")
	ErrBackendBound    = errors.New("a backend that is bound to an asset cannot leave the excerpt")

	ingressPool    = regexp.MustCompile(IngressPoolPattern)
	backendKey     = regexp.MustCompile(BackendKeyPattern)
	backendService = regexp.MustCompile(BackendServicePattern)
	publicBaseURL  = regexp.MustCompile(PublicBaseURLPattern)
	pathPrefix     = regexp.MustCompile(`^(/|(/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+)$`)
	closure        = regexp.MustCompile(`^(GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE) /[^ ]*$`)
	anyTemplate    = regexp.MustCompile(`\{[^{}/]+\}`)
)

const (
	maxBackends       = 64
	maxPathPrefixes   = 64
	maxHandwritten    = 1000
	maxPathPrefix     = 512
	maxClosures       = 1000
	maxRoutePath      = 2048
	maxServiceHost    = 253
	maxGatewayPoolLen = 64
)

// The reasons Fabric gives of its own for what the scope of a backend does
// not take.
const (
	ReasonPathNotOpened    = "path_not_opened"
	ReasonMethodNotOpened  = "method_not_opened"
	ReasonHandwrittenClose = "handwritten_route_would_close"
)

// Ref is the target_id of the sets sent for the target.
func (t IngressTarget) Ref() string { return "fabric-target:" + t.ID }

// Backend returns the backend of the key.
func (t IngressTarget) Backend(key string) (IngressBackend, bool) {
	for _, backend := range t.Backends {
		if backend.Key == key {
			return backend, true
		}
	}
	return IngressBackend{}, false
}

// BoundTo returns the backend the asset is bound to.
func (t IngressTarget) BoundTo(assetID string) (IngressBackend, bool) {
	for _, backend := range t.Backends {
		if assetID != "" && backend.AssetID == assetID {
			return backend, true
		}
	}
	return IngressBackend{}, false
}

// ValidateIngressTarget holds a target to the forms of the excerpt: its pool
// is of the environment it names, PROD exactly for production.
func ValidateIngressTarget(t IngressTarget) error {
	pool := ingressPool.FindStringSubmatch(t.Pool)
	switch {
	case !gatewayKey.MatchString(t.GatewayKey), pool == nil, len(t.Pool) > maxGatewayPoolLen,
		strings.ToUpper(pool[1]) != t.GatewayEnvironment,
		(t.GatewayEnvironment == "PROD") != (t.Environment == "production"),
		t.Environment != "sandbox" && t.Environment != "production",
		t.PublicBaseURL != "" && (len(t.PublicBaseURL) > MaxPublicBaseURL || !publicBaseURL.MatchString(t.PublicBaseURL)),
		len(t.Backends) == 0, len(t.Backends) > maxBackends:
		return ErrInvalid
	}
	keys := map[string]bool{}
	for _, b := range t.Backends {
		if keys[b.Key] || !b.valid() {
			return ErrInvalid
		}
		keys[b.Key] = true
	}
	return nil
}

func (b IngressBackend) valid() bool {
	if !backendKey.MatchString(b.Key) || len(b.PublicHostname) > maxServiceHost || !publicHost.MatchString(b.PublicHostname) ||
		!backendService.MatchString(b.ServiceRef) || len(b.PathPrefixes) == 0 || len(b.PathPrefixes) > maxPathPrefixes ||
		len(b.Handwritten) > maxHandwritten || repeats(b.PathPrefixes) || repeats(b.Methods) {
		return false
	}
	for _, prefix := range b.PathPrefixes {
		if len(prefix) > maxPathPrefix || !pathPrefix.MatchString(prefix) {
			return false
		}
	}
	for _, method := range b.Methods {
		if !routeMethods[method] {
			return false
		}
	}
	for _, route := range b.Handwritten {
		if !strings.HasPrefix(route.Path, "/") || len(route.Path) > maxRoutePath || len(route.Methods) == 0 || repeats(route.Methods) {
			return false
		}
		for _, method := range route.Methods {
			if !routeMethods[method] {
				return false
			}
		}
	}
	return true
}

func repeats(values []string) bool {
	sorted := slices.Sorted(slices.Values(values))
	return len(slices.Compact(sorted)) != len(values)
}

// Reconfigure returns the target with the excerpt and the public address of
// next, on the version expected. The pool and its environment stay. A backend
// keeps what is bound to it and what was read of it, and one that is bound
// stays.
func (t IngressTarget) Reconfigure(next IngressTarget, expectedVersion int64) (IngressTarget, error) {
	if expectedVersion != t.ConfigurationVersion {
		return IngressTarget{}, ErrConfiguration
	}
	if next.Pool != t.Pool || next.GatewayEnvironment != t.GatewayEnvironment {
		return IngressTarget{}, ErrInvalid
	}
	configured := t
	configured.PublicBaseURL, configured.ConfigurationVersion = next.PublicBaseURL, t.ConfigurationVersion+1
	configured.Backends = slices.Clone(next.Backends)
	for i := range configured.Backends {
		b := &configured.Backends[i]
		before, _ := t.Backend(b.Key)
		b.AssetID, b.Serving = before.AssetID, before.Serving
		b.TookEffect, b.Uncertain = before.TookEffect, before.Uncertain
	}
	for _, before := range t.Backends {
		if _, kept := configured.Backend(before.Key); !kept && before.AssetID != "" {
			return IngressTarget{}, ErrBackendBound
		}
	}
	if err := ValidateIngressTarget(configured); err != nil {
		return IngressTarget{}, err
	}
	return configured, nil
}

// Bind returns the target with the asset bound to the backend, or with
// nothing bound to it where assetID is empty, at the next version.
func (t IngressTarget) Bind(key, assetID string, expectedVersion int64) (IngressTarget, error) {
	if expectedVersion != t.ConfigurationVersion {
		return IngressTarget{}, ErrConfiguration
	}
	bound := t
	bound.Backends = slices.Clone(t.Backends)
	for i := range bound.Backends {
		if bound.Backends[i].Key == key {
			bound.Backends[i].AssetID = assetID
			bound.ConfigurationVersion++
			return bound, nil
		}
	}
	return IngressTarget{}, ErrBackendNotFound
}

// Served is what the backend serves as far as Fabric knows: what the gateway
// was last read to serve, or, where it was not read and nothing of Fabric ever
// took effect, the routes written by hand as the excerpt says them. It is nil
// where a set took effect and the status was not read since, and while the
// gateway has not decided on a set.
func (b IngressBackend) Served() *IngressServing {
	if b.Uncertain {
		return nil
	}
	if b.Serving != nil || b.TookEffect {
		return b.Serving
	}
	if len(b.Handwritten) == 0 {
		return &IngressServing{Source: ServingNone}
	}
	return &IngressServing{Source: ServingHandwritten, RouteCount: len(b.Handwritten)}
}

// ByHand says that no set of Fabric is in place of the routes written by hand,
// as far as Fabric knows, so that a publication is the first one.
func (b IngressBackend) ByHand() bool {
	if b.Serving != nil {
		return b.Serving.Source == ServingHandwritten
	}
	return !b.TookEffect
}

// InEffectOperations counts the operations the backend serves, nil where
// Fabric cannot know. inEffect is the submission of the set in effect on the
// slot of the asset, if there is one.
func (b IngressBackend) InEffectOperations(inEffect *Submission) *int {
	served := b.Served()
	var routes []IngressRoute
	switch {
	case b.Uncertain:
		return nil
	case b.ByHand():
		routes = b.Handwritten
	case served != nil && served.Source == ServingNone:
	case inEffect != nil && (served == nil || served.ReleaseID == inEffect.ReleaseID):
		routes = inEffect.Routes
	default:
		return nil
	}
	count := OperationCount(routes)
	return &count
}

// OperationCount counts the methods over all routes.
func OperationCount(routes []IngressRoute) int {
	count := 0
	for _, route := range routes {
		count += len(route.Methods)
	}
	return count
}

// Routes are the set of a contract: a route per path in the order of the
// contract, its methods sorted.
func (c Contract) Routes() []IngressRoute {
	routes := []IngressRoute{}
	at := map[string]int{}
	for _, operation := range c.Operations {
		i, found := at[operation.Path]
		if !found {
			i = len(routes)
			at[operation.Path] = i
			routes = append(routes, IngressRoute{Path: operation.Path})
		}
		routes[i].Methods = append(routes[i].Methods, operation.Method)
	}
	for i := range routes {
		slices.Sort(routes[i].Methods)
	}
	return routes
}

// Covers says that a path is under one of the prefixes, segment by segment. A
// prefix has no template, so a template of the path is under none of its
// segments.
func Covers(prefixes []string, path string) bool {
	path = strings.TrimSuffix(path, "/")
	return slices.ContainsFunc(prefixes, func(prefix string) bool {
		return prefix == "/" || path == prefix || strings.HasPrefix(path, prefix+"/")
	})
}

// OutOfScope are the problems of routes outside what the backend opens.
func (b IngressBackend) OutOfScope(routes []IngressRoute) []RouteProblem {
	var problems []RouteProblem
	for _, route := range routes {
		if !Covers(b.PathPrefixes, route.Path) {
			problems = append(problems, RouteProblem{Reason: ReasonPathNotOpened, Path: route.Path})
		}
		for _, method := range route.Methods {
			if len(b.Methods) > 0 && !slices.Contains(b.Methods, method) {
				problems = append(problems, RouteProblem{Reason: ReasonMethodNotOpened, Path: route.Path, Method: method})
			}
		}
	}
	return problems
}

// served is a method on a path shape, by which two routes are the same one.
type served struct{ method, shape string }

func servedBy(routes []IngressRoute, template *regexp.Regexp) map[served]bool {
	result := map[served]bool{}
	for _, route := range routes {
		for _, method := range route.Methods {
			result[served{method, template.ReplaceAllString(route.Path, "{}")}] = true
		}
	}
	return result
}

// Closures are the routes written by hand that the set does not serve, by
// method and shape, one per method with the path written by hand.
func (b IngressBackend) Closures(routes []IngressRoute) []RouteProblem {
	kept := servedBy(routes, anyTemplate)
	var closed []RouteProblem
	for _, route := range b.Handwritten {
		for _, method := range route.Methods {
			if !kept[served{method, anyTemplate.ReplaceAllString(route.Path, "{}")}] {
				closed = append(closed, RouteProblem{Reason: ReasonHandwrittenClose, Path: route.Path, Method: method})
			}
		}
	}
	return closed
}

// Unacknowledged are the closures that no acknowledgement names. Paths are
// compared by shape, as the gateway compares them.
func Unacknowledged(closed []RouteProblem, acknowledged []string) []RouteProblem {
	named := map[served]bool{}
	for _, item := range acknowledged {
		if method, path, ok := strings.Cut(item, " "); ok {
			named[served{method, anyTemplate.ReplaceAllString(path, "{}")}] = true
		}
	}
	var left []RouteProblem
	for _, c := range closed {
		if !named[served{c.Method, anyTemplate.ReplaceAllString(c.Path, "{}")}] {
			left = append(left, c)
		}
	}
	return left
}

// Differences are what a set opens and closes against the one in effect, by
// method and shape, and how many stay. named gives the operations of the
// routes in effect where they are known.
func Differences(next []PreviewRoute, current []IngressRoute, named []PreviewRoute) (opened, closed []PreviewRoute, kept int) {
	shape := func(method, path string) served { return served{method, anyTemplate.ReplaceAllString(path, "{}")} }
	before := servedBy(current, anyTemplate)
	known := map[served]PreviewRoute{}
	for _, operation := range named {
		known[shape(operation.Method, operation.Path)] = operation
	}
	after := map[served]bool{}
	for _, operation := range next {
		key := shape(operation.Method, operation.Path)
		if after[key] {
			continue
		}
		after[key] = true
		if before[key] {
			kept++
		} else {
			opened = append(opened, operation)
		}
	}
	for _, route := range current {
		for _, method := range route.Methods {
			key := shape(method, route.Path)
			if after[key] {
				continue
			}
			operation := PreviewRoute{Method: method, Path: route.Path}
			if of, found := known[key]; found {
				operation.OperationID, operation.Summary = of.OperationID, of.Summary
			}
			closed = append(closed, operation)
			after[key] = true
		}
	}
	return opened, closed, kept
}

func validateClosures(closures []string) error {
	if len(closures) > maxClosures {
		return ErrInvalid
	}
	seen := map[string]bool{}
	for _, item := range closures {
		if seen[item] || !closure.MatchString(item) || len(item) > maxRoutePath+8 {
			return ErrInvalid
		}
		seen[item] = true
	}
	return nil
}

// RouteSetEnvelope is the body of a submission to an ingress target, as the
// gateway takes it at POST /v1/route-sets/{backend_key}. A withdrawal is the
// empty set under the release it takes away.
func RouteSetEnvelope(target IngressTarget, backend IngressBackend, assetID string, submission Submission, generation int64) ([]byte, error) {
	if backend.Key != submission.BackendKey || assetID == "" || generation < 0 ||
		submission.Withdrawal != (len(submission.Routes) == 0) {
		return nil, ErrInvalid
	}
	type set struct {
		GatewayPool          string         `json:"gateway_pool"`
		Environment          string         `json:"environment"`
		PublicHostname       string         `json:"public_hostname"`
		BackendServiceRef    string         `json:"backend_service_ref"`
		APIAssetRef          string         `json:"api_asset_ref"`
		ApprovalRef          string         `json:"approval_ref"`
		ExpectedGeneration   int64          `json:"expected_generation"`
		AcknowledgedClosures []string       `json:"acknowledged_closures,omitempty"`
		Routes               []IngressRoute `json:"routes"`
	}
	return json.Marshal(struct {
		IdempotencyKey string `json:"idempotency_key"`
		ReleaseRef     string `json:"release_ref"`
		TargetID       string `json:"target_id"`
		RouteSet       set    `json:"route_set"`
	}{
		IdempotencyKey: submission.IdempotencyKey, ReleaseRef: ReleaseRef(submission.ReleaseID), TargetID: target.Ref(),
		RouteSet: set{
			GatewayPool: target.Pool, Environment: target.GatewayEnvironment, PublicHostname: backend.PublicHostname,
			BackendServiceRef: backend.ServiceRef, APIAssetRef: "apiasset:" + assetID,
			ApprovalRef: ApprovalRef(submission.ReleaseID, submission.CheckRunID), ExpectedGeneration: generation,
			AcknowledgedClosures: submission.AcknowledgedClosures, Routes: append([]IngressRoute{}, submission.Routes...),
		},
	})
}

// RouteSetStatus is a read of the gateway's status of a backend.
type RouteSetStatus struct {
	HTTPStatus int
	Generation int64
	// Serving is what the pool really serves of the backend.
	Serving GatewayServing
	// Latest is the publication the gateway took last, nil before the first.
	Latest *GatewayLatest
	At     time.Time
}

type GatewayServing struct {
	Source     string
	ReleaseRef string
	RouteCount int
}

type GatewayLatest struct {
	IdempotencyKey string
	ReleaseRef     string
	State          string
	DesiredDigest  string
	ObservedDigest string
}

// ReleaseOfRef is the release a release_ref of the gateway names, empty for
// one that is not Fabric's.
func ReleaseOfRef(ref string) string {
	id, found := strings.CutPrefix(ref, "fabric-release:")
	if !found || !uuidForm.MatchString(id) {
		return ""
	}
	return id
}

var uuidForm = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)

// Exposed says that the gateway may serve something of a slot: taken is the
// submission it has or may yet take, and only a withdrawal read REVOKED takes
// the routes away.
func Exposed(taken *Submission) bool {
	return taken != nil && !(taken.Withdrawal && taken.GatewayState == "REVOKED")
}

// SummarizeIngress sums up a slot of an ingress target, as Summarize does the
// routes of a gateway route target. inEffect is the release of the last
// submission the gateway was read to hold ACTIVE, empty after a withdrawal.
func SummarizeIngress(slot Slot, paused PauseReason, latest *Submission, inEffect string) RouteSummary {
	switch {
	case latest == nil && slot.ActiveReleaseID == "":
		return RoutesNotPublished
	case latest != nil && latest.Withdrawal && latest.GatewayState == "REVOKED":
		return RoutesNotPublished
	case paused != "", latest == nil, latest.Status == SubmissionRejected, latest.Status == SubmissionStopped:
		return RoutesNeedAttention
	case latest.Status == SubmissionUnsentSuperseded:
		if slot.ActiveReleaseID != "" && inEffect == slot.ActiveReleaseID {
			return RoutesAllActive
		}
		return RoutesNeedAttention
	case latest.Status == SubmissionPending:
		return RoutesInProgress
	case needsAttention[latest.GatewayState]:
		return RoutesNeedAttention
	case !latest.Withdrawal && latest.InEffect(slot.ActiveReleaseID):
		return RoutesAllActive
	case !latest.ConcludedAt.IsZero():
		return RoutesNeedAttention
	}
	return RoutesInProgress
}
