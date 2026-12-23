package application

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"go.idp.xyz/idp-api-fabric/internal/apicatalog/domain"
	"go.idp.xyz/idp-api-fabric/internal/apicatalog/ports"
)

var (
	ErrVersionMismatch = errors.New("the API asset changed since it was read")
	ErrAssetRetired    = errors.New("the API asset is retired and takes no new work")
	ErrAssetInEffect   = errors.New("the API asset still has a release in effect")
	ErrHasRevisions    = errors.New("the API asset has contract revisions and is not removed")
	ErrAssetReferenced = errors.New("the API asset is named elsewhere and is not removed")
	ErrNotAMember      = errors.New("the responsible person is not a member of the workspace of the asset")
	ErrReplacement     = errors.New("the replacement is not another API asset of the product that is in service")
	ErrStillSending    = errors.New("a route of the API asset is being handed to the gateway")
)

// InEffect is ErrAssetInEffect with the targets that serve the asset.
type InEffect struct{ Destinations []ports.Destination }

func (e *InEffect) Error() string { return ErrAssetInEffect.Error() }
func (e *InEffect) Unwrap() error { return ErrAssetInEffect }

const (
	actionUpdate    = "asset.update"
	actionLifecycle = "asset.lifecycle"
	actionRemove    = "asset.delete"

	ownerUpdateRule = "AC-65"
	lifecycleRule   = "AC-66"
	removeRule      = "AC-67"
)

type UpdateAsset struct {
	Request
	AssetID domain.AssetID
	// Version is the version of the asset the change was made from.
	Version     int64
	Description domain.Description
}

// UpdateAsset replaces the description of an asset, for a maintainer of its
// workspace or an owner of the product.
func (c *Catalog) UpdateAsset(ctx context.Context, command UpdateAsset) (domain.Asset, error) {
	if err := command.Request.validate(); err != nil {
		return domain.Asset{}, err
	}
	if err := command.Description.Validate(); err != nil {
		return domain.Asset{}, err
	}
	return c.care(ctx, command.Request, command.AssetID, command.Version, actionUpdate, ports.HoldForChange,
		func(tx context.Context, asset domain.Asset, steward ports.Stewardship) (domain.Asset, error) {
			next, changed, err := asset.Describe(command.Description)
			if err != nil || !changed {
				return asset, err
			}
			// Whoever was named stays named after leaving; only naming
			// somebody takes a member.
			if next.Responsible != asset.Responsible {
				if err := c.requireMember(tx, asset.ProductID, asset.WorkspaceID, next.Responsible); err != nil {
					return domain.Asset{}, err
				}
			}
			if err := c.deps.Assets.Change(tx, next); err != nil {
				return domain.Asset{}, err
			}
			rule := maintainerUpdateRule
			if !steward.Maintainer {
				rule = ownerUpdateRule
			}
			if err := c.deps.Audit(tx, command.Request.entry(actionUpdate, string(asset.ID), rule, true)); err != nil {
				return domain.Asset{}, err
			}
			return next, c.deps.Events.Updated(tx, next, command.CorrelationID)
		})
}

type ChangeLifecycle struct {
	Request
	AssetID domain.AssetID
	Version int64
	Change  domain.LifecycleChange
}

// ChangeAssetLifecycle moves an asset between experimental, stable,
// deprecated and retired. Retiring takes that no target serves it: the asset
// is held so that no release is put on a target meanwhile.
func (c *Catalog) ChangeAssetLifecycle(ctx context.Context, command ChangeLifecycle) (domain.Asset, error) {
	if err := command.Request.validate(); err != nil {
		return domain.Asset{}, err
	}
	if err := command.Change.Validate(); err != nil {
		return domain.Asset{}, err
	}
	return c.care(ctx, command.Request, command.AssetID, command.Version, actionLifecycle, ports.HoldForChange,
		func(tx context.Context, asset domain.Asset, _ ports.Stewardship) (domain.Asset, error) {
			next, changed, err := asset.Move(command.Change, command.Caller, c.deps.Clock.Now())
			if err != nil || !changed {
				return asset, err
			}
			// A replacement kept from before is not asked about again.
			if to := command.Change.Replacement; to != "" && to != asset.Note.Replacement {
				if err := c.requireReplacement(tx, command.Request, to); err != nil {
					return domain.Asset{}, err
				}
			}
			if next.Lifecycle == domain.Retired {
				serving, err := c.deps.Use.InEffect(tx, asset.ProductID, placeOf(asset))
				if err != nil {
					return domain.Asset{}, err
				}
				if err := c.letGo(tx, asset, serving, command.Change.GatewayRoutesRemoved); err != nil {
					return domain.Asset{}, err
				}
				next.Note.GatewayRoutesRemoved = len(serving) > 0
			}
			if err := c.deps.Assets.Change(tx, next); err != nil {
				return domain.Asset{}, err
			}
			if err := c.deps.Audit(tx, command.Request.entry(actionLifecycle, string(asset.ID), lifecycleRule, true)); err != nil {
				return domain.Asset{}, err
			}
			return next, c.deps.Events.LifecycleChanged(tx, next, asset.Lifecycle, command.CorrelationID)
		})
}

// letGo says an asset that is served like this may be retired. Documentation is
// withdrawn first. A gateway route cannot be withdrawn here, so the caller
// confirms the gateway no longer has it, and nothing may be on its way there.
func (c *Catalog) letGo(tx context.Context, asset domain.Asset, serving []ports.Destination, confirmed bool) error {
	if len(serving) == 0 {
		return nil
	}
	if !confirmed || slices.ContainsFunc(serving, func(d ports.Destination) bool { return !d.Gateway }) {
		return &InEffect{Destinations: serving}
	}
	sending, err := c.deps.Use.StopDelivery(tx, asset.ProductID, placeOf(asset))
	if err == nil && sending {
		err = ErrStillSending
	}
	return err
}

type RemoveAsset struct {
	Request
	AssetID domain.AssetID
	Version int64
}

// RemoveAsset takes away an asset that was registered by mistake: one that
// has no revision and that nothing names. The audit record of it stays.
func (c *Catalog) RemoveAsset(ctx context.Context, command RemoveAsset) error {
	if err := command.Request.validate(); err != nil {
		return err
	}
	_, err := c.care(ctx, command.Request, command.AssetID, command.Version, actionRemove, ports.HoldForRemoval,
		func(tx context.Context, asset domain.Asset, _ ports.Stewardship) (domain.Asset, error) {
			imported, err := c.deps.Use.Imported(tx, asset.ProductID, placeOf(asset))
			if err != nil {
				return domain.Asset{}, err
			}
			if imported {
				return domain.Asset{}, ErrHasRevisions
			}
			referenced, err := c.deps.Use.Referenced(tx, asset.ProductID, placeOf(asset))
			if err != nil {
				return domain.Asset{}, err
			}
			if !referenced {
				referenced, err = c.deps.Assets.NamedAsReplacement(tx, asset.ProductID, asset.ID)
				if err != nil {
					return domain.Asset{}, err
				}
			}
			if referenced {
				return domain.Asset{}, ErrAssetReferenced
			}
			if err := c.deps.Assets.Remove(tx, asset.ProductID, asset.ID); err != nil {
				return domain.Asset{}, err
			}
			if err := c.deps.Audit(tx, command.Request.entry(actionRemove, string(asset.ID), removeRule, true)); err != nil {
				return domain.Asset{}, err
			}
			return asset, c.deps.Events.Removed(tx, asset, command.CorrelationID)
		})
	return err
}

// care runs a write on an existing asset: it locks what authorizes the
// caller, then the asset, then holds the asset to the version the caller
// read.
func (c *Catalog) care(ctx context.Context, request Request, id domain.AssetID, version int64, action string, hold ports.Hold,
	write func(context.Context, domain.Asset, ports.Stewardship) (domain.Asset, error)) (domain.Asset, error) {
	if !domain.ValidIdentifier(id) {
		return domain.Asset{}, ErrAssetNotFound
	}
	var result domain.Asset
	var refusal error
	err := c.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		// Which workspace owns the asset never changes, so it is read before
		// the grants of that workspace are locked and the asset after them.
		found, ok, err := c.deps.Assets.Find(tx, request.ProductID, id)
		if err != nil {
			return err
		}
		steward, err := c.deps.Scopes.Stewardship(tx, request.ProductID, found.WorkspaceID, request.Caller)
		if err != nil {
			return err
		}
		switch {
		case !steward.Exists:
			return ErrProductNotFound
		case !steward.Known:
			refusal = ErrProductNotFound
		case !ok:
			return ErrAssetNotFound
		case !steward.CanReadAsset(found.WorkspaceID):
			refusal = ErrAssetNotFound
		case !steward.Owner && !steward.Maintainer:
			refusal = ErrForbidden
		}
		if refusal != nil {
			return refusal
		}
		if !steward.Active {
			return ErrProductSuspended
		}
		asset, ok, err := c.deps.Assets.Held(tx, request.ProductID, id, hold)
		if err != nil {
			return err
		}
		if !ok {
			return ErrAssetNotFound
		}
		if asset.Version != version {
			return ErrVersionMismatch
		}
		result, err = write(tx, asset, steward)
		return err
	})
	if refusal != nil {
		return domain.Asset{}, c.refuse(ctx, request, action, string(id), refusal)
	}
	if err != nil {
		return domain.Asset{}, fmt.Errorf("%s: %w", action, err)
	}
	return result, nil
}

func (c *Catalog) requireMember(ctx context.Context, product domain.ProductID, workspace domain.WorkspaceID, who domain.Principal) error {
	if who == (domain.Principal{}) {
		return nil
	}
	member, err := c.deps.Scopes.Member(ctx, product, workspace, who)
	if err == nil && !member {
		err = ErrNotAMember
	}
	return err
}

// requireReplacement holds the replacement so that it is not removed before
// the asset that names it is written.
func (c *Catalog) requireReplacement(ctx context.Context, request Request, id domain.AssetID) error {
	scope, err := c.deps.Scopes.Product(ctx, request.ProductID, request.Caller)
	if err != nil {
		return err
	}
	replacement, found, err := c.deps.Assets.Held(ctx, request.ProductID, id, ports.HoldAsNamed)
	if err != nil {
		return err
	}
	if !found || !scope.CanReadAsset(replacement.WorkspaceID) || replacement.Lifecycle == domain.Retired {
		return ErrReplacement
	}
	return nil
}

// HoldAsset reads an asset of the product and keeps it from changing until the
// transaction of ctx ends, for a use case of another context that records
// something naming it. Like AssetInProduct it asks nothing of the caller.
func (c *Catalog) HoldAsset(ctx context.Context, product domain.ProductID, id domain.AssetID) (domain.Asset, error) {
	if !domain.ValidIdentifier(product) || !domain.ValidIdentifier(id) {
		return domain.Asset{}, ErrAssetNotFound
	}
	asset, found, err := c.deps.Assets.Held(ctx, product, id, ports.HoldForWork)
	if err == nil && !found {
		err = ErrAssetNotFound
	}
	return asset, err
}

// AdmitWork is HoldAsset for new work on the asset: an import, a check, a
// release or a publication. A retired asset takes none, and it is not retired
// before the work has committed.
func (c *Catalog) AdmitWork(ctx context.Context, product domain.ProductID, id domain.AssetID) (domain.Asset, error) {
	asset, err := c.HoldAsset(ctx, product, id)
	if err == nil && asset.Lifecycle == domain.Retired {
		err = ErrAssetRetired
	}
	return asset, err
}

func placeOf(asset domain.Asset) ports.AssetPlace {
	return ports.AssetPlace{ID: asset.ID, WorkspaceID: asset.WorkspaceID}
}
