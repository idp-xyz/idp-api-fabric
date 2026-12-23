package application

import (
	"context"
	"slices"

	"go.idp.xyz/idp-api-fabric/internal/productgovernance/domain"
)

// AssetStewardship is what lets a principal care for the API assets of a
// workspace: owning the product, or maintaining the workspace.
type AssetStewardship struct {
	CatalogScope
	Maintainer bool
}

// LockAssetStewardship reads the grants of the caller under shared row locks,
// so that a change of an asset either commits before a revocation or is
// refused after it. The caller owns the transaction. A workspace that is not
// one of the product has no maintainer.
func (s *ProductGovernance) LockAssetStewardship(ctx context.Context, caller domain.Principal,
	productID domain.ProductID, workspaceID domain.WorkspaceID) (AssetStewardship, error) {
	if err := known(caller); err != nil {
		return AssetStewardship{}, err
	}
	if _, err := domain.ParseProductID(string(productID)); err != nil {
		return AssetStewardship{}, ErrProductNotFound
	}
	roles, err := s.deps.Roles.LockHeldRoles(ctx, productID, caller)
	if err != nil {
		return AssetStewardship{}, err
	}
	var maintainer bool
	if _, err := domain.ParseWorkspaceID(string(workspaceID)); err == nil {
		held, err := s.deps.Memberships.LockHeldInWorkspace(ctx, productID, workspaceID, caller)
		if err != nil {
			return AssetStewardship{}, err
		}
		maintainer = slices.ContainsFunc(held, func(membership domain.Membership) bool {
			return membership.Role == domain.RoleWorkspaceMaintainer
		})
	}
	scope, err := s.ReadCatalogScope(ctx, caller, productID)
	// Ownership is what the locked rows say.
	scope.Owner = slices.Contains(roles, domain.RoleProductOwner)
	return AssetStewardship{CatalogScope: scope, Maintainer: maintainer}, err
}

// LockWorkspaceMember says whether the principal holds any role in the
// workspace, and keeps the memberships in force until the transaction ends.
func (s *ProductGovernance) LockWorkspaceMember(ctx context.Context, productID domain.ProductID,
	workspaceID domain.WorkspaceID, principal domain.Principal) (bool, error) {
	held, err := s.deps.Memberships.LockHeldInWorkspace(ctx, productID, workspaceID, principal)
	return len(held) > 0, err
}
