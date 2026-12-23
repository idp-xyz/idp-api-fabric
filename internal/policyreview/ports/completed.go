package ports

import (
	"context"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/policyreview/domain"
)

// CompletedCheck is what a list of many assets says of a check.
type CompletedCheck struct {
	ID          string
	AssetID     string
	RevisionID  string
	Status      domain.Status
	CompletedAt time.Time
	RequestedBy domain.Principal
}

// CompletedChecks reads the checks of many assets of a product at once, each
// asset named by a RevisionRef without a revision. Like LatestChecks it asks
// nothing of anyone.
type CompletedChecks interface {
	// Completed are the checks of the assets behind the position, newest
	// first, by the instant they were concluded and then identifier: those
	// concluded at since or after and earlier than until, either of them nil
	// for no bound. An empty member of by keeps the checks of anyone who
	// asked for them.
	Completed(ctx context.Context, product string, assets []domain.RevisionRef, since, until *time.Time, by domain.Principal,
		before *Position, limit int) ([]CompletedCheck, error)
}
