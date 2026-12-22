package postgres

import (
	"context"

	"github.com/jackc/pgx/v5"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
)

// KeyedTargets are the targets on whose slots of the asset of the request the
// caller put the release under the idempotency key.
func (s *Store) KeyedTargets(ctx context.Context, request domain.Request, keyDigest, releaseID string) ([]string, error) {
	const query = `SELECT slot.target_id::text FROM publication.slot slot
JOIN publication.operation op ON op.slot_id = slot.slot_id
WHERE slot.product_id = $1 AND slot.api_asset_id = $2 AND op.key_digest = $3
    AND op.release_id::text = $4 AND op.actor_issuer = $5 AND op.actor_subject = $6`
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := read.Query(ctx, query, request.ProductID, request.AssetID, keyDigest, releaseID,
		request.Caller.Issuer, request.Caller.Subject)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}
