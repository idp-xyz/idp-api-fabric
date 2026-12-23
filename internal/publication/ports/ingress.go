package ports

import (
	"context"
	"errors"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
)

// ErrAssetBound says the asset is bound to a backend of an ingress of the
// environment already.
var ErrAssetBound = errors.New("the asset is bound to an ingress backend of the environment already")

// IngressSlot is what was queued for a slot of an ingress target.
type IngressSlot struct {
	// Latest is the submission queued last, and Action that of its operation.
	Latest *domain.Submission
	Action domain.Action
	// Taken is the submission queued last among those the gateway has or may
	// yet take: not the refused, the stopped, the superseded and the ones it
	// settled without their taking effect. Nil says nothing of the slot is
	// or may come to be published.
	Taken *domain.Submission
	// InEffectReleaseID is the release of the last submission the gateway was
	// read to hold ACTIVE, empty after a withdrawal took effect.
	InEffectReleaseID string
	// InEffect is that submission where it is no withdrawal.
	InEffect *domain.Submission
	// Unsettled says that a submission of the slot has not ended.
	Unsettled bool
}

// IngressStore keeps the ingress targets and their backends. They are
// publication targets whose state, submissions and queue are those of
// GatewayStore.
type IngressStore interface {
	// PutIngressTarget adds the target with its backends and state. A target
	// that sends to the endpoint already is returned as it is, with created
	// false; where that is a gateway route target, ErrGatewayKeyTaken.
	PutIngressTarget(ctx context.Context, target domain.IngressTarget) (domain.IngressTarget, bool, error)
	IngressTarget(ctx context.Context, productID, targetID string, lock TargetLock) (domain.IngressTarget, bool, error)
	IngressTargets(ctx context.Context, productID string, after *TargetPosition, limit int) ([]domain.IngressTarget, error)
	// ConfigureIngress writes the public address, the backends and their
	// bindings at the configuration version of the target, provided it is at
	// the version before. An asset bound elsewhere is ErrAssetBound.
	ConfigureIngress(ctx context.Context, target domain.IngressTarget, at time.Time) error
	// AssetBinding says whether the asset is bound to a backend of an ingress
	// of the environment, or, with no environment, of any.
	AssetBinding(ctx context.Context, assetID, environment string) (bool, error)
	// IngressSlots reads what was queued for the slots, by their identifier.
	IngressSlots(ctx context.Context, slotIDs []string) (map[string]IngressSlot, error)
	// TookEffect says that a set of Fabric was read to hold on the backend.
	TookEffect(ctx context.Context, targetID, backendKey string) (bool, error)
	// SubmissionOf is the submission a slot operation on an ingress target
	// queued.
	SubmissionOf(ctx context.Context, operationID string) (domain.Submission, bool, error)
}
