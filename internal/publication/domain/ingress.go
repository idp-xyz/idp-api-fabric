package domain

import "time"

// KindGatewayIngress is a target that hands the routes of releases of APIs of
// IDP to one ingress pool of the gateway, a set per application (ADR-0010).
const KindGatewayIngress TargetKind = "GATEWAY_INGRESS"

// OfGateway says that a target of the kind hands routes to the gateway.
func (k TargetKind) OfGateway() bool { return k == KindGatewayRoute || k == KindGatewayIngress }

// The forms of what the gateway says of an ingress pool, and the bounds it
// holds a set of routes to.
const (
	IngressPoolPattern    = `^ingress-(dev|test|prod)(-[a-z0-9]+)*$`
	BackendKeyPattern     = `^[a-z][a-z0-9-]{1,31}$`
	BackendServicePattern = `^service:[a-z0-9][a-z0-9._/-]{2,127}$`
	PublicBaseURLPattern  = `^https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?(/[A-Za-z0-9._~-]+)*$`
	MaxPublicBaseURL      = 200
	MaxIngressRoutes      = 1000
	MaxRouteProblems      = 100
)

// IngressTarget is one ingress pool of the gateway with the applications
// opened to Fabric, as the excerpt the owner registered says them. Fabric
// invents none of it.
type IngressTarget struct {
	Target
	GatewayKey         string
	Pool               string
	GatewayEnvironment string
	// ConfigurationVersion advances by one with every change of the excerpt,
	// the public address or a binding.
	ConfigurationVersion int64
	// PublicBaseURL is where callers reach the pool from outside, empty when
	// none is recorded. It is shown and never sent to the gateway.
	PublicBaseURL string
	// Backends are in the order of the excerpt.
	Backends []IngressBackend
	State    GatewayState
	// Reading is nil until the gateway was asked for its excerpt. It is shown
	// only: nothing is decided by it.
	Reading *IngressReading
}

// IngressBackend is one application behind the pool and the API of IDP bound
// to it.
type IngressBackend struct {
	Key            string
	PublicHostname string
	ServiceRef     string
	// PathPrefixes and Methods are what may be opened; no method means all.
	PathPrefixes []string
	Methods      []string
	// Handwritten are the routes that serve until Fabric publishes the
	// backend for the first time.
	Handwritten []IngressRoute
	// AssetID is empty while nothing is bound.
	AssetID string
	// Serving is what the gateway was last read to serve, nil until the
	// status of the backend was read. Served is what to show.
	Serving *IngressServing
	// TookEffect says that a set of Fabric was read to hold on the backend
	// at some time.
	TookEffect bool
	// Uncertain says that the gateway has not decided whether a set it took
	// is in effect, so that nobody can say what serves.
	Uncertain bool
}

// IngressRoute is a path as the contract of an application writes it, with
// its methods. The gateway names the route.
type IngressRoute struct {
	Path    string   `json:"path"`
	Methods []string `json:"methods"`
}

// The gateway's words for what a backend serves.
const (
	ServingHandwritten = "HANDWRITTEN"
	ServingFabric      = "FABRIC"
	ServingNone        = "NONE"
)

// IngressServing is what the gateway was last read to serve of a backend.
type IngressServing struct {
	Source     string
	ReleaseID  string
	RouteCount int
	// ReadAt is zero where the gateway was not read and this is as the
	// excerpt says.
	ReadAt time.Time
}

// RouteProblem is one thing that stands against a set of routes. Path and
// Method are empty for a problem of the whole set.
type RouteProblem struct {
	Reason string `json:"reason"`
	Path   string `json:"path"`
	Method string `json:"method"`
}

// Contract is what the ingress would take of a release or a revision: the
// operations of its contract in the order of its paths, and what stands
// against publishing them.
type Contract struct {
	Operations []PreviewRoute
	Problems   []RouteProblem
	// Version is that of the release, empty of a revision.
	Version string
}

// IngressSlotView is a slot of an ingress target. It has one submission per
// operation, so no route lines.
type IngressSlotView struct {
	SlotView
	BackendKey string
	Paused     PauseReason
	Latest     *Submission
	// Action is that of the operation Latest is of.
	Action            Action
	InEffectReleaseID string
	Serving           *IngressServing
	// InEffectOperations is nil where it cannot be known.
	InEffectOperations *int
	Summary            RouteSummary
}

// PreviewRoute is a method of a path a publication would open or close.
type PreviewRoute struct {
	Method      string
	Path        string
	OperationID string
	Summary     string
}

// IngressPreview is what publishing a revision or a release on a slot would
// do, against what is in effect.
type IngressPreview struct {
	BackendKey       string
	PublicHostname   string
	ServingSource    string
	ServingReleaseID string
	ServingVersion   string
	FirstPublication bool
	RouteCount       int
	OperationCount   int
	KeptCount        int
	Opened           []PreviewRoute
	Closed           []PreviewRoute
	// HandwrittenClosures are each "METHOD /path".
	HandwrittenClosures []string
	Problems            []RouteProblem
	ProblemCount        int
}
