package domain

import (
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
)

// TargetKind says where a target publishes. A portal target serves the
// artifact of a release to the readers of an audience. A gateway route target
// hands the routes of a release to one gateway-fabric process of the egress
// gateway, which publishes them on its pool (ADR-0009 §3).
type TargetKind string

const (
	KindPortal       TargetKind = "PORTAL"
	KindGatewayRoute TargetKind = "GATEWAY_ROUTE"
)

// Resubmit hands the routes of the release a gateway route target points at
// to the gateway again, where they have not taken effect, without moving the
// pointer (ADR-0009 §8).
const Resubmit Action = "RESUBMIT"

// Redeliver hands every route of the release a gateway route target points at
// to the gateway again, also those in effect, so that the gateway generates
// them anew where its configuration changed and the contract did not. It does
// not move the pointer (ADR-0011 §5).
const Redeliver Action = "REDELIVER"

// The forms a gateway route target is held to are those the gateway holds a
// route intent to (gateway internal/fabricpub/domain/envelope.go at 2d86c43),
// so that the gateway refuses a submission for its catalog, never for its
// form.
const (
	GatewayKeyPattern      = `^[a-z0-9][a-z0-9-]{0,62}$`
	GatewayPoolPattern     = `^egress-(dev|test|prod)(-[a-z0-9]+)*$`
	ProviderIDPattern      = `^[a-z][a-z0-9-]{1,63}$`
	OperationIDPattern     = `^[a-z][a-z0-9_.-]{2,127}$`
	IntentIDPattern        = `^gwi-[a-z0-9-]{3,64}$`
	LogicalPathPattern     = `^(/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+$`
	CredentialPattern      = `^gatekeeper:[a-z0-9/_-]+$`
	PolicyBundlePattern    = `^policy:[a-z0-9][a-z0-9._/-]{2,127}$`
	PublicHostPattern      = `^(?:[a-z0-9-]+\.)+[a-z]{2,}$`
	InternalHostPattern    = `^[a-z][a-z0-9-]{0,62}$`
	MaxGatewayRoutes       = 64
	maxGatewayReferenceLen = 160
)

// TLS of the upstream as the gateway catalog states it. The plain HTTP
// exception is a sandbox one and never stands on a PROD pool.
const (
	UpstreamTLSVerified  = "VERIFY_REQUIRED"
	UpstreamPlainSandbox = "PLAIN_HTTP_SANDBOX_EXCEPTION"
)

var (
	ErrRouteRemoval        = errors.New("the gateway cannot withdraw a route, so a route cannot leave the table")
	ErrWithdrawUnavailable = errors.New("the gateway cannot withdraw a route, so a gateway route target is not withdrawn")
	ErrConfiguration       = errors.New("the gateway route target has another configuration version")

	gatewayKey   = regexp.MustCompile(GatewayKeyPattern)
	gatewayPool  = regexp.MustCompile(GatewayPoolPattern)
	providerID   = regexp.MustCompile(ProviderIDPattern)
	operationID  = regexp.MustCompile(OperationIDPattern)
	intentID     = regexp.MustCompile(IntentIDPattern)
	logicalPath  = regexp.MustCompile(LogicalPathPattern)
	credential   = regexp.MustCompile(CredentialPattern)
	policyBundle = regexp.MustCompile(PolicyBundlePattern)
	publicHost   = regexp.MustCompile(PublicHostPattern)
	internalHost = regexp.MustCompile(InternalHostPattern)
	routeMethods = map[string]bool{"GET": true, "HEAD": true, "OPTIONS": true, "POST": true, "PUT": true, "PATCH": true, "DELETE": true}
)

// GatewayTarget is a gateway route target: one gateway-fabric process, so one
// provider on one egress pool. What it names of the gateway is copied from the
// read-only catalog (pool-base) of that process, which checks every
// submission against it; Fabric invents none of it.
type GatewayTarget struct {
	Target
	// GatewayKey names the endpoint in the deployment configuration of the
	// worker, which alone holds its address, server name and CA.
	GatewayKey         string
	Pool               string
	GatewayEnvironment string
	ProviderID         string
	// AssetID is the external provider API the target publishes the routes
	// of. Its route table is the catalog of that provider, so it publishes
	// no other asset.
	AssetID       string
	Configuration GatewayConfiguration
	State         GatewayState
}

// GatewayConfiguration is what of a gateway route target changes with the
// gateway catalog. Its version advances by one with each change.
type GatewayConfiguration struct {
	Version              int64
	CredentialBindingRef string
	UpstreamHostname     string
	UpstreamPort         int
	UpstreamTLS          string
	Routes               []GatewayRoute
}

// GatewayRoute is a line of the route table: an operation of the provider API
// and the catalog row of the gateway it is published as. A line keeps its
// number, its intent and its operation for as long as the target exists.
type GatewayRoute struct {
	Line            int
	OperationID     string
	Method          string
	IntentID        string
	LogicalPath     string
	AuthzProfile    string
	PolicyBundleRef string
}

// PauseReason says why a gateway route target sends nothing. A target that
// does not know the generation of its pool cannot submit: the gateway takes a
// submission at the generation it holds only.
type PauseReason string

const (
	PauseGenerationConflict  PauseReason = "GENERATION_CONFLICT"
	PauseGenerationUncertain PauseReason = "GENERATION_UNCERTAIN"
	PauseIdentityRejected    PauseReason = "IDENTITY_REJECTED"
)

// GatewayState is what Fabric knows of the pool behind a gateway route target.
type GatewayState struct {
	// KnownGeneration counts the submissions the gateway took to ACTIVE since
	// the generation was last confirmed.
	KnownGeneration int64
	Pause           PauseReason
	UpdatedAt       time.Time
	// ReportedGeneration is the generation the gateway was read to hold
	// after it refused the one of an ingress target, nil otherwise.
	ReportedGeneration *int64
}

// Ref is the target_id of the envelopes sent for the target, which the
// gateway-fabric process is started with.
func (t GatewayTarget) Ref() string { return "fabric-target:" + t.ID }

// Route returns the line of the table that publishes the operation.
func (c GatewayConfiguration) Route(operation, method string) (GatewayRoute, bool) {
	for _, route := range c.Routes {
		if route.OperationID == operation && route.Method == method {
			return route, true
		}
	}
	return GatewayRoute{}, false
}

// ValidateGatewayTarget holds a new target to the forms of the gateway: its
// pool is of the environment it names, PROD exactly for production, and its
// routes are of its provider.
func ValidateGatewayTarget(t GatewayTarget) error {
	pool := gatewayPool.FindStringSubmatch(t.Pool)
	switch {
	case !gatewayKey.MatchString(t.GatewayKey), pool == nil, len(t.Pool) > 64,
		strings.ToUpper(pool[1]) != t.GatewayEnvironment,
		(t.GatewayEnvironment == "PROD") != (t.Environment == "production"),
		t.Environment != "sandbox" && t.Environment != "production",
		!providerID.MatchString(t.ProviderID):
		return ErrInvalid
	}
	return t.Configuration.validate(t.GatewayEnvironment, t.ProviderID)
}

func (c GatewayConfiguration) validate(environment, provider string) error {
	switch {
	case !credential.MatchString(c.CredentialBindingRef), len(c.CredentialBindingRef) > maxGatewayReferenceLen,
		!publicHost.MatchString(c.UpstreamHostname) && !internalHost.MatchString(c.UpstreamHostname),
		c.UpstreamPort < 1, c.UpstreamPort > 65535,
		c.UpstreamTLS != UpstreamTLSVerified && c.UpstreamTLS != UpstreamPlainSandbox,
		c.UpstreamTLS == UpstreamPlainSandbox && environment == "PROD",
		len(c.Routes) == 0, len(c.Routes) > MaxGatewayRoutes:
		return ErrInvalid
	}
	lines, intents, operations := map[int]bool{}, map[string]bool{}, map[string]bool{}
	for _, route := range c.Routes {
		operation := route.OperationID + " " + route.Method
		switch {
		case route.Line < 1, lines[route.Line], intents[route.IntentID], operations[operation],
			!operationID.MatchString(route.OperationID), !routeMethods[route.Method], !intentID.MatchString(route.IntentID),
			!logicalPath.MatchString(route.LogicalPath), !strings.HasPrefix(route.LogicalPath, "/providers/"+provider+"/"),
			len(route.AuthzProfile) < 3, len(route.AuthzProfile) > 100, strings.ContainsFunc(route.AuthzProfile, unicode.IsControl),
			!policyBundle.MatchString(route.PolicyBundleRef):
			return ErrInvalid
		}
		lines[route.Line], intents[route.IntentID], operations[operation] = true, true, true
	}
	return nil
}

// Reconfigure returns the configuration that replaces c with the next
// version. A route keeps its line, its operation and its method: a route
// named by its intent is the same route. Routes that are new get the lines
// after the last one. No route leaves the table, as the gateway cannot
// withdraw the one it published.
func (t GatewayTarget) Reconfigure(next GatewayConfiguration, expectedVersion int64) (GatewayConfiguration, error) {
	if expectedVersion != t.Configuration.Version {
		return GatewayConfiguration{}, ErrConfiguration
	}
	held := map[string]GatewayRoute{}
	last := 0
	for _, route := range t.Configuration.Routes {
		held[route.IntentID] = route
		last = max(last, route.Line)
	}
	given := map[string]bool{}
	routes := make([]GatewayRoute, 0, len(next.Routes))
	for _, route := range next.Routes {
		given[route.IntentID] = true
		if before, found := held[route.IntentID]; found {
			if before.OperationID != route.OperationID || before.Method != route.Method {
				return GatewayConfiguration{}, ErrInvalid
			}
			route.Line = before.Line
		} else {
			last++
			route.Line = last
		}
		routes = append(routes, route)
	}
	for intent := range held {
		if !given[intent] {
			return GatewayConfiguration{}, ErrRouteRemoval
		}
	}
	next.Routes, next.Version = routes, t.Configuration.Version+1
	if err := next.validate(t.GatewayEnvironment, t.ProviderID); err != nil {
		return GatewayConfiguration{}, err
	}
	return next, nil
}

// ServedOperation is an operation a release of an API serves: its operationId,
// method and path as its contract states them.
type ServedOperation struct {
	ID     string
	Method string
	Path   string
}

// CheckRoutes holds a release to the route table: every route is an operation
// of the release, at the logical path of the route or under it. Operations of
// the release the table does not route are documented, not routed.
func (c GatewayConfiguration) CheckRoutes(served []ServedOperation) error {
	for _, route := range c.Routes {
		found := false
		for _, operation := range served {
			if operation.ID == route.OperationID && strings.EqualFold(operation.Method, route.Method) &&
				(operation.Path == route.LogicalPath || strings.HasPrefix(operation.Path, route.LogicalPath+"/")) {
				found = true
				break
			}
		}
		if !found {
			return ErrRouteNotInRelease
		}
	}
	return nil
}

// ErrRouteNotInRelease says a route of the table is not an operation of the
// release, so that publishing the release would publish a route its contract
// does not describe.
var ErrRouteNotInRelease = errors.New("a route of the table is not an operation of the release")

// SubmissionStatus is Fabric's word for how far a route of an operation was
// handed to the gateway. It is never one of the gateway's words, which say
// what the gateway did with it (ADR-0009 §7).
type SubmissionStatus string

const (
	// SubmissionPending is not handed over yet.
	SubmissionPending SubmissionStatus = "PENDING"
	// SubmissionSubmitted was taken by the gateway, which says how it goes.
	SubmissionSubmitted SubmissionStatus = "SUBMITTED"
	// SubmissionRejected was refused by the gateway, for a reason it gave.
	SubmissionRejected SubmissionStatus = "REJECTED"
	// SubmissionUnsentSuperseded was replaced by a later operation of the
	// slot, or covered by an access block, before it was handed over.
	SubmissionUnsentSuperseded SubmissionStatus = "UNSENT_SUPERSEDED"
	// SubmissionStopped met an answer that says Fabric sent something
	// wrong. It is not sent again; someone has to look at it.
	SubmissionStopped SubmissionStatus = "STOPPED"
)

// Submission is a route of a slot operation, to be handed to the gateway
// under its own idempotency key.
type Submission struct {
	ID             string
	TargetID       string
	SlotID         string
	OperationID    string
	Line           int
	ReleaseID      string
	CheckRunID     string
	IdempotencyKey string
	QueuedAt       time.Time
	Status         SubmissionStatus
	Attempts       int
	LastError      string
	// GatewayState is the state the gateway gave the route when it was
	// last read, one of its sixteen words, and ReadAt when that was.
	GatewayState   string
	DesiredDigest  string
	ObservedDigest string
	ReadAt         time.Time
	ConcludedAt    time.Time
	// The rest is of a submission to an ingress target, which is the whole
	// set of routes of an operation and has no line.
	BackendKey string
	// Withdrawal is the empty set. It names the release it takes away, and
	// that release's check.
	Withdrawal           bool
	Routes               []IngressRoute
	AcknowledgedClosures []string
	Problems             []RouteProblem
	ProblemCount         int
}

// SubmissionKey is the idempotency key of the route on the line of a slot
// operation. A retry of the submission keeps it; another operation has
// another one.
func SubmissionKey(operationID string, line int) string {
	return "fabric-op:" + operationID + ":" + strconv.Itoa(line)
}

// InEffect says that the route is in effect with the release, when s is the
// latest submission of its line: the submission is of that release and the
// gateway was read to hold it ACTIVE with what it was to write. That the line
// was in effect before says nothing once it was submitted again, so only the
// latest submission is asked (ADR-0011 §6). A line with no submission is not
// in effect.
func (s *Submission) InEffect(releaseID string) bool {
	return s != nil && s.ReleaseID == releaseID && s.GatewayState == "ACTIVE" &&
		s.DesiredDigest != "" && s.DesiredDigest == s.ObservedDigest
}

// RouteView is a line of the route table of a slot as it stands: the latest
// submission of the line and the release the gateway last took the line to
// ACTIVE with.
type RouteView struct {
	Route  GatewayRoute
	Latest *Submission
	// ActiveReleaseID is the release of the last submission of the line the
	// gateway was read to hold ACTIVE. Where a later submission failed, the
	// pool still serves this one.
	ActiveReleaseID string
}

// RouteSummary sums up the routes of a slot in Fabric's words.
type RouteSummary string

const (
	RoutesNotPublished  RouteSummary = "NOT_PUBLISHED"
	RoutesAllActive     RouteSummary = "ALL_ACTIVE"
	RoutesInProgress    RouteSummary = "IN_PROGRESS"
	RoutesNeedAttention RouteSummary = "NEEDS_ATTENTION"
)

// GatewaySlotView is a slot of a gateway route target with its routes. The
// pointer says what Fabric decided the pool serves; the routes say what the
// gateway was read to serve.
type GatewaySlotView struct {
	SlotView
	Paused  PauseReason
	Routes  []RouteView
	Summary RouteSummary
}

// needsAttention are the gateway's words for a route that will not take
// effect without someone, or that waits for the gateway to reconcile it.
var needsAttention = map[string]bool{"UNKNOWN": true, "PARTIAL": true, "FAILED": true, "REJECTED": true, "CANCELED": true}

// Summarize says whether every route took effect with the release the slot
// points at. A route is in effect when its latest submission is of that
// release and was read ACTIVE with equal, non-empty digests, or when the
// gateway was read to hold the line ACTIVE with that release and nothing
// was submitted for the line since. A route nothing will move any more
// needs attention: refused, stopped, given up by the gateway, cancelled
// unsent while another release is in effect, or never submitted.
func Summarize(slot Slot, paused PauseReason, routes []RouteView) RouteSummary {
	if slot.ActiveReleaseID == "" {
		return RoutesNotPublished
	}
	if paused != "" {
		return RoutesNeedAttention
	}
	summary := RoutesAllActive
	for _, route := range routes {
		latest := route.Latest
		inEffect := route.ActiveReleaseID == slot.ActiveReleaseID
		switch {
		case latest == nil, latest.Status == SubmissionRejected, latest.Status == SubmissionStopped:
			return RoutesNeedAttention
		case latest.Status == SubmissionUnsentSuperseded:
			if !inEffect {
				return RoutesNeedAttention
			}
		case latest.Status == SubmissionPending:
			summary = RoutesInProgress
		case needsAttention[latest.GatewayState]:
			return RoutesNeedAttention
		case latest.GatewayState == "ACTIVE" || latest.GatewayState == "SUPERSEDED" || latest.GatewayState == "REVOKED":
			// The latest submission of the line ended. It is in effect when
			// it is of the release the slot points at and the gateway read
			// back what it wrote; one of another release counts only when
			// the gateway was read to hold the line with this release.
			if latest.ReleaseID == slot.ActiveReleaseID {
				if !latest.InEffect(slot.ActiveReleaseID) {
					return RoutesNeedAttention
				}
			} else if !inEffect {
				return RoutesNeedAttention
			}
		default:
			summary = RoutesInProgress
		}
	}
	return summary
}

// Envelope is the RoutePublicationIntent of a submission, as the gateway takes
// it (gateway contracts/fabric/route-publication-intent.openapi.yaml and the
// parser of 2d86c43, which is stricter where the two differ, ADR-0009
// question 6). The gateway checks every value of the catalog against its own
// copy; Fabric copies them and invents none.
func Envelope(target GatewayTarget, route GatewayRoute, submission Submission, generation int64) ([]byte, error) {
	if route.Line != submission.Line || generation < 0 {
		return nil, ErrInvalid
	}
	c := target.Configuration
	type intent struct {
		IntentID                string   `json:"intent_id"`
		GatewayPool             string   `json:"gateway_pool"`
		TrafficClass            string   `json:"traffic_class"`
		Environment             string   `json:"environment"`
		ProviderID              string   `json:"provider_id"`
		OperationID             string   `json:"operation_id"`
		LogicalPath             string   `json:"logical_path"`
		AllowedMethods          []string `json:"allowed_methods"`
		UpstreamHostname        string   `json:"upstream_hostname"`
		UpstreamPort            int      `json:"upstream_port"`
		AuthzProfile            string   `json:"authz_profile"`
		ApprovalRef             string   `json:"approval_ref"`
		ExpectedGeneration      int64    `json:"expected_generation"`
		ContractRef             string   `json:"contract_ref"`
		CredentialBindingRef    string   `json:"credential_binding_ref"`
		RedirectPolicy          string   `json:"redirect_policy"`
		UpstreamTLS             string   `json:"upstream_tls"`
		ProviderAccountStrategy string   `json:"provider_account_strategy"`
		Transport               string   `json:"transport"`
		PolicyBundleRef         string   `json:"policy_bundle_ref"`
	}
	return json.Marshal(struct {
		IdempotencyKey string `json:"idempotency_key"`
		ReleaseRef     string `json:"release_ref"`
		TargetID       string `json:"target_id"`
		Intent         intent `json:"intent"`
	}{
		IdempotencyKey: submission.IdempotencyKey, ReleaseRef: ReleaseRef(submission.ReleaseID), TargetID: target.Ref(),
		Intent: intent{
			IntentID: route.IntentID, GatewayPool: target.Pool, TrafficClass: "EGRESS", Environment: target.GatewayEnvironment,
			ProviderID: target.ProviderID, OperationID: route.OperationID, LogicalPath: route.LogicalPath,
			AllowedMethods: []string{route.Method}, UpstreamHostname: c.UpstreamHostname, UpstreamPort: c.UpstreamPort,
			AuthzProfile: route.AuthzProfile, ApprovalRef: ApprovalRef(submission.ReleaseID, submission.CheckRunID),
			ExpectedGeneration: generation, ContractRef: "fabric-asset:" + target.AssetID,
			CredentialBindingRef: c.CredentialBindingRef, RedirectPolicy: "DENY", UpstreamTLS: c.UpstreamTLS,
			ProviderAccountStrategy: "GATEKEEPER_DECISION_BINDING", Transport: "HTTP", PolicyBundleRef: route.PolicyBundleRef,
		},
	})
}

// ReleaseRef is how the gateway knows a release of Fabric. It is not a key of
// Fabric's database to the gateway, which copies it back as it is.
func ReleaseRef(releaseID string) string { return "fabric-release:" + releaseID }

// ApprovalRef is what the gateway records as the approval of a route: the
// release and the check it was prepared on, which is Fabric's release gate
// (ADR-0009 §5, CR-0001). It names no approver and has no expiry.
func ApprovalRef(releaseID, checkRunID string) string {
	return ReleaseRef(releaseID) + "/check-run:" + checkRunID
}

// SubmitAnswer is what the gateway answered a submission: its HTTP status and
// the reason word of a refusal, or nothing when no answer came.
type SubmitAnswer struct {
	Status int
	Reason string
	State  string
	// Problems and ProblemCount are of a refused set of routes.
	Problems     []RouteProblem
	ProblemCount int
}

// SubmitOutcome is what Fabric does with an answer (ADR-0009 §6).
type SubmitOutcome int

const (
	// Taken: the gateway took the route; read its status from now on.
	Taken SubmitOutcome = iota
	// Again: the outcome is unknown, or the pool is busy. Send the same body
	// under the same key later; the gateway compares the key first, so a
	// route it did take answers with the first 202.
	Again
	// Refused: the gateway refused the route for a reason it gave.
	Refused
	// Stop: the answer says Fabric sent something wrong.
	Stop
	// PauseConflict: Fabric's generation is not the pool's. The key is not
	// taken; the body is made again at the generation confirmed.
	PauseConflict
	// PauseIdentity: the gateway does not know Fabric's identity.
	PauseIdentity
)

func (a SubmitAnswer) Outcome() SubmitOutcome {
	switch {
	case a.Status == 202:
		return Taken
	case a.Status == 409 && a.Reason == "publish_in_progress":
		return Again
	case a.Status == 409 && a.Reason == "generation_conflict":
		return PauseConflict
	case a.Status == 409:
		return Stop
	case a.Status == 422:
		return Refused
	case a.Status == 401:
		return PauseIdentity
	case a.Status == 400, a.Status == 404, a.Status == 405:
		return Stop
	default:
		return Again
	}
}

// StatusRead is a read of the gateway's status of a submitted route.
type StatusRead struct {
	HTTPStatus     int
	State          string
	ReleaseRef     string
	DesiredDigest  string
	ObservedDigest string
	At             time.Time
}

// Settled reports whether the gateway is done with the route: a state with an
// outcome, which UNKNOWN and PARTIAL are not, since the gateway reconciles
// them.
func Settled(state string) bool {
	switch state {
	case "ACTIVE", "REJECTED", "CANCELED", "FAILED", "SUPERSEDED", "REVOKED":
		return true
	}
	return false
}

// Uncertain reports whether the gateway left the route to its reconciliation,
// which may yet take it to ACTIVE and move the generation of the pool.
func Uncertain(state string) bool { return state == "UNKNOWN" || state == "PARTIAL" }
