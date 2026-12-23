package application

import (
	"context"
	"errors"

	"go.idp.xyz/idp-api-fabric/internal/developeraccess/ports"
)

// AssetUse says what Developer Access keeps of an asset, for the Catalog
// deciding whether it may be removed. It asks nothing of the caller and grants
// it nothing, and reads in the transaction of ctx.
//
// Nothing is locked here: the Catalog holds the asset, and every write that
// names it holds it too (ports.Assets.Hold).
type AssetUse struct{ store ports.AssetUse }

func NewAssetUse(store ports.AssetUse) (*AssetUse, error) {
	if store == nil {
		return nil, errors.New("reading the use of an asset requires the storage of developer access")
	}
	return &AssetUse{store: store}, nil
}

// Named reports whether a grant, open or ended, or an announcement names the
// asset.
func (u *AssetUse) Named(ctx context.Context, product, asset string) (bool, error) {
	return u.store.AssetNamed(ctx, product, asset)
}
