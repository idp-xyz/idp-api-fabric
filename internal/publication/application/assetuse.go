package application

import (
	"context"
	"errors"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

// AssetUse says what Publication keeps of an asset, for the Catalog deciding
// whether it may be retired or removed. Like ReleaseBlocks it asks nothing of
// the caller and grants it nothing, and reads in the transaction of ctx.
//
// Nothing is locked here: the Catalog holds the asset, and every write that
// could put a release on a slot of it or name it takes the asset too, so it
// has either committed before these reads or waits for the Catalog.
type AssetUse struct{ store ports.AssetUse }

func NewAssetUse(store ports.AssetUse) (*AssetUse, error) {
	if store == nil {
		return nil, errors.New("reading the use of an asset requires the storage of publications")
	}
	return &AssetUse{store: store}, nil
}

// Serving returns the targets whose slot of the asset points at a release,
// blocked or not.
func (u *AssetUse) Serving(ctx context.Context, productID, assetID string) ([]ports.Serving, error) {
	return u.store.Serving(ctx, productID, assetID)
}

// Named reports whether a gateway route target or an access block names the
// asset.
func (u *AssetUse) Named(ctx context.Context, productID, assetID string) (bool, error) {
	return u.store.AssetNamed(ctx, productID, assetID)
}

// OnIngress says that a backend of an ingress is bound to the asset, which
// decides the rules a contract of it is checked under.
func (u *AssetUse) OnIngress(ctx context.Context, assetID string) (bool, error) {
	return u.store.OnIngress(ctx, assetID)
}

// StopDelivery drops what is queued for a gateway of the asset and was never
// sent, so that the worker does not put back what was taken away, and says
// whether a route that was sent is still being followed. A worker that begins
// to send one first is seen here; one that comes later finds it ended.
func (u *AssetUse) StopDelivery(ctx context.Context, productID, assetID string, at time.Time) (bool, error) {
	return u.store.StopDelivery(ctx, productID, assetID, at)
}
