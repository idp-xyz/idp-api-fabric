package main

import (
	"context"
	"time"

	catalogdomain "go.idp.xyz/idp-api-fabric/internal/apicatalog/domain"
	catalogports "go.idp.xyz/idp-api-fabric/internal/apicatalog/ports"
	registry "go.idp.xyz/idp-api-fabric/internal/contractregistry/application"
	registrydomain "go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
	access "go.idp.xyz/idp-api-fabric/internal/developeraccess/application"
	governance "go.idp.xyz/idp-api-fabric/internal/productgovernance/application"
	governancedomain "go.idp.xyz/idp-api-fabric/internal/productgovernance/domain"
	governanceports "go.idp.xyz/idp-api-fabric/internal/productgovernance/ports"
	publication "go.idp.xyz/idp-api-fabric/internal/publication/application"
	publicationdomain "go.idp.xyz/idp-api-fabric/internal/publication/domain"
)

// Product Governance exposes scope facts and the authorizing membership
// lock. The Catalog consumes neither its adapters nor its database schema.
type catalogScopes struct{ governance *governance.ProductGovernance }

func (s catalogScopes) Product(ctx context.Context, product catalogdomain.ProductID, actor catalogdomain.Principal) (catalogports.ProductScope, error) {
	scope, err := s.governance.ReadCatalogScope(ctx, governancedomain.Principal(actor), governancedomain.ProductID(product))
	return catalogScopeOf(scope), err
}

func (s catalogScopes) Registration(ctx context.Context, product catalogdomain.ProductID, workspace catalogdomain.WorkspaceID, actor catalogdomain.Principal) (catalogports.RegistrationScope, error) {
	scope, err := s.governance.LockCatalogRegistration(ctx, governancedomain.Principal(actor),
		governancedomain.ProductID(product), governancedomain.WorkspaceID(workspace))
	return catalogports.RegistrationScope{
		ProductScope: catalogScopeOf(scope.CatalogScope), WorkspaceExists: scope.WorkspaceFound, Maintainer: scope.Maintainer,
	}, err
}

func (s catalogScopes) Stewardship(ctx context.Context, product catalogdomain.ProductID, workspace catalogdomain.WorkspaceID, actor catalogdomain.Principal) (catalogports.Stewardship, error) {
	scope, err := s.governance.LockAssetStewardship(ctx, governancedomain.Principal(actor),
		governancedomain.ProductID(product), governancedomain.WorkspaceID(workspace))
	return catalogports.Stewardship{ProductScope: catalogScopeOf(scope.CatalogScope), Maintainer: scope.Maintainer}, err
}

func (s catalogScopes) Member(ctx context.Context, product catalogdomain.ProductID, workspace catalogdomain.WorkspaceID, who catalogdomain.Principal) (bool, error) {
	return s.governance.LockWorkspaceMember(ctx, governancedomain.ProductID(product), governancedomain.WorkspaceID(workspace),
		governancedomain.Principal(who))
}

// assetUse is what Contract Registry and Publication keep of an asset.
type assetUse struct {
	heads        *registry.Heads
	publications *publication.AssetUse
	access       *access.AssetUse
	clock        catalogports.Clock
}

func (u assetUse) InEffect(ctx context.Context, product catalogdomain.ProductID, asset catalogports.AssetPlace) ([]catalogports.Destination, error) {
	serving, err := u.publications.Serving(ctx, string(product), string(asset.ID))
	if err != nil {
		return nil, err
	}
	destinations := make([]catalogports.Destination, 0, len(serving))
	for _, s := range serving {
		destinations = append(destinations, catalogports.Destination{
			TargetID: s.TargetID, Gateway: s.Kind == publicationdomain.KindGatewayRoute,
			Ingress:     s.Kind == publicationdomain.KindGatewayIngress,
			Environment: s.Environment, PortalKey: s.PortalKey, ReleaseID: s.ReleaseID,
		})
	}
	return destinations, nil
}

func (u assetUse) Imported(ctx context.Context, product catalogdomain.ProductID, asset catalogports.AssetPlace) (bool, error) {
	heads, err := u.heads.Of(ctx, string(product), []registrydomain.AssetRef{
		{ProductID: string(product), WorkspaceID: string(asset.WorkspaceID), AssetID: string(asset.ID)},
	})
	return len(heads) > 0, err
}

func (u assetUse) Referenced(ctx context.Context, product catalogdomain.ProductID, asset catalogports.AssetPlace) (bool, error) {
	named, err := u.publications.Named(ctx, string(product), string(asset.ID))
	if err != nil || named {
		return named, err
	}
	return u.access.Named(ctx, string(product), string(asset.ID))
}

func (u assetUse) StopDelivery(ctx context.Context, product catalogdomain.ProductID, asset catalogports.AssetPlace) (bool, error) {
	return u.publications.StopDelivery(ctx, string(product), string(asset.ID), u.clock.Now().UTC().Truncate(time.Microsecond))
}

func catalogScopeOf(scope governance.CatalogScope) catalogports.ProductScope {
	workspaces := make([]catalogdomain.WorkspaceID, 0, len(scope.Workspaces))
	for _, workspace := range scope.Workspaces {
		workspaces = append(workspaces, catalogdomain.WorkspaceID(workspace))
	}
	readers := make([]catalogdomain.WorkspaceID, 0, len(scope.ContractReaders))
	for _, workspace := range scope.ContractReaders {
		readers = append(readers, catalogdomain.WorkspaceID(workspace))
	}
	return catalogports.ProductScope{
		Exists: scope.Found, Active: scope.Active, Known: scope.Known, Owner: scope.Owner, Security: scope.Security, Workspaces: workspaces,
		Readers: readers,
	}
}

func (a auditTrail) recordCatalog(ctx context.Context, entry catalogports.AuditEntry) error {
	return a.Record(ctx, governanceports.AuditEntry{
		Actor: governancedomain.Principal(entry.Actor), ProductID: governancedomain.ProductID(entry.ProductID),
		ResourceType: "APIAsset", ResourceID: entry.ResourceID, CorrelationID: entry.CorrelationID,
		Action: entry.Action, Rule: entry.Rule, Allowed: entry.Allowed,
	})
}
