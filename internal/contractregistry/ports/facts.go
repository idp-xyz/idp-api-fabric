package ports

import (
	"context"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
)

// RevisionSummary is what a list of many assets says of a revision.
type RevisionSummary struct {
	ID        string
	AssetID   string
	Sequence  int64
	CreatedAt time.Time
	CreatedBy domain.Principal
}

// ReleaseSummary is what a list of many assets says of a release.
type ReleaseSummary struct {
	ID               string
	AssetID          string
	RevisionID       string
	RevisionSequence int64
	Version          string
	PreparedAt       time.Time
	PreparedBy       domain.Principal
}

// AssetReleases are the releases of an asset prepared last, newest first,
// and how many it has.
type AssetReleases struct {
	Latest []ReleaseSummary
	Count  int
}

// Facts reads the revisions and releases of many assets of a product at once,
// each asset named with its Workspace. Like Heads it asks nothing of anyone.
type Facts interface {
	// Latest are the limit releases prepared last of each asset that has one,
	// by the identifier of the asset.
	Latest(ctx context.Context, product string, assets []domain.AssetRef, limit int) (map[string]AssetReleases, error)
	// Releases and Revisions are those of the assets among the identifiers.
	Releases(ctx context.Context, product string, assets []domain.AssetRef, ids []string) ([]ReleaseSummary, error)
	Revisions(ctx context.Context, product string, assets []domain.AssetRef, ids []string) ([]RevisionSummary, error)
	// Prepared and Imported are the releases and revisions of the assets
	// behind the position, newest first, by instant and then identifier:
	// those of since or after and earlier than until, either of them nil for
	// no bound. An empty member of by keeps those of anyone who prepared or
	// imported them.
	Prepared(ctx context.Context, product string, assets []domain.AssetRef, since, until *time.Time, by domain.Principal,
		before *Position, limit int) ([]ReleaseSummary, error)
	Imported(ctx context.Context, product string, assets []domain.AssetRef, since, until *time.Time, by domain.Principal,
		before *Position, limit int) ([]RevisionSummary, error)
}
