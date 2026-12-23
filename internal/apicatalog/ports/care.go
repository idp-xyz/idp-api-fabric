package ports

import (
	"context"

	"go.idp.xyz/idp-api-fabric/internal/apicatalog/domain"
)

// Hold is the lock a transaction takes on the row of an asset. What orders
// new work on an asset with its retirement and removal is this row: work
// holds it shared, a change of the asset excludes that, and so whichever
// commits first is seen by the other.
type Hold int

const (
	// HoldAsNamed keeps the asset from being removed, and no more: it is
	// taken on an asset that another one names as its replacement.
	HoldAsNamed Hold = iota
	// HoldForWork keeps the asset as it is until the transaction ends.
	HoldForWork
	// HoldForChange is for the transaction that changes the asset.
	HoldForChange
	// HoldForRemoval is for the transaction that removes it.
	HoldForRemoval
)

// Destination is a target that serves a release of an asset now.
type Destination struct {
	TargetID string
	Gateway  bool
	// Ingress is a target of the gateway whose routes can be withdrawn.
	Ingress     bool
	Environment string
	PortalKey   string
	ReleaseID   string
}

// Use is what other contexts keep of an asset. Its methods are trusted
// queries, asked inside the transaction that holds the asset.
type Use interface {
	// InEffect returns the targets that serve a release of the asset.
	InEffect(context.Context, domain.ProductID, AssetPlace) ([]Destination, error)
	// Imported says the asset has a contract revision.
	Imported(context.Context, domain.ProductID, AssetPlace) (bool, error)
	// Referenced says something outside the Catalog names the asset, so
	// that removing it would leave that naming nothing.
	Referenced(context.Context, domain.ProductID, AssetPlace) (bool, error)
	// StopDelivery drops the routes of the asset queued for a gateway and
	// never sent, and says whether one that was sent is still being followed.
	StopDelivery(context.Context, domain.ProductID, AssetPlace) (bool, error)
}

// Stewardship is what the caller holds that lets it care for the assets of a
// Workspace, locked until the transaction ends.
type Stewardship struct {
	ProductScope
	Maintainer bool
}

type Stewards interface {
	Stewardship(context.Context, domain.ProductID, domain.WorkspaceID, domain.Principal) (Stewardship, error)
	// Member says the principal is a member of the Workspace, and holds the
	// membership until the transaction ends.
	Member(context.Context, domain.ProductID, domain.WorkspaceID, domain.Principal) (bool, error)
}

type CareStore interface {
	// Held reads the asset under the lock; it reads what is committed once
	// the lock is granted.
	Held(context.Context, domain.ProductID, domain.AssetID, Hold) (domain.Asset, bool, error)
	// Change writes the description and lifecycle of an asset held for
	// change.
	Change(context.Context, domain.Asset) error
	Remove(context.Context, domain.ProductID, domain.AssetID) error
	// NamedAsReplacement says another asset names this one.
	NamedAsReplacement(context.Context, domain.ProductID, domain.AssetID) (bool, error)
}

type CareEvents interface {
	Updated(context.Context, domain.Asset, string) error
	LifecycleChanged(context.Context, domain.Asset, domain.Lifecycle, string) error
	Removed(context.Context, domain.Asset, string) error
}
