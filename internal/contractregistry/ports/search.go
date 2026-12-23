package ports

import (
	"context"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
)

// SearchSource is a revision a search looks into. AssetOrder places its asset
// among equal matches, and of the same operation in two sources of an asset
// the one of the lower Priority is kept.
type SearchSource struct {
	Asset      domain.AssetRef
	RevisionID string
	AssetOrder int
	Priority   int
}

// SearchHit is an operation that matched, in the source it is kept from.
type SearchHit struct {
	Source    SearchSource
	Operation domain.SearchOperation
}

type SearchIndex interface {
	// Unindexed are those of the revisions that have no index yet.
	Unindexed(ctx context.Context, revisions []string) (map[string]bool, error)
	// Put records the index of a revision, unless it has one. It needs a
	// transaction.
	Put(ctx context.Context, product, revision string, operations []domain.SearchOperation, at time.Time) error
	// Match returns the best limit operations of the sources in which every
	// word is found, the best first. Nothing outside the sources is looked at.
	Match(ctx context.Context, sources []SearchSource, words []string, phrase string, limit int) ([]SearchHit, error)
}
