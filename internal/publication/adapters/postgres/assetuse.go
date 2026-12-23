package postgres

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"

	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

func (s *Store) Serving(ctx context.Context, productID, assetID string) ([]ports.Serving, error) {
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := read.Query(ctx, `SELECT t.target_id, t.kind, t.environment, coalesce(t.portal_key, ''), s.active_release_id
FROM publication.slot s JOIN publication.target t ON t.target_id = s.target_id
WHERE s.product_id = $1 AND s.api_asset_id = $2 AND s.active_release_id IS NOT NULL
ORDER BY t.created_at, t.target_id`, productID, assetID)
	if err != nil {
		return nil, fmt.Errorf("read where an asset is served: %w", err)
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (ports.Serving, error) {
		var serving ports.Serving
		err := row.Scan(&serving.TargetID, &serving.Kind, &serving.Environment, &serving.PortalKey, &serving.ReleaseID)
		return serving, err
	})
}

func (s *Store) AssetNamed(ctx context.Context, productID, assetID string) (bool, error) {
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return false, err
	}
	var named bool
	err = read.QueryRow(ctx, `SELECT
    EXISTS (SELECT 1 FROM publication.gateway_target WHERE product_id = $1 AND api_asset_id = $2)
    OR EXISTS (SELECT 1 FROM publication.access_block WHERE product_id = $1 AND api_asset_id = $2)`,
		productID, assetID).Scan(&named)
	return named, err
}
