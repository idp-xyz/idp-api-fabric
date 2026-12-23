package ports

import (
	"context"
	"errors"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
)

// ErrGatewayKeyTaken says another target already sends to the gateway
// endpoint. One endpoint serves one target: two would each count the
// generation of one pool.
var ErrGatewayKeyTaken = errors.New("another gateway route target sends to the gateway endpoint")

// GatewayStore keeps the gateway route targets, their route tables, what
// Fabric knows of their pools and the submissions queued for them.
type GatewayStore interface {
	IngressStore
	// PutGatewayTarget adds the target as a publication target with its
	// configuration, routes and state. A target of the same product, asset
	// and gateway is returned as it is, with created false; another target
	// that sends to the endpoint is ErrGatewayKeyTaken.
	PutGatewayTarget(ctx context.Context, target domain.GatewayTarget) (domain.GatewayTarget, bool, error)
	// GatewayTarget reads a gateway route target of the product, holding
	// its publication target row as lock says.
	GatewayTarget(ctx context.Context, productID, targetID string, lock TargetLock) (domain.GatewayTarget, bool, error)
	GatewayTargets(ctx context.Context, productID string, after *TargetPosition, limit int) ([]domain.GatewayTarget, error)
	// Reconfigure replaces the configuration of the target with the next
	// version, provided the target is at the version before it.
	Reconfigure(ctx context.Context, targetID string, next domain.GatewayConfiguration, at time.Time) error
	// HoldGatewayState locks what Fabric knows of the pool of the target
	// until the transaction ends.
	HoldGatewayState(ctx context.Context, targetID string) (domain.GatewayState, error)
	SetGatewayState(ctx context.Context, targetID string, state domain.GatewayState) error
	// SupersedeUnsent ends the submissions of the slot that were not handed
	// over yet: a later operation of the slot replaces them.
	SupersedeUnsent(ctx context.Context, slotID string, at time.Time) error
	// CancelBlocked ends the submissions not handed over yet that the block
	// covers.
	CancelBlocked(ctx context.Context, block domain.AccessBlock, at time.Time) error
	Queue(ctx context.Context, submissions []domain.Submission) error
	// RouteViews are the lines of the route table of the target with the
	// latest submission of each on the slot, in the order of the lines.
	RouteViews(ctx context.Context, target domain.GatewayTarget, slotID string) ([]domain.RouteView, error)
	// SlotRouteViews are the RouteViews of each target on the slot it is
	// keyed by, at once, by the identifier of the slot.
	SlotRouteViews(ctx context.Context, slots map[string]domain.GatewayTarget) (map[string][]domain.RouteView, error)
	// FailedRoutes are the routes of the assets whose latest submission
	// failed, behind the position, newest first: those that ended at since
	// or after and earlier than until, either of them nil for no bound.
	FailedRoutes(ctx context.Context, productID string, assets []string, since, until *time.Time,
		before *FactPosition, limit int) ([]FailedRoute, error)
}

// GatewayRelease is what a gateway route target hands over of a release:
// the check it rests on, which the gateway records as the approval, and the
// operations its contract serves.
type GatewayRelease struct {
	CheckRunID string
	Operations []domain.ServedOperation
	// Compatibility is the classification Admission returns.
	Compatibility string
}

// GatewayAuthority asks the rest of Fabric what a gateway route target needs
// to know of an asset and a release.
type GatewayAuthority interface {
	// ProviderAsset reads the provider of an asset of the product: empty
	// for an API of IDP, and found false for no asset of the product.
	ProviderAsset(ctx context.Context, productID, assetID string) (providerID string, found bool, err error)
	// GatewayAdmission verifies a release as Admission does, and reads what
	// a gateway route target hands over of it.
	GatewayAdmission(ctx context.Context, request domain.Request, workspaceID, releaseID, previousID string, compare bool) (GatewayRelease, error)
	// OwnAPI reads an asset of the product for a binding: its provider, empty
	// for an API of IDP, whether it is an HTTP API, and found false for no
	// asset of the product.
	OwnAPI(ctx context.Context, productID, assetID string) (providerID string, http, found bool, err error)
	// IngressAdmission verifies a release as Admission does, and reads what
	// the ingress would take of its contract.
	IngressAdmission(ctx context.Context, request domain.Request, workspaceID, releaseID, previousID string, compare bool) (IngressRelease, error)
	// Contract reads what the ingress would take of a release, or of a
	// revision of the asset, for whoever reads it.
	Contract(ctx context.Context, request domain.Request, workspaceID, releaseID, revisionID string) (domain.Contract, error)
}

// IngressRelease is what an ingress target hands over of a release.
type IngressRelease struct {
	CheckRunID    string
	Contract      domain.Contract
	Compatibility string
}

// ErrLeaseLost says another worker took the lease of a gateway route target
// over: whatever the holder of the old lease was doing is not recorded.
var ErrLeaseLost = errors.New("the lease of the gateway route target was taken over")

// GatewayWork is the next thing a worker does for a leased target: the
// target, and the first submission of it that has not ended, in the order
// the operations queued them and then by line, with the route it is of.
type GatewayWork struct {
	Target domain.GatewayTarget
	Route  domain.GatewayRoute
	// Ingress and AssetID are set for a set of routes of an ingress target,
	// whose Target then holds the publication target, the gateway key and
	// the state alone.
	Ingress    *domain.IngressTarget
	AssetID    string
	Submission domain.Submission
	// Body is what the submission was sent as, empty before the first send.
	Body       []byte
	Generation int64
	NextAt     time.Time
}

// SubmitResult is what a worker records of one send of a submission.
type SubmitResult struct {
	Answer  domain.SubmitAnswer
	Outcome domain.SubmitOutcome
	// NextAt is when the submission is sent again or its status read.
	NextAt time.Time
	At     time.Time
}

// GatewayQueue is what a worker holds and records of gateway route targets.
// Every method but LeaseTarget runs in a transaction that holds the lease it
// names; a lease that was taken over is ErrLeaseLost and records nothing.
type GatewayQueue interface {
	// LeaseTarget leases a target whose next submission, the one Work
	// returns, is due at now, for the duration of lease under token. The
	// target that has waited longest goes first.
	LeaseTarget(ctx context.Context, now time.Time, lease time.Duration, token string) (targetID string, found bool, err error)
	// Work reads what is next for the leased target, found false when
	// nothing is.
	Work(ctx context.Context, targetID, token string) (GatewayWork, bool, error)
	// BeginAttempt records, before a send, the body made for a first send at
	// the generation, and one more attempt, and renews the lease.
	BeginAttempt(ctx context.Context, targetID, token string, work GatewayWork, body []byte, lease time.Duration, at time.Time) error
	RecordSubmit(ctx context.Context, targetID, token string, submission domain.Submission, result SubmitResult) error
	// RecordRead appends the read and records it as the submission's latest.
	// A settled read ends the submission; an ACTIVE one of its release moves
	// the known generation by one. An uncertain one pauses the target until
	// a settled read resumes it.
	RecordRead(ctx context.Context, targetID, token string, submission domain.Submission, read domain.StatusRead, nextAt time.Time) error
	// RecordStatus records a read of a backend as the latest of the set it
	// is of. A settled read ends the submission, takes the generation the
	// gateway gives and records what it says the backend serves.
	RecordStatus(ctx context.Context, targetID, token string, submission domain.Submission, status domain.RouteSetStatus, nextAt time.Time) error
	// RecordReported records the generation the gateway was read to hold
	// after it refused the one sent.
	RecordReported(ctx context.Context, targetID, token string, generation int64) error
	ReleaseLease(ctx context.Context, targetID, token string) error
}

// GatewayClient hands envelopes to the gateway endpoint a key names and
// reads their status. An answer that never came is an error.
type GatewayClient interface {
	Submit(ctx context.Context, gatewayKey string, body []byte) (domain.SubmitAnswer, error)
	Status(ctx context.Context, gatewayKey, intentID string) (domain.StatusRead, error)
	// SubmitSet and SetStatus are those of the set of routes of a backend of
	// an ingress pool.
	SubmitSet(ctx context.Context, gatewayKey, backendKey string, body []byte) (domain.SubmitAnswer, error)
	SetStatus(ctx context.Context, gatewayKey, backendKey string) (domain.RouteSetStatus, error)
}
