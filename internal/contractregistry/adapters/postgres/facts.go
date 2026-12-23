package postgres

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	bentopostgres "go.idp.xyz/idp-bento-go/postgres"

	"go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
	"go.idp.xyz/idp-api-fabric/internal/contractregistry/ports"
)

// Facts reads the revisions and releases of many assets, a statement each.
type Facts struct{ database *bentopostgres.DB }

var _ ports.Facts = (*Facts)(nil)

func NewFacts(database *bentopostgres.DB) *Facts { return &Facts{database: database} }

// ofAssets keeps the rows of v of the assets named, each with its Workspace.
const ofAssets = ` v.product_id = $1
  AND (v.api_asset_id, v.workspace_id) IN (SELECT * FROM unnest($2::text[]::uuid[], $3::text[]::uuid[]))`

const releaseSummaries = `
SELECT v.release_id, v.api_asset_id, v.revision_id, r.revision_sequence, v.release_version,
       v.prepared_at, v.prepared_by_issuer, v.prepared_by_subject
FROM contractregistry.contract_release v
JOIN contractregistry.contract_revision r ON r.revision_id = v.revision_id
WHERE` + ofAssets

const revisionSummaries = `
SELECT v.revision_id, v.api_asset_id, v.revision_sequence, s.captured_at, s.captured_by_issuer, s.captured_by_subject
FROM contractregistry.contract_revision v
JOIN contractregistry.source_snapshot s ON s.source_snapshot_id = v.source_snapshot_id
WHERE` + ofAssets

func scanReleaseSummary(row pgx.CollectableRow) (ports.ReleaseSummary, error) {
	var r ports.ReleaseSummary
	err := row.Scan(&r.ID, &r.AssetID, &r.RevisionID, &r.RevisionSequence, &r.Version,
		&r.PreparedAt, &r.PreparedBy.Issuer, &r.PreparedBy.Subject)
	r.PreparedAt = r.PreparedAt.UTC()
	return r, err
}

func scanRevisionSummary(row pgx.CollectableRow) (ports.RevisionSummary, error) {
	var r ports.RevisionSummary
	err := row.Scan(&r.ID, &r.AssetID, &r.Sequence, &r.CreatedAt, &r.CreatedBy.Issuer, &r.CreatedBy.Subject)
	r.CreatedAt = r.CreatedAt.UTC()
	return r, err
}

// summaries runs a statement over the assets, and reads nothing for none.
func summaries[T any](ctx context.Context, s *Facts, statement string, scan pgx.RowToFunc[T],
	product string, assets []domain.AssetRef, arguments ...any) ([]T, error) {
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
	rows, err := reader.Query(ctx, statement, append([]any{product, names, workspaces}, arguments...)...)
	if err != nil {
		return nil, fmt.Errorf("read revisions and releases of assets: %w", err)
	}
	return pgx.CollectRows(rows, scan)
}

func (s *Facts) Latest(ctx context.Context, product string, assets []domain.AssetRef, limit int) (map[string]ports.AssetReleases, error) {
	const statement = `
SELECT release_id, api_asset_id, revision_id, revision_sequence, release_version,
       prepared_at, prepared_by_issuer, prepared_by_subject, total
FROM (SELECT ranked.*,
             row_number() OVER (PARTITION BY api_asset_id ORDER BY prepared_at DESC, release_id DESC) AS place,
             count(*) OVER (PARTITION BY api_asset_id) AS total
      FROM (` + releaseSummaries + `) ranked) placed
WHERE place <= $4
ORDER BY api_asset_id, place`
	type counted struct {
		release ports.ReleaseSummary
		count   int
	}
	rows, err := summaries(ctx, s, statement, func(row pgx.CollectableRow) (counted, error) {
		var c counted
		r := &c.release
		err := row.Scan(&r.ID, &r.AssetID, &r.RevisionID, &r.RevisionSequence, &r.Version,
			&r.PreparedAt, &r.PreparedBy.Issuer, &r.PreparedBy.Subject, &c.count)
		r.PreparedAt = r.PreparedAt.UTC()
		return c, err
	}, product, assets, limit)
	if err != nil {
		return nil, err
	}
	latest := map[string]ports.AssetReleases{}
	for _, row := range rows {
		of := latest[row.release.AssetID]
		of.Latest, of.Count = append(of.Latest, row.release), row.count
		latest[row.release.AssetID] = of
	}
	return latest, nil
}

func (s *Facts) Releases(ctx context.Context, product string, assets []domain.AssetRef, ids []string) ([]ports.ReleaseSummary, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	return summaries(ctx, s, releaseSummaries+` AND v.release_id = ANY($4::text[]::uuid[])`, scanReleaseSummary, product, assets, ids)
}

func (s *Facts) Revisions(ctx context.Context, product string, assets []domain.AssetRef, ids []string) ([]ports.RevisionSummary, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	return summaries(ctx, s, revisionSummaries+` AND v.revision_id = ANY($4::text[]::uuid[])`, scanRevisionSummary, product, assets, ids)
}

func (s *Facts) Prepared(ctx context.Context, product string, assets []domain.AssetRef, since, until *time.Time,
	by domain.Principal, before *ports.Position, limit int) ([]ports.ReleaseSummary, error) {
	at, id := positionOf(before)
	return summaries(ctx, s, releaseSummaries+`
  AND ($4::timestamptz IS NULL OR (v.prepared_at, v.release_id) < ($4, $5::uuid))
  AND ($6::timestamptz IS NULL OR v.prepared_at >= $6)
  AND ($7::timestamptz IS NULL OR v.prepared_at < $7)
  AND ($8 = '' OR v.prepared_by_issuer = $8)
  AND ($9 = '' OR v.prepared_by_subject = $9)
ORDER BY v.prepared_at DESC, v.release_id DESC LIMIT $10`, scanReleaseSummary, product, assets,
		at, id, since, until, by.Issuer, by.Subject, limit)
}

func (s *Facts) Imported(ctx context.Context, product string, assets []domain.AssetRef, since, until *time.Time,
	by domain.Principal, before *ports.Position, limit int) ([]ports.RevisionSummary, error) {
	at, id := positionOf(before)
	return summaries(ctx, s, revisionSummaries+`
  AND ($4::timestamptz IS NULL OR (s.captured_at, v.revision_id) < ($4, $5::uuid))
  AND ($6::timestamptz IS NULL OR s.captured_at >= $6)
  AND ($7::timestamptz IS NULL OR s.captured_at < $7)
  AND ($8 = '' OR s.captured_by_issuer = $8)
  AND ($9 = '' OR s.captured_by_subject = $9)
ORDER BY s.captured_at DESC, v.revision_id DESC LIMIT $10`, scanRevisionSummary, product, assets,
		at, id, since, until, by.Issuer, by.Subject, limit)
}

func positionOf(position *ports.Position) (*time.Time, *string) {
	if position == nil {
		return nil, nil
	}
	return &position.At, &position.ID
}
