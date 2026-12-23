package main

import (
	"context"
	"errors"
	"sync"

	catalog "go.idp.xyz/idp-api-fabric/internal/apicatalog/application"
	catalogdomain "go.idp.xyz/idp-api-fabric/internal/apicatalog/domain"
	registry "go.idp.xyz/idp-api-fabric/internal/contractregistry/application"
	registrydomain "go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
	accessdomain "go.idp.xyz/idp-api-fabric/internal/developeraccess/domain"
	accessports "go.idp.xyz/idp-api-fabric/internal/developeraccess/ports"
	checks "go.idp.xyz/idp-api-fabric/internal/policyreview/application"
	governance "go.idp.xyz/idp-api-fabric/internal/productgovernance/application"
	governancedomain "go.idp.xyz/idp-api-fabric/internal/productgovernance/domain"
	governanceports "go.idp.xyz/idp-api-fabric/internal/productgovernance/ports"
	publication "go.idp.xyz/idp-api-fabric/internal/publication/application"
)

// accessScopes answers Developer Access from the facts of Product Governance.
type accessScopes struct{ governance *governance.ProductGovernance }

func (s accessScopes) Standing(ctx context.Context, product string, caller accessdomain.Principal) (accessports.Standing, error) {
	scope, err := s.governance.ReadConsumerScope(ctx, governancedomain.Principal(caller), governancedomain.ProductID(product))
	return standingOf(scope), err
}

func (s accessScopes) Hold(ctx context.Context, product, workspace string, caller accessdomain.Principal) (accessports.Standing, error) {
	scope, err := s.governance.HoldConsumerScope(ctx, governancedomain.Principal(caller),
		governancedomain.ProductID(product), governancedomain.WorkspaceID(workspace))
	return standingOf(scope), err
}

func standingOf(scope governance.ConsumerScope) accessports.Standing {
	named := func(ids []governancedomain.WorkspaceID) []string {
		names := make([]string, 0, len(ids))
		for _, id := range ids {
			names = append(names, string(id))
		}
		return names
	}
	return accessports.Standing{
		Found: scope.Found, ProductName: scope.Name, Active: scope.Active, Known: scope.Known,
		Owner: scope.Owner, Security: scope.Security, Member: named(scope.Members), Maintainer: named(scope.Maintainers),
		Publisher: named(scope.Publishers), Material: named(scope.Material), Reader: named(scope.Readers),
	}
}

// accessAssets tells Developer Access of an asset of the Catalog.
type accessAssets struct{ catalog *catalog.Catalog }

func (a accessAssets) Asset(ctx context.Context, product, asset string) (accessports.Asset, error) {
	return accessAssetOf(a.catalog.AssetInProduct(ctx, catalogdomain.ProductID(product), catalogdomain.AssetID(asset)))
}

// Hold is the lock new work takes, so that the asset is neither retired nor
// removed before what stands on it has committed.
func (a accessAssets) Hold(ctx context.Context, product, asset string) (accessports.Asset, error) {
	return accessAssetOf(a.catalog.HoldAsset(ctx, catalogdomain.ProductID(product), catalogdomain.AssetID(asset)))
}

func accessAssetOf(found catalogdomain.Asset, err error) (accessports.Asset, error) {
	if errors.Is(err, catalog.ErrAssetNotFound) {
		return accessports.Asset{}, nil
	}
	if err != nil {
		return accessports.Asset{}, err
	}
	return accessports.Asset{
		Found: true, WorkspaceID: string(found.WorkspaceID), Name: found.DisplayName,
		AcceptsGrants: found.Lifecycle != catalogdomain.Retired,
	}, nil
}

// trustedIssuer says whether a principal of the issuer can act here: the one
// issuer this process verifies tokens of.
type trustedIssuer string

func (t trustedIssuer) Trusted(issuer string) bool { return issuer == string(t) }

// comparisonCacheSize bounds the comparisons kept. A comparison is of two
// recorded revisions, which never change, under the tools of this process.
const comparisonCacheSize = 500

type comparisonKey struct{ baseline, revision string }

// accessReleases is what Developer Access reads of the releases of an asset:
// Publication says where each was active, the Registry what it is, and Policy
// & Review how two of them differ.
type accessReleases struct {
	documents *publication.Documents
	releases  *registry.Releases
	checks    *checks.Checks

	mutex    sync.Mutex
	compared map[comparisonKey]accessports.ContractComparison
}

func (a *accessReleases) Published(ctx context.Context, product, workspace, asset string, internalOnly bool) ([]accessports.PublishedRelease, error) {
	audience := ""
	if internalOnly {
		audience = string(governancedomain.AudienceInternal)
	}
	history, err := a.documents.History(ctx, product, asset, audience)
	if err != nil {
		return nil, err
	}
	ref := registrydomain.AssetRef{ProductID: product, WorkspaceID: workspace, AssetID: asset}
	published := make([]accessports.PublishedRelease, 0, len(history))
	for _, documented := range history {
		release, err := a.releases.FindRelease(ctx, ref, documented.ReleaseID)
		if err != nil {
			return nil, err
		}
		entry := accessports.PublishedRelease{
			ReleaseID: release.ID, Version: release.Version, RevisionID: release.RevisionID, Blocked: documented.Blocked,
		}
		for _, p := range documented.Publications {
			entry.Publications = append(entry.Publications, accessports.Publication{
				TargetID: p.Target.ID, PortalKey: p.Target.PortalKey, Audience: p.Target.Audience,
				Environment: accessdomain.Environment(p.Target.Environment), Action: string(p.Action),
				Reason: p.Reason, At: p.At, Current: p.Current,
			})
		}
		published = append(published, entry)
	}
	return published, nil
}

func (a *accessReleases) Compare(ctx context.Context, product, workspace, asset, baselineID, revisionID string) (accessports.ContractComparison, error) {
	key := comparisonKey{baselineID, revisionID}
	a.mutex.Lock()
	kept, found := a.compared[key]
	a.mutex.Unlock()
	if found {
		return kept, nil
	}
	ref := registrydomain.AssetRef{ProductID: product, WorkspaceID: workspace, AssetID: asset}
	baseline, baselineFiles, err := a.releases.RevisionSource(ctx, ref, baselineID)
	if err != nil {
		return accessports.ContractComparison{}, err
	}
	revision, files, err := a.releases.RevisionSource(ctx, ref, revisionID)
	if err != nil {
		return accessports.ContractComparison{}, err
	}
	compared, err := a.checks.CompareSources(sourceOfRevision(baseline, baselineFiles), sourceOfRevision(revision, files))
	if errors.Is(err, checks.ErrBaselineMismatch) {
		return accessports.ContractComparison{}, errors.New("two releases of an asset are of different specifications")
	}
	if err != nil {
		return accessports.ContractComparison{}, err
	}
	result := accessports.ContractComparison{Truncated: compared.Truncated}
	for _, change := range compared.Changes {
		result.Changes = append(result.Changes, accessports.ContractChange{
			Classification: string(change.Classification), Code: change.Code, Pointer: change.Pointer,
		})
	}
	a.mutex.Lock()
	defer a.mutex.Unlock()
	if a.compared == nil || len(a.compared) >= comparisonCacheSize {
		a.compared = map[comparisonKey]accessports.ContractComparison{}
	}
	a.compared[key] = result
	return result, nil
}

func (a auditTrail) recordAccess(ctx context.Context, entry accessports.AuditEntry) error {
	return a.Record(ctx, governanceports.AuditEntry{
		Actor: governancedomain.Principal(entry.Actor), ProductID: governancedomain.ProductID(entry.ProductID),
		ResourceType: entry.ResourceType, ResourceID: entry.ResourceID, CorrelationID: entry.CorrelationID,
		Action: entry.Action, Rule: entry.Rule, Allowed: entry.Allowed,
	})
}
