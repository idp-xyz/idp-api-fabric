package main

import (
	"context"

	catalog "go.idp.xyz/idp-api-fabric/internal/apicatalog/application"
	catalogdomain "go.idp.xyz/idp-api-fabric/internal/apicatalog/domain"
	registrydomain "go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
	registryports "go.idp.xyz/idp-api-fabric/internal/contractregistry/ports"
	governance "go.idp.xyz/idp-api-fabric/internal/productgovernance/application"
	governancedomain "go.idp.xyz/idp-api-fabric/internal/productgovernance/domain"
	governanceports "go.idp.xyz/idp-api-fabric/internal/productgovernance/ports"
)

type revisionScopes struct {
	catalog    *catalog.Catalog
	governance *governance.ProductGovernance
}

func (s revisionScopes) Asset(ctx context.Context, query registryports.ScopeQuery) (registryports.AssetScope, error) {
	asset, err := s.catalog.GetAsset(ctx, catalog.GetAsset{
		Request: catalog.Request{
			Caller: catalogdomain.Principal(query.Caller), ProductID: catalogdomain.ProductID(query.ProductID),
			CorrelationID: query.CorrelationID,
		},
		AssetID: catalogdomain.AssetID(query.AssetID),
	})
	if err != nil {
		return registryports.AssetScope{}, err
	}
	return registryports.AssetScope{
		Asset: registrydomain.AssetRef{ProductID: string(asset.ProductID), WorkspaceID: string(asset.WorkspaceID), AssetID: string(asset.ID)},
		HTTP:  asset.Kind == catalogdomain.KindHTTP, ProviderID: string(asset.ProviderID),
	}, nil
}

// Author is asked inside the transaction that records an import or a check,
// which is where the asset is held against being retired or removed.
func (s revisionScopes) Author(ctx context.Context, caller registrydomain.Principal, asset registrydomain.AssetRef, importing bool) (bool, bool, error) {
	author, active, err := s.governance.RevisionAuthor(ctx, governancedomain.Principal(caller),
		governancedomain.ProductID(asset.ProductID), governancedomain.WorkspaceID(asset.WorkspaceID), importing)
	if err == nil && author {
		err = s.admitWork(ctx, asset.ProductID, asset.AssetID)
	}
	return author, active, err
}

func (s revisionScopes) admitWork(ctx context.Context, product, asset string) error {
	_, err := s.catalog.AdmitWork(ctx, catalogdomain.ProductID(product), catalogdomain.AssetID(asset))
	return err
}

func (s revisionScopes) Reader(ctx context.Context, caller registrydomain.Principal, asset registrydomain.AssetRef) (bool, error) {
	return s.governance.RevisionReader(ctx, governancedomain.Principal(caller),
		governancedomain.ProductID(asset.ProductID), governancedomain.WorkspaceID(asset.WorkspaceID))
}

func (a auditTrail) recordRevision(ctx context.Context, entry registryports.AuditEntry) error {
	resource, id := "ContractRevision", entry.RevisionID
	if entry.Action == "release.prepare" || entry.Action == "release.read" || entry.Action == "release.download" {
		resource, id = "ContractRelease", entry.ReleaseID
	}
	return a.Record(ctx, governanceports.AuditEntry{
		Actor: governancedomain.Principal(entry.Query.Caller), ProductID: governancedomain.ProductID(entry.Query.ProductID),
		ResourceType: resource, ResourceID: id, CorrelationID: entry.Query.CorrelationID,
		Action: entry.Action, Rule: entry.Rule, Allowed: entry.Allowed,
	})
}
