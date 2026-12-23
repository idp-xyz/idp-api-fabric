package ports

import (
	"context"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
)

// Serving is a target whose slot of an asset points at a release.
type Serving struct {
	TargetID    string
	Kind        domain.TargetKind
	Environment string
	PortalKey   string
	ReleaseID   string
}

type AssetUse interface {
	Serving(ctx context.Context, productID, assetID string) ([]Serving, error)
	AssetNamed(ctx context.Context, productID, assetID string) (bool, error)
	OnIngress(ctx context.Context, assetID string) (bool, error)
	// StopDelivery ends unsent every submission of the asset that was never
	// sent, and says whether one remains that has not ended.
	StopDelivery(ctx context.Context, productID, assetID string, at time.Time) (bool, error)
}
