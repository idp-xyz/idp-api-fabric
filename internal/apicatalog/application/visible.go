package application

import (
	"context"
	"math"

	"go.idp.xyz/idp-api-fabric/internal/apicatalog/domain"
	"go.idp.xyz/idp-api-fabric/internal/apicatalog/ports"
)

// VisibleAsset is an asset the caller reads, and whether it reads the
// revisions of the Workspace that owns it, which is what an overview takes.
type VisibleAsset struct {
	Asset         domain.Asset
	ReadsOverview bool
}

// Visible is every asset of the product the caller reads, at once, for a use
// case that says what happened to them. Who is refused is who ListAssets
// refuses. A Workspace narrows it as it narrows the list, and an asset named
// is read as GetAsset reads it, retired or not; without one, retired assets
// are left out.
func (c *Catalog) Visible(ctx context.Context, request Request, workspace domain.WorkspaceID, id domain.AssetID) ([]VisibleAsset, error) {
	return c.visible(ctx, request, workspace, id, false)
}

// VisibleWithRetired is Visible with the retired assets.
func (c *Catalog) VisibleWithRetired(ctx context.Context, request Request, workspace domain.WorkspaceID, id domain.AssetID) ([]VisibleAsset, error) {
	return c.visible(ctx, request, workspace, id, true)
}

func (c *Catalog) visible(ctx context.Context, request Request, workspace domain.WorkspaceID, id domain.AssetID, includeRetired bool) ([]VisibleAsset, error) {
	if workspace != "" && !domain.ValidIdentifier(workspace) {
		return nil, domain.ErrInvalid
	}
	scope, err := c.readScope(ctx, request, actionSearch)
	if err != nil {
		return nil, err
	}
	all := scope.Owner || scope.Security
	if !all && len(scope.Workspaces) == 0 {
		return nil, c.refuse(ctx, request, actionSearch, "", ErrForbidden)
	}
	var assets []domain.Asset
	if id != "" {
		_, asset, err := c.visibleAsset(ctx, GetAsset{Request: request, AssetID: id})
		if err != nil {
			return nil, err
		}
		if workspace == "" || asset.WorkspaceID == workspace {
			assets = []domain.Asset{asset}
		}
	} else if assets, err = c.deps.Assets.List(ctx, request.ProductID, ports.Selection{
		All: all, Workspaces: scope.Workspaces, Workspace: workspace, Limit: math.MaxInt32,
		IncludeRetired: includeRetired,
	}); err != nil {
		return nil, err
	}
	visible := make([]VisibleAsset, 0, len(assets))
	for _, asset := range assets {
		visible = append(visible, VisibleAsset{Asset: asset, ReadsOverview: scope.CanReadOverview(asset.WorkspaceID)})
	}
	return visible, nil
}
