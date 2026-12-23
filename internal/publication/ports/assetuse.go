package ports

import (
	"context"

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
}
