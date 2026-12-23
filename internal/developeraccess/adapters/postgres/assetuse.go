package postgres

import (
	"context"

	bentopostgres "go.idp.xyz/idp-bento-go/postgres"
)

type AssetUse struct{ database *bentopostgres.DB }

func NewAssetUse(database *bentopostgres.DB) *AssetUse { return &AssetUse{database: database} }

func (s *AssetUse) AssetNamed(ctx context.Context, product, asset string) (bool, error) {
	reader, err := s.database.ReadExecutor(ctx)
	if err != nil {
		return false, err
	}
	var named bool
	err = reader.QueryRow(ctx, `SELECT
    EXISTS (SELECT 1 FROM developeraccess.access_grant WHERE product_id = $1 AND api_asset_id = $2)
    OR EXISTS (SELECT 1 FROM developeraccess.announcement WHERE product_id = $1 AND api_asset_id = $2)`,
		product, asset).Scan(&named)
	return named, err
}
