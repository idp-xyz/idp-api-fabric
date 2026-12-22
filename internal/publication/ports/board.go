package ports

import (
	"time"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
)

// ChangedSlot is a slot with when and by whom its last operation was made.
type ChangedSlot struct {
	Slot      domain.Slot
	ChangedAt time.Time
	ChangedBy domain.Principal
}

// SlotRef names what an access block would have to cover.
type SlotRef struct {
	TargetID  string
	AssetID   string
	ReleaseID string
}

// FactPosition is where a page of what happened starts: behind the fact of
// the instant and identifier, newest first.
type FactPosition struct {
	At time.Time
	ID string
}

// OperationFact is a slot operation with the asset and target it is of.
type OperationFact struct {
	Operation   domain.Operation
	AssetID     string
	TargetID    string
	Kind        domain.TargetKind
	Environment string
}

// FailedRoute is the latest submission of a route of a slot that failed.
type FailedRoute struct {
	SubmissionID     string
	AssetID          string
	TargetID         string
	Environment      string
	ReleaseID        string
	RouteOperationID string
	Reason           string
	At               time.Time
}

// BlockedScope is what an access block in force stops of an asset on a
// target: every release of it, or with a ReleaseID that release only.
type BlockedScope struct{ AssetID, TargetID, ReleaseID string }
