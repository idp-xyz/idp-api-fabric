package postgres

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"go.idp.xyz/idp-api-fabric/internal/apicatalog/domain"
	"go.idp.xyz/idp-api-fabric/internal/apicatalog/ports"
)

// The strengths of the locks are what orders writers (see ports.Hold): a
// change takes FOR NO KEY UPDATE, which excludes the FOR SHARE of work and
// lets a change of another asset still name this one.
var holds = map[ports.Hold]string{
	ports.HoldAsNamed:    " FOR KEY SHARE",
	ports.HoldForWork:    " FOR SHARE",
	ports.HoldForChange:  " FOR NO KEY UPDATE",
	ports.HoldForRemoval: " FOR UPDATE",
}

func (s *Assets) Held(ctx context.Context, product domain.ProductID, id domain.AssetID, hold ports.Hold) (domain.Asset, bool, error) {
	writer, err := s.database.RequireExecutor(ctx)
	if err != nil {
		return domain.Asset{}, false, err
	}
	rows, err := writer.Query(ctx, selectAsset+" AND api_asset_id = $2"+holds[hold], string(product), string(id))
	if err != nil {
		return domain.Asset{}, false, fmt.Errorf("hold an API asset: %w", err)
	}
	asset, err := pgx.CollectOneRow(rows, scanAsset)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.Asset{}, false, nil
	}
	return asset, err == nil, err
}

const changeAsset = `
UPDATE apicatalog.api_asset SET
    display_name = $3, domain_key = $4, lifecycle = $5, aggregate_version = $6,
    responsible_issuer = NULLIF($7, ''), responsible_subject = NULLIF($8, ''), contact = NULLIF($9, ''),
    lifecycle_reason = NULLIF($10, ''), sunset_date = NULLIF($11, '')::date,
    replacement_asset_id = NULLIF($12, '')::uuid, lifecycle_changed_at = $13,
    lifecycle_changed_by_issuer = NULLIF($14, ''), lifecycle_changed_by_subject = NULLIF($15, ''),
    gateway_routes_removed = NULLIF($16, false)
WHERE product_id = $1 AND api_asset_id = $2 AND aggregate_version = $6 - 1`

func (s *Assets) Change(ctx context.Context, asset domain.Asset) error {
	writer, err := s.database.RequireExecutor(ctx)
	if err != nil {
		return err
	}
	var changedAt any
	if !asset.Note.ChangedAt.IsZero() {
		changedAt = asset.Note.ChangedAt
	}
	written, err := writer.Exec(ctx, changeAsset, string(asset.ProductID), string(asset.ID),
		asset.DisplayName, asset.DomainKey, string(asset.Lifecycle), asset.Version,
		asset.Responsible.Issuer, asset.Responsible.Subject, asset.Contact,
		asset.Note.Reason, asset.Note.SunsetDate, string(asset.Note.Replacement), changedAt,
		asset.Note.ChangedBy.Issuer, asset.Note.ChangedBy.Subject, asset.Note.GatewayRoutesRemoved)
	if err != nil {
		return fmt.Errorf("change an API asset: %w", err)
	}
	if written.RowsAffected() != 1 {
		return errors.New("the API asset held for change is not at the version read")
	}
	return nil
}

func (s *Assets) Remove(ctx context.Context, product domain.ProductID, id domain.AssetID) error {
	writer, err := s.database.RequireExecutor(ctx)
	if err != nil {
		return err
	}
	if _, err := writer.Exec(ctx, `DELETE FROM apicatalog.api_asset WHERE product_id = $1 AND api_asset_id = $2`,
		string(product), string(id)); err != nil {
		return fmt.Errorf("remove an API asset: %w", err)
	}
	return nil
}

func (s *Assets) NamedAsReplacement(ctx context.Context, product domain.ProductID, id domain.AssetID) (bool, error) {
	reader, err := s.database.ReadExecutor(ctx)
	if err != nil {
		return false, err
	}
	var named bool
	err = reader.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM apicatalog.api_asset
WHERE product_id = $1 AND replacement_asset_id = $2)`, string(product), string(id)).Scan(&named)
	return named, err
}
