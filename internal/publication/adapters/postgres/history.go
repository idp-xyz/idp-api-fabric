package postgres

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

func (s *Store) DocumentPublications(ctx context.Context, productID, assetID, audience string) ([]ports.DocumentPublication, error) {
	const query = `SELECT t.target_id::text, t.portal_key, t.audience, t.environment,
    o.release_id::text, o.action, o.reason, o.occurred_at, coalesce(s.active_release_id = o.release_id, false)
FROM publication.slot s
JOIN publication.target t ON t.target_id = s.target_id
JOIN publication.operation o ON o.slot_id = s.slot_id
WHERE s.product_id = $1 AND s.api_asset_id = $2 AND t.kind = 'PORTAL' AND o.action IN ('ACTIVATE', 'RESTORE')
  AND ($3 = '' OR t.audience = $3)
ORDER BY o.occurred_at, o.operation_id`
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := read.Query(ctx, query, productID, assetID, audience)
	if err != nil {
		return nil, fmt.Errorf("read the publications of an asset: %w", err)
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (ports.DocumentPublication, error) {
		p := ports.DocumentPublication{Target: domain.Target{ProductID: productID, Kind: domain.KindPortal}}
		err := row.Scan(&p.Target.ID, &p.Target.PortalKey, &p.Target.Audience, &p.Target.Environment,
			&p.ReleaseID, &p.Action, &p.Reason, &p.At, &p.Current)
		p.At = p.At.UTC()
		return p, err
	})
}
