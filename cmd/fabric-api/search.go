package main

import (
	"cmp"
	"context"
	"slices"
	"strings"

	catalog "go.idp.xyz/idp-api-fabric/internal/apicatalog/application"
	catalogdomain "go.idp.xyz/idp-api-fabric/internal/apicatalog/domain"
	registry "go.idp.xyz/idp-api-fabric/internal/contractregistry/application"
	registrydomain "go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
	registryports "go.idp.xyz/idp-api-fabric/internal/contractregistry/ports"
	governancedomain "go.idp.xyz/idp-api-fabric/internal/productgovernance/domain"
	publicationdomain "go.idp.xyz/idp-api-fabric/internal/publication/domain"
	httptransport "go.idp.xyz/idp-api-fabric/internal/transport/http"
)

// The same operation found in several sources of an asset is taken from the
// one of the lowest of these.
const (
	searchProduction = iota
	searchSandbox
	searchLatest
)

// found is a source of the search with what is said of a hit in it.
type found struct {
	source   registryports.SearchSource
	asset    catalogdomain.Asset
	release  *httptransport.SearchRelease
	sequence int64
}

// Search decides which revisions the caller reads before anything is matched,
// and widens nothing: the assets are those the Catalog lists to it; a release
// is searched where it is in effect on an internal portal target and
// downloading it there (getPublishedArtifact) would be answered; the latest
// revision where the caller reads revisions (ADR-0014 §3).
func (w workbench) Search(ctx context.Context, query httptransport.SearchQuery) (httptransport.SearchPage, error) {
	var none httptransport.SearchPage
	visible, err := w.catalog.Visible(ctx, query.Request, "", "")
	if err != nil {
		return none, err
	}
	// The order of equal matches: by the name of the asset.
	slices.SortFunc(visible, func(a, b catalog.VisibleAsset) int {
		return cmp.Or(strings.Compare(strings.ToLower(a.Asset.DisplayName), strings.ToLower(b.Asset.DisplayName)),
			strings.Compare(string(a.Asset.ID), string(b.Asset.ID)))
	})
	product := string(query.ProductID)
	readsReleases, err := w.releaseReaders(ctx, query.Request)
	if err != nil {
		return none, err
	}
	assets := make(map[string]catalogdomain.Asset, len(visible))
	order := make(map[string]int, len(visible))
	var released, revisioned []registrydomain.AssetRef
	var releasedIDs []string
	for i, each := range visible {
		asset := each.Asset
		if asset.Lifecycle == "RETIRED" {
			continue
		}
		id := string(asset.ID)
		assets[id], order[id] = asset, i
		ref := registrydomain.AssetRef{ProductID: product, WorkspaceID: string(asset.WorkspaceID), AssetID: id}
		if readsReleases(string(asset.WorkspaceID)) {
			released, releasedIDs = append(released, ref), append(releasedIDs, id)
		}
		if each.ReadsOverview {
			revisioned = append(revisioned, ref)
		}
	}

	sources := map[[2]string]*found{} // by asset and revision
	add := func(ref registrydomain.AssetRef, revision string, priority int) *found {
		key := [2]string{ref.AssetID, revision}
		if sources[key] == nil {
			sources[key] = &found{asset: assets[ref.AssetID], source: registryports.SearchSource{
				Asset: ref, RevisionID: revision, AssetOrder: order[ref.AssetID], Priority: priority,
			}}
		}
		return sources[key]
	}
	if err := w.published(ctx, query, released, releasedIDs, add); err != nil {
		return none, err
	}
	for part := range slices.Chunk(revisioned, registry.MaxHeadAssets) {
		heads, err := w.heads.Of(ctx, product, part)
		if err != nil {
			return none, err
		}
		for _, head := range heads {
			add(head.Revision.Asset, head.Revision.ID, searchLatest).sequence = head.Revision.Sequence
		}
	}

	asked := registry.SearchQuery{ProductID: product, Text: query.Text, Limit: query.Limit}
	for _, source := range sources {
		asked.Sources = append(asked.Sources, source.source)
	}
	page, err := w.search.Find(ctx, asked)
	if err != nil {
		return none, err
	}
	result := httptransport.SearchPage{Indexing: page.Incomplete}
	for _, item := range page.Items {
		from := sources[[2]string{item.Source.Asset.AssetID, item.Source.RevisionID}]
		result.Items = append(result.Items, httptransport.SearchHit{
			Asset: from.asset, Result: item, Release: from.release, Sequence: from.sequence,
		})
	}
	return result, nil
}

// published adds the releases of the assets that are in effect on a portal
// target of the internal audience, as ActiveArtifact serves them: the product
// admits work, the configuration of the target is in force and no access
// block stands before the release.
func (w workbench) published(ctx context.Context, query httptransport.SearchQuery, refs []registrydomain.AssetRef, ids []string,
	add func(registrydomain.AssetRef, string, int) *found) error {
	if len(ids) == 0 {
		return nil
	}
	product := string(query.ProductID)
	scope, err := w.governance.ReadCatalogScope(ctx, governancedomain.Principal(query.Caller), governancedomain.ProductID(product))
	if err != nil || !scope.Active {
		return err
	}
	board, err := w.publications.Board(ctx, publicationRequestIn(query.Request), ids)
	if err != nil {
		return err
	}
	disabled, err := w.disabled(ctx, product, board.Targets)
	if err != nil {
		return err
	}
	targets := map[string]publicationdomain.Target{}
	for _, target := range board.Targets {
		if target.Audience == "internal" && !disabled[target.ID] {
			targets[target.ID] = target
		}
	}
	inEffect := map[string][]httptransport.SearchDestination{} // by release
	var releaseIDs []string
	// In the order of the assets and their targets, so that the same release
	// is said to be in the same places every time.
	for _, id := range ids {
		for _, placement := range board.Placements[id] {
			target, serves := targets[placement.TargetID]
			release := placement.ActiveReleaseID
			if placement.Kind != publicationdomain.KindPortal || !serves || release == "" || placement.Blocked {
				continue
			}
			if inEffect[release] == nil {
				releaseIDs = append(releaseIDs, release)
			}
			inEffect[release] = append(inEffect[release],
				httptransport.SearchDestination{TargetID: target.ID, Environment: target.Environment})
		}
	}
	named, err := w.registry.Releases(ctx, product, refs, releaseIDs)
	if err != nil {
		return err
	}
	byAsset := make(map[string]registrydomain.AssetRef, len(refs))
	for _, ref := range refs {
		byAsset[ref.AssetID] = ref
	}
	// Of two releases of one revision the one in production is named.
	priority := func(release registryports.ReleaseSummary) int {
		if slices.ContainsFunc(inEffect[release.ID], func(d httptransport.SearchDestination) bool {
			return d.Environment == string(governancedomain.EnvironmentProduction)
		}) {
			return searchProduction
		}
		return searchSandbox
	}
	slices.SortFunc(named, func(a, b registryports.ReleaseSummary) int {
		return cmp.Or(cmp.Compare(priority(a), priority(b)), b.PreparedAt.Compare(a.PreparedAt), strings.Compare(a.ID, b.ID))
	})
	for _, release := range named {
		source := add(byAsset[release.AssetID], release.RevisionID, priority(release))
		if source.release == nil {
			source.release = &httptransport.SearchRelease{ID: release.ID, Version: release.Version, Destinations: inEffect[release.ID]}
		}
	}
	return nil
}
