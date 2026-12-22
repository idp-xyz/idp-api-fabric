package postgres

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

// ChangedSlots finds the slots by the unique index of target and asset.
func (s *Store) ChangedSlots(ctx context.Context, targets, assets []string) ([]ports.ChangedSlot, error) {
	if len(targets) == 0 || len(assets) == 0 {
		return nil, nil
	}
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := read.Query(ctx, `
SELECT s.slot_id, s.product_id, s.target_id, s.api_asset_id, coalesce(s.active_release_id::text, ''), s.generation,
       o.occurred_at, o.actor_issuer, o.actor_subject
FROM publication.slot s
JOIN publication.operation o ON o.slot_id = s.slot_id AND o.generation = s.generation
WHERE s.target_id = ANY($1::text[]::uuid[]) AND s.api_asset_id = ANY($2::text[]::uuid[])`, targets, assets)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (ports.ChangedSlot, error) {
		var c ports.ChangedSlot
		err := row.Scan(&c.Slot.ID, &c.Slot.ProductID, &c.Slot.TargetID, &c.Slot.AssetID, &c.Slot.ActiveReleaseID, &c.Slot.Generation,
			&c.ChangedAt, &c.ChangedBy.Issuer, &c.ChangedBy.Subject)
		c.ChangedAt = c.ChangedAt.UTC()
		return c, err
	})
}

func (s *Store) OperationFacts(ctx context.Context, productID string, assets []string, filter ports.FactFilter,
	before *ports.FactPosition, limit int) ([]ports.OperationFact, error) {
	if len(assets) == 0 {
		return nil, nil
	}
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return nil, err
	}
	at, id := factAfter(before)
	rows, err := read.Query(ctx, `
SELECT o.operation_id, o.slot_id, o.generation, o.action, coalesce(o.previous_release_id::text, ''),
       coalesce(o.release_id::text, ''), o.reason, o.actor_issuer, o.actor_subject, o.occurred_at,
       s.api_asset_id, t.target_id, t.kind, t.environment
FROM publication.slot s
JOIN publication.target t ON t.target_id = s.target_id
JOIN publication.operation o ON o.slot_id = s.slot_id
WHERE s.product_id = $1 AND s.api_asset_id = ANY($2::text[]::uuid[])
  AND ($3::timestamptz IS NULL OR (o.occurred_at, o.operation_id) < ($3, $4::uuid))
  AND ($6::timestamptz IS NULL OR o.occurred_at >= $6)
  AND ($7::timestamptz IS NULL OR o.occurred_at < $7)
  AND ($8 = '' OR o.actor_issuer = $8)
  AND ($9 = '' OR o.actor_subject = $9)
ORDER BY o.occurred_at DESC, o.operation_id DESC LIMIT $5`, productID, assets, at, id, limit,
		filter.Since, filter.Until, filter.By.Issuer, filter.By.Subject)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (ports.OperationFact, error) {
		var f ports.OperationFact
		op := &f.Operation
		err := row.Scan(&op.ID, &op.SlotID, &op.Generation, &op.Action, &op.PreviousReleaseID, &op.ReleaseID, &op.Reason,
			&op.By.Issuer, &op.By.Subject, &op.At, &f.AssetID, &f.TargetID, &f.Kind, &f.Environment)
		op.At = op.At.UTC()
		return f, err
	})
}

func factAfter(before *ports.FactPosition) (*time.Time, *string) {
	if before == nil {
		return nil, nil
	}
	return &before.At, &before.ID
}
