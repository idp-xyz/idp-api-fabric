package ports

import (
	"context"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/developeraccess/domain"
)

// Publication is one time a release was put on a documentation target.
type Publication struct {
	TargetID    string
	PortalKey   string
	Audience    string
	Environment domain.Environment
	Action      string
	Reason      string
	At          time.Time
	// Current says the target points at the release now.
	Current bool
}

// PublishedRelease is a release that was active on a documentation target.
type PublishedRelease struct {
	ReleaseID  string
	Version    string
	RevisionID string
	// Blocked says an access block in force covers the release on a target
	// it was published to.
	Blocked bool
	// Publications are in the order they were made.
	Publications []Publication
}

// ContractChange is one difference between two revisions, in the words of the
// compatibility comparison.
type ContractChange struct {
	Classification string
	Code           string
	Pointer        string
}

type ContractComparison struct {
	Changes []ContractChange
	// Truncated says there are more changes than the comparison lists.
	Truncated bool
}

// Releases reads what an asset published. Both read for a caller the use case
// has authorized.
type Releases interface {
	// Published are the releases that were active on the documentation
	// targets of the asset: on those of the internal audience alone when
	// internalOnly is set.
	Published(ctx context.Context, product, workspace, asset string, internalOnly bool) ([]PublishedRelease, error)
	// Compare compares two revisions that releases of the asset were made of.
	Compare(ctx context.Context, product, workspace, asset, baselineRevision, revision string) (ContractComparison, error)
}
