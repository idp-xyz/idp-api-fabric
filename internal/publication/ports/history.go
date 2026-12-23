package ports

import (
	"context"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
)

// DocumentPublication is an operation that put a release on a portal target.
type DocumentPublication struct {
	Target    domain.Target
	ReleaseID string
	Action    domain.Action
	Reason    string
	At        time.Time
	// Current says the slot points at the release now.
	Current bool
}

// DocumentHistory reads what an asset published to its portal targets, for
// its changelog.
type DocumentHistory interface {
	ReleaseBlocks
	// DocumentPublications are the activations and restorations of releases
	// of the asset on portal targets, oldest first: on those of the audience,
	// or on all when it is empty.
	DocumentPublications(ctx context.Context, productID, assetID, audience string) ([]DocumentPublication, error)
	Blocked(ctx context.Context, productID string, refs []SlotRef) ([]bool, error)
}
