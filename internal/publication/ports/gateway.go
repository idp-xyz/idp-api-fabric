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
	// ActiveRoutes are the lines of the slot the gateway was read to hold
	// ACTIVE, each with the release of the last such submission.
	ActiveRoutes(ctx context.Context, slotID string) (map[int]string, error)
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
}

// GatewayRelease is what a gateway route target hands over of a release:
// the check it rests on, which the gateway records as the approval, and the
// operations its contract serves.
type GatewayRelease struct {
	CheckRunID string
	Operations []domain.ServedOperation
}

// GatewayAuthority asks the rest of Fabric what a gateway route target needs
// to know of an asset and a release.
type GatewayAuthority interface {
	// ProviderAsset reads the provider of an asset of the product: empty
	// for an API of IDP, and found false for no asset of the product.
	ProviderAsset(ctx context.Context, productID, assetID string) (providerID string, found bool, err error)
	// GatewayAdmission verifies a release as Admission does, and reads what
	// a gateway route target hands over of it.
	GatewayAdmission(ctx context.Context, request domain.Request, workspaceID, releaseID, previousID string) (GatewayRelease, error)
}
