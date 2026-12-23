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
	// An ingress target serves what it points at, and what was withdrawn
	// until the gateway was read to have revoked it.
	rows, err := read.Query(ctx, `SELECT t.target_id, t.kind, t.environment, coalesce(t.portal_key, ''),
       coalesce(s.active_release_id, taken.release_id)
FROM publication.slot s JOIN publication.target t ON t.target_id = s.target_id
LEFT JOIN LATERAL (SELECT q.release_id, q.withdrawal, q.gateway_state FROM publication.gateway_submission q
                   WHERE t.kind = 'GATEWAY_INGRESS' AND q.slot_id = s.slot_id AND q.status IN ('PENDING', 'SUBMITTED')
                     AND coalesce(q.gateway_state, '') NOT IN ('FAILED', 'REJECTED', 'CANCELED', 'SUPERSEDED')
                   ORDER BY q.queued_at DESC, q.submission_id DESC LIMIT 1) taken ON true
WHERE s.product_id = $1 AND s.api_asset_id = $2 AND CASE t.kind
    WHEN 'GATEWAY_INGRESS' THEN
        EXISTS (SELECT 1 FROM publication.ingress_backend b WHERE b.target_id = t.target_id AND b.api_asset_id = s.api_asset_id)
        AND (s.active_release_id IS NOT NULL
             OR taken.release_id IS NOT NULL AND NOT (taken.withdrawal AND taken.gateway_state IS NOT DISTINCT FROM 'REVOKED'))
    ELSE s.active_release_id IS NOT NULL END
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
    OR EXISTS (SELECT 1 FROM publication.ingress_backend b JOIN publication.gateway_target g ON g.target_id = b.target_id
               WHERE g.product_id = $1 AND b.api_asset_id = $2)
    OR EXISTS (SELECT 1 FROM publication.access_block WHERE product_id = $1 AND api_asset_id = $2)`,
		productID, assetID).Scan(&named)
	return named, err
}

func (s *Store) OnIngress(ctx context.Context, assetID string) (bool, error) {
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return false, err
	}
	var bound bool
	err = read.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM publication.ingress_backend WHERE api_asset_id = $1)`, assetID).Scan(&bound)
	return bound, err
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
