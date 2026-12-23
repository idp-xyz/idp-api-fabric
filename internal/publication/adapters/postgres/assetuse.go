package postgres

import (
	"context"
	"fmt"
	"time"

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

func (s *Store) StopDelivery(ctx context.Context, productID, assetID string, at time.Time) (bool, error) {
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return false, err
	}
	// The update waits for a worker that is beginning an attempt, and then
	// leaves that submission to it.
	if _, err := tx.Exec(ctx, `UPDATE publication.gateway_submission sub SET status = 'UNSENT_SUPERSEDED', concluded_at = $3
FROM publication.slot s
WHERE s.slot_id = sub.slot_id AND s.product_id = $1 AND s.api_asset_id = $2 AND sub.status = 'PENDING' AND sub.attempts = 0`,
		productID, assetID, at); err != nil {
		return false, fmt.Errorf("drop what is queued of an asset: %w", err)
	}
	var sending bool
	err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM publication.gateway_submission sub
JOIN publication.slot s ON s.slot_id = sub.slot_id
WHERE s.product_id = $1 AND s.api_asset_id = $2 AND sub.concluded_at IS NULL)`, productID, assetID).Scan(&sending)
	return sending, err
}
