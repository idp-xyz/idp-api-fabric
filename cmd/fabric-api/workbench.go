package main

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"time"

	catalog "go.idp.xyz/idp-api-fabric/internal/apicatalog/application"
	registry "go.idp.xyz/idp-api-fabric/internal/contractregistry/application"
	registrydomain "go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
	registryports "go.idp.xyz/idp-api-fabric/internal/contractregistry/ports"
	checkdomain "go.idp.xyz/idp-api-fabric/internal/policyreview/domain"
	checkports "go.idp.xyz/idp-api-fabric/internal/policyreview/ports"
	governance "go.idp.xyz/idp-api-fabric/internal/productgovernance/application"
	governancedomain "go.idp.xyz/idp-api-fabric/internal/productgovernance/domain"
	governanceports "go.idp.xyz/idp-api-fabric/internal/productgovernance/ports"
	publication "go.idp.xyz/idp-api-fabric/internal/publication/application"
	publicationdomain "go.idp.xyz/idp-api-fabric/internal/publication/domain"
	publicationports "go.idp.xyz/idp-api-fabric/internal/publication/ports"
	httptransport "go.idp.xyz/idp-api-fabric/internal/transport/http"
)

// boardReleases is how many of the releases of an asset the board shows.
const boardReleases = 5

// workbench composes the release board and the activity of a product from the
// reads each context makes of many assets at once (ADR-0012).
//
// It widens nothing: the assets are those the Catalog lists to the caller,
// and what is said of each is read only where the single read of it would be
// answered. Publication decides that for slots itself; for releases it is
// where ReleaseReaderScope says the caller reads them, and for revisions and
// checks where the asset has an overview.
type workbench struct {
	catalog      *catalog.Catalog
	governance   *governance.ProductGovernance
	registry     registryports.Facts
	checks       checkports.CompletedChecks
	publications *publication.Publication
	// heads and search serve the search by operation and field (search.go).
	heads  *registry.Heads
	search *registry.Search
}

var _ httptransport.Workbench = workbench{}

// releaseReaders says in which workspaces the caller reads releases, as
// listContractReleases decides it: the product owner everywhere, and whoever
// holds a reading grant in the workspace. A security role reads slots and no
// release.
func (w workbench) releaseReaders(ctx context.Context, request catalog.Request) (func(workspace string) bool, error) {
	readers, err := w.governance.ReleaseReaderScope(ctx, governancedomain.Principal(request.Caller), governancedomain.ProductID(request.ProductID))
	return func(workspace string) bool {
		return readers.Owner || slices.Contains(readers.Workspaces, governancedomain.WorkspaceID(workspace))
	}, err
}

func publicationRequestIn(request catalog.Request) publicationdomain.Request {
	return publicationdomain.Request{
		Caller: publicationdomain.Principal(request.Caller), ProductID: string(request.ProductID), CorrelationID: request.CorrelationID,
	}
}

func (w workbench) Board(ctx context.Context, query httptransport.BoardQuery) (httptransport.ReleaseBoardPage, error) {
	var none httptransport.ReleaseBoardPage
	listed, err := w.catalog.ListAssets(ctx, catalog.ListAssets{
		Request: query.Request, WorkspaceID: query.WorkspaceID, PageSize: query.PageSize, After: query.After,
		IncludeRetired: query.IncludeRetired,
	})
	if err != nil {
		return none, err
	}
	ids := make([]string, 0, len(listed.Items))
	for _, view := range listed.Items {
		ids = append(ids, string(view.Asset.ID))
	}
	board, err := w.publications.Board(ctx, publicationRequestIn(query.Request), ids)
	if err != nil {
		return none, err
	}
	readsReleases, err := w.releaseReaders(ctx, query.Request)
	if err != nil {
		return none, err
	}
	product := string(query.ProductID)
	var released []registrydomain.AssetRef
	var active []string
	for _, view := range listed.Items {
		asset := view.Asset
		if !readsReleases(string(asset.WorkspaceID)) {
			continue
		}
		released = append(released, registrydomain.AssetRef{ProductID: product, WorkspaceID: string(asset.WorkspaceID), AssetID: string(asset.ID)})
		for _, placement := range board.Placements[string(asset.ID)] {
			if placement.ActiveReleaseID != "" {
				active = append(active, placement.ActiveReleaseID)
			}
		}
	}
	latest, err := w.registry.Latest(ctx, product, released, boardReleases)
	if err != nil {
		return none, err
	}
	// An active release need not be among the latest.
	named, err := w.registry.Releases(ctx, product, released, active)
	if err != nil {
		return none, err
	}
	releases := make(map[string]registryports.ReleaseSummary, len(named))
	for _, release := range named {
		releases[release.ID] = release
	}

	// The one thing the board tells beyond the single reads: a security role
	// lists no workspace, and would see its assets under no name.
	var workspaces map[governancedomain.WorkspaceID]string
	if len(listed.Items) > 0 {
		if workspaces, err = w.governance.WorkspaceNames(ctx, governancedomain.ProductID(product)); err != nil {
			return none, err
		}
	}

	disabled, err := w.disabled(ctx, product, board.Targets)
	if err != nil {
		return none, err
	}
	page := httptransport.ReleaseBoardPage{Targets: board.Targets, Gateways: board.Gateways, Ingresses: board.Ingresses, Disabled: disabled, Next: listed.Next}
	for _, view := range listed.Items {
		id := string(view.Asset.ID)
		row := httptransport.BoardRow{View: view, WorkspaceName: workspaces[governancedomain.WorkspaceID(view.Asset.WorkspaceID)]}
		// The sequence of a revision is for whoever reads the revisions.
		revisions := view.Overview != nil
		if readsReleases(string(view.Asset.WorkspaceID)) {
			of := latest[id]
			row.Releases, row.ReleaseCount = append([]registryports.ReleaseSummary{}, of.Latest...), of.Count
			if !revisions {
				for i := range row.Releases {
					row.Releases[i].RevisionSequence = 0
				}
			}
		}
		if placements, reads := board.Placements[id]; reads {
			row.Blocks = append([]publicationports.BlockedScope{}, board.Blocks[id]...)
			row.Placements = make([]httptransport.BoardSlot, 0, len(placements))
			for _, placement := range placements {
				slot := httptransport.BoardSlot{Placement: placement}
				release, found := releases[placement.ActiveReleaseID]
				if found && release.AssetID == id {
					if !revisions {
						release.RevisionSequence = 0
					}
					slot.Release = &release
				}
				row.Placements = append(row.Placements, slot)
			}
		}
		page.Items = append(page.Items, row)
	}
	return page, nil
}

// disabled are the portal targets whose audience configuration is not in
// force any more, compared as the admission compares them (servingTarget).
// Whether the partner portal of a partner or public target is configured is
// not said.
func (w workbench) disabled(ctx context.Context, product string, targets []publicationdomain.Target) (map[string]bool, error) {
	if len(targets) == 0 {
		return nil, nil
	}
	configs, err := w.governance.ConfigsInForce(ctx, governancedomain.ProductID(product))
	if err != nil {
		return nil, err
	}
	type pair struct{ audience, environment string }
	inForce := make(map[string]pair, len(configs))
	for _, config := range configs {
		inForce[string(config.ID)] = pair{string(config.Audience), string(config.Environment)}
	}
	disabled := map[string]bool{}
	for _, target := range targets {
		if inForce[target.AudienceConfigID] != (pair{target.Audience, target.Environment}) {
			disabled[target.ID] = true
		}
	}
	return disabled, nil
}

// stored is an end of a range of time cut to the microsecond the store keeps.
func stored(instant *time.Time) *time.Time {
	if instant == nil {
		return nil
	}
	at := instant.UTC().Truncate(time.Microsecond)
	return &at
}

// gathered are facts of one page as their contexts gave them, with the
// releases and revisions they name and do not describe yet.
type gathered struct {
	facts []httptransport.Activity
	// previous is the release before the one of the fact, by the fact.
	previous map[string]string
}

// Activity says who did a thing only where a read of the thing says it.
//
// The newest facts of each context are merged. Every context is asked
// for one more than a page holds behind the same position, in the same order,
// by instant and then identifier, both descending; so the first of them all
// are the page, and what is behind its last fact is the next.
func (w workbench) Activity(ctx context.Context, query httptransport.ActivityQuery) (httptransport.ActivityPage, error) {
	var none httptransport.ActivityPage
	size := query.PageSize
	if size == 0 {
		size = 50
	}
	list := w.catalog.Visible
	if query.IncludeRetired {
		list = w.catalog.VisibleWithRetired
	}
	visible, err := list(ctx, query.Request, query.WorkspaceID, query.AssetID)
	if err != nil {
		return none, err
	}
	since, until := stored(query.OccurredSince), stored(query.OccurredBefore)
	if since != nil && until != nil && !since.Before(*until) {
		return none, publicationdomain.ErrInvalid
	}
	readsReleases, err := w.releaseReaders(ctx, query.Request)
	if err != nil {
		return none, err
	}
	product := string(query.ProductID)
	assets := make(map[string]catalog.VisibleAsset, len(visible))
	var ids []string
	var revisioned, released []registrydomain.AssetRef
	var checked []checkdomain.RevisionRef
	for _, each := range visible {
		id, workspace := string(each.Asset.ID), string(each.Asset.WorkspaceID)
		assets[id], ids = each, append(ids, id)
		ref := registrydomain.AssetRef{ProductID: product, WorkspaceID: workspace, AssetID: id}
		if each.ReadsOverview {
			revisioned = append(revisioned, ref)
			checked = append(checked, checkdomain.RevisionRef{ProductID: product, WorkspaceID: workspace, AssetID: id})
		}
		if readsReleases(workspace) {
			released = append(released, ref)
		}
	}
	wanted := func(kind httptransport.ProductActivityKind) bool { return query.Kind == "" || query.Kind == kind }
	// Nobody is said to have performed a failed route, so none is anybody's.
	byAnyone := query.PerformedBy == httptransport.Principal{}
	got := gathered{previous: map[string]string{}}
	var before *registryports.Position
	var checkedBefore *checkports.Position
	var changedBefore *publicationports.FactPosition
	if at := query.Before; at != nil {
		before = &registryports.Position{At: at.At, ID: at.ID}
		checkedBefore = &checkports.Position{At: at.At, ID: at.ID}
		changedBefore = &publicationports.FactPosition{At: at.At, ID: at.ID}
	}
	limit := size + 1

	if wanted(httptransport.ProductActivityKindREVISIONIMPORTED) {
		revisions, err := w.registry.Imported(ctx, product, revisioned, since, until,
			registrydomain.Principal(query.PerformedBy), before, limit)
		if err != nil {
			return none, err
		}
		for _, r := range revisions {
			got.facts = append(got.facts, httptransport.Activity{
				ID: r.ID, Kind: httptransport.ProductActivityKindREVISIONIMPORTED, At: r.CreatedAt,
				By: httptransport.Principal(r.CreatedBy), AssetID: r.AssetID, RevisionID: r.ID, RevisionSequence: r.Sequence,
			})
		}
	}
	if wanted(httptransport.ProductActivityKindCHECKCOMPLETED) {
		checks, err := w.checks.Completed(ctx, product, checked, since, until,
			checkdomain.Principal(query.PerformedBy), checkedBefore, limit)
		if err != nil {
			return none, err
		}
		for _, c := range checks {
			got.facts = append(got.facts, httptransport.Activity{
				ID: c.ID, Kind: httptransport.ProductActivityKindCHECKCOMPLETED, At: c.CompletedAt,
				By: httptransport.Principal(c.RequestedBy), AssetID: c.AssetID, RevisionID: c.RevisionID,
				CheckRunID: c.ID, CheckStatus: string(c.Status),
			})
		}
	}
	if wanted(httptransport.ProductActivityKindRELEASEPREPARED) {
		releases, err := w.registry.Prepared(ctx, product, released, since, until,
			registrydomain.Principal(query.PerformedBy), before, limit)
		if err != nil {
			return none, err
		}
		for _, r := range releases {
			got.facts = append(got.facts, httptransport.Activity{
				ID: r.ID, Kind: httptransport.ProductActivityKindRELEASEPREPARED, At: r.PreparedAt,
				By: httptransport.Principal(r.PreparedBy), AssetID: r.AssetID, ReleaseID: r.ID,
			})
		}
	}
	operations := wanted(httptransport.ProductActivityKindPUBLICATIONCHANGED)
	failures := byAnyone && wanted(httptransport.ProductActivityKindROUTEFAILED)
	if operations || failures {
		changed, failed, err := w.publications.Facts(ctx, publicationRequestIn(query.Request), ids, operations, failures,
			publicationports.FactFilter{Since: since, Until: until, By: publicationdomain.Principal(query.PerformedBy)}, changedBefore, limit)
		if err != nil {
			return none, err
		}
		for _, f := range changed {
			op := f.Operation
			got.previous[op.ID] = op.PreviousReleaseID
			got.facts = append(got.facts, httptransport.Activity{
				ID: op.ID, Kind: httptransport.ProductActivityKindPUBLICATIONCHANGED, At: op.At,
				By: httptransport.Principal(op.By), AssetID: f.AssetID, ReleaseID: op.ReleaseID,
				TargetID: f.TargetID, TargetKind: f.Kind, Environment: f.Environment, Action: op.Action, Reason: op.Reason,
			})
		}
		for _, f := range failed {
			got.facts = append(got.facts, httptransport.Activity{
				ID: f.SubmissionID, Kind: httptransport.ProductActivityKindROUTEFAILED, At: f.At, AssetID: f.AssetID,
				ReleaseID: f.ReleaseID, TargetID: f.TargetID, TargetKind: f.Kind,
				Environment: f.Environment, Reason: f.Reason, RouteOperationID: f.RouteOperationID,
			})
		}
	}

	slices.SortFunc(got.facts, func(a, b httptransport.Activity) int {
		return cmp.Or(b.At.Compare(a.At), strings.Compare(b.ID, a.ID))
	})
	var page httptransport.ActivityPage
	if len(got.facts) > size {
		got.facts = got.facts[:size]
		last := got.facts[size-1]
		page.Next = &governanceports.Position{At: last.At, ID: last.ID}
	}
	if err := w.describe(ctx, product, assets, released, revisioned, got); err != nil {
		return none, err
	}
	page.Items = got.facts
	return page, nil
}

// describe names the assets of the facts, and adds the versions of the
// releases and the sequences of the revisions they name, as far as the caller
// reads those.
func (w workbench) describe(ctx context.Context, product string, assets map[string]catalog.VisibleAsset,
	released, revisioned []registrydomain.AssetRef, got gathered) error {
	var releaseIDs, revisionIDs []string
	for _, fact := range got.facts {
		for _, id := range []string{fact.ReleaseID, got.previous[fact.ID]} {
			if id != "" {
				releaseIDs = append(releaseIDs, id)
			}
		}
	}
	named, err := w.registry.Releases(ctx, product, released, releaseIDs)
	if err != nil {
		return err
	}
	releases := make(map[string]registryports.ReleaseSummary, len(named))
	for _, release := range named {
		releases[release.ID] = release
	}
	for _, fact := range got.facts {
		revision := cmp.Or(fact.RevisionID, releases[fact.ReleaseID].RevisionID)
		if revision != "" && fact.RevisionSequence == 0 {
			revisionIDs = append(revisionIDs, revision)
		}
	}
	read, err := w.registry.Revisions(ctx, product, revisioned, revisionIDs)
	if err != nil {
		return err
	}
	sequences := make(map[string]int64, len(read))
	for _, revision := range read {
		sequences[revision.ID] = revision.Sequence
	}
	for i := range got.facts {
		fact := &got.facts[i]
		asset := assets[fact.AssetID].Asset
		fact.AssetName, fact.WorkspaceID = asset.DisplayName, string(asset.WorkspaceID)
		release := releases[fact.ReleaseID]
		fact.Version, fact.PreviousVersion = release.Version, releases[got.previous[fact.ID]].Version
		fact.RevisionID = cmp.Or(fact.RevisionID, release.RevisionID)
		if fact.RevisionSequence == 0 {
			fact.RevisionSequence = sequences[fact.RevisionID]
		}
	}
	return nil
}
