package postgres

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"go.idp.xyz/idp-api-fabric/internal/policyreview/domain"
	"go.idp.xyz/idp-api-fabric/internal/policyreview/ports"
)

var _ ports.CompletedChecks = (*CheckRuns)(nil)

const completedChecks = `
SELECT check_run_id, api_asset_id, revision_id, status, completed_at, requested_by_issuer, requested_by_subject
FROM policyreview.check_run
WHERE product_id = $1
  AND (api_asset_id, workspace_id) IN (SELECT * FROM unnest($2::text[]::uuid[], $3::text[]::uuid[]))
  AND ($4::timestamptz IS NULL OR (completed_at, check_run_id) < ($4, $5::uuid))
  AND ($6::timestamptz IS NULL OR completed_at >= $6)
  AND ($7::timestamptz IS NULL OR completed_at < $7)
  AND ($8 = '' OR requested_by_issuer = $8)
  AND ($9 = '' OR requested_by_subject = $9)
ORDER BY completed_at DESC, check_run_id DESC LIMIT $10`

func (s *CheckRuns) Completed(ctx context.Context, product string, assets []domain.RevisionRef, since, until *time.Time,
	by domain.Principal, before *ports.Position, limit int) ([]ports.CompletedCheck, error) {
	if len(assets) == 0 {
		return nil, nil
	}
	reader, err := s.database.ReadExecutor(ctx)
	if err != nil {
		return nil, err
	}
	names, workspaces := make([]string, 0, len(assets)), make([]string, 0, len(assets))
	for _, asset := range assets {
		names, workspaces = append(names, asset.AssetID), append(workspaces, asset.WorkspaceID)
	}
	var at *time.Time
	var id *string
	if before != nil {
		at, id = &before.At, &before.ID
	}
	rows, err := reader.Query(ctx, completedChecks, product, names, workspaces, at, id, since, until, by.Issuer, by.Subject, limit)
	if err != nil {
		return nil, fmt.Errorf("read completed check runs: %w", err)
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (ports.CompletedCheck, error) {
		var c ports.CompletedCheck
		err := row.Scan(&c.ID, &c.AssetID, &c.RevisionID, &c.Status, &c.CompletedAt, &c.RequestedBy.Issuer, &c.RequestedBy.Subject)
		c.CompletedAt = c.CompletedAt.UTC()
		return c, err
	})
}
