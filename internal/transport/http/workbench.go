package http

import (
	"context"
	"time"

	catalog "go.idp.xyz/idp-api-fabric/internal/apicatalog/application"
	"go.idp.xyz/idp-api-fabric/internal/apicatalog/domain"
	"go.idp.xyz/idp-api-fabric/internal/apicatalog/ports"
	registryports "go.idp.xyz/idp-api-fabric/internal/contractregistry/ports"
	governanceports "go.idp.xyz/idp-api-fabric/internal/productgovernance/ports"
	publication "go.idp.xyz/idp-api-fabric/internal/publication/application"
	publicationdomain "go.idp.xyz/idp-api-fabric/internal/publication/domain"
	publicationports "go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

// Workbench reads what a workbench shows of a product: which release of each
// asset is on which destination, and what happened lately (ADR-0012). Both
// cross contexts, so they are composed outside them.
type Workbench interface {
	Board(context.Context, BoardQuery) (ReleaseBoardPage, error)
	Activity(context.Context, ActivityQuery) (ActivityPage, error)
	// Search finds operations in the contracts the caller reads (search.go).
	Search(context.Context, SearchQuery) (SearchPage, error)
}

type BoardQuery struct {
	catalog.Request
	WorkspaceID domain.WorkspaceID
	PageSize    int
	After       *ports.Position
	// IncludeRetired lists retired assets too.
	IncludeRetired bool
}

type ReleaseBoardPage struct {
	Targets   []publicationdomain.Target
	Gateways  []publicationdomain.GatewayTarget
	Ingresses []publicationdomain.IngressTarget
	Items     []BoardRow
	Next      *ports.Position
	// Disabled are the portal targets whose audience configuration is
	// removed.
	Disabled map[string]bool
}

// BoardRow is an asset of the board. Releases and Placements are nil for a
// caller that does not read them.
type BoardRow struct {
	// Blocks are what access blocks stop of the asset; nil for a caller who
	// reads no placement of it.
	Blocks []publicationports.BlockedScope
	View   catalog.AssetView
	// WorkspaceName is the display name of the workspace of the asset.
	WorkspaceName string
	Releases      []registryports.ReleaseSummary
	ReleaseCount  int
	Placements    []BoardSlot
}

// BoardSlot is a placement with the release it points at, nil where there is
// none or the caller does not read releases.
type BoardSlot struct {
	publication.Placement
	Release *registryports.ReleaseSummary
}

type ActivityQuery struct {
	catalog.Request
	WorkspaceID domain.WorkspaceID
	AssetID     domain.AssetID
	// Kind keeps the facts of one kind, all of them where it is empty.
	Kind ProductActivityKind
	// OccurredSince and OccurredBefore keep the facts of that instant or
	// after it and earlier than it, either of them nil for no bound.
	OccurredSince  *time.Time
	OccurredBefore *time.Time
	// PerformedBy keeps the facts somebody performed who matches it; an empty
	// member matches anyone.
	PerformedBy Principal
	PageSize    int
	Before      *governanceports.Position
	// IncludeRetired lists the facts of retired assets too.
	IncludeRetired bool
}

type ActivityPage struct {
	Items []Activity
	Next  *governanceports.Position
}

// Activity is one thing that happened to an asset. A member that is empty is
// absent.
type Activity struct {
	ID               string
	Kind             ProductActivityKind
	At               time.Time
	By               Principal
	AssetID          string
	AssetName        string
	WorkspaceID      string
	RevisionID       string
	RevisionSequence int64
	CheckRunID       string
	CheckStatus      string
	ReleaseID        string
	Version          string
	TargetID         string
	TargetKind       publicationdomain.TargetKind
	Environment      string
	Action           publicationdomain.Action
	PreviousVersion  string
	Reason           string
	RouteOperationID string
}

func (o operations) GetReleaseBoard(ctx context.Context, request GetReleaseBoardRequestObject) (GetReleaseBoardResponseObject, error) {
	base, err := catalogRequest(ctx, request.ProductID)
	if err != nil {
		return nil, err
	}
	list := "release-board/" + request.ProductID
	size, position, err := paging(list, request.Params.PageSize, request.Params.PageToken)
	if err != nil {
		return nil, err
	}
	query := BoardQuery{Request: base, WorkspaceID: domain.WorkspaceID(valueOf(request.Params.WorkspaceID)), PageSize: size,
		IncludeRetired: request.Params.IncludeRetired != nil && *request.Params.IncludeRetired}
	if position != nil {
		query.After = &ports.Position{At: position.At, ID: domain.AssetID(position.ID)}
	}
	page, err := o.workbench.Board(ctx, query)
	if err != nil {
		return nil, err
	}
	body, err := showBoard(page)
	if err != nil {
		return nil, err
	}
	if page.Next != nil {
		body.NextPageToken = nextPageToken(list, &governanceports.Position{At: page.Next.At, ID: string(page.Next.ID)})
	}
	return GetReleaseBoard200JSONResponse{Body: body, Headers: GetReleaseBoard200ResponseHeaders{CacheControl: noStore}}, nil
}

func showBoard(page ReleaseBoardPage) (ReleaseBoard, error) {
	board := ReleaseBoard{
		Destinations: make([]BoardDestination, 0, len(page.Targets)+len(page.Gateways)+len(page.Ingresses)),
		Items:        make([]BoardAsset, 0, len(page.Items)),
	}
	for _, target := range page.Targets {
		audience := Audience(target.Audience)
		board.Destinations = append(board.Destinations, BoardDestination{
			Kind: PublicationTargetKind(publicationdomain.KindPortal), TargetID: target.ID, Environment: Environment(target.Environment),
			Audience: &audience, PortalKey: optionalString(target.PortalKey),
		})
		if page.Disabled[target.ID] {
			disabled := true
			board.Destinations[len(board.Destinations)-1].Disabled = &disabled
		}
	}
	for _, gateway := range page.Gateways {
		board.Destinations = append(board.Destinations, BoardDestination{
			Kind: PublicationTargetKind(publicationdomain.KindGatewayRoute), TargetID: gateway.ID, Environment: Environment(gateway.Environment),
			GatewayPool: optionalString(gateway.Pool), GatewayKey: optionalString(gateway.GatewayKey),
			APIAssetID: optionalString(gateway.AssetID), Paused: showPause(gateway.State.Pause),
		})
	}
	for _, ingress := range page.Ingresses {
		backends := make([]BoardBackend, 0, len(ingress.Backends))
		for _, b := range ingress.Backends {
			backends = append(backends, BoardBackend{
				BackendKey: b.Key, PublicHostname: b.PublicHostname, APIAssetID: optionalString(b.AssetID),
			})
		}
		board.Destinations = append(board.Destinations, BoardDestination{
			Kind: PublicationTargetKind(publicationdomain.KindGatewayIngress), TargetID: ingress.ID,
			Environment: Environment(ingress.Environment), GatewayPool: optionalString(ingress.Pool),
			GatewayKey: optionalString(ingress.GatewayKey), PublicBaseURL: optionalString(ingress.PublicBaseURL),
			Backends: &backends, Paused: showPause(ingress.State.Pause),
		})
	}
	for _, row := range page.Items {
		asset, err := assetViewOf(row.View)
		if err != nil {
			return ReleaseBoard{}, err
		}
		item := BoardAsset{Asset: asset}
		if row.Blocks != nil {
			blocks := make([]BoardBlock, len(row.Blocks))
			for i, block := range row.Blocks {
				blocks[i] = BoardBlock{TargetID: block.TargetID, ReleaseID: optionalString(block.ReleaseID)}
			}
			item.Blocks = &blocks
		}
		if row.WorkspaceName != "" {
			item.WorkspaceName = &row.WorkspaceName
		}
		if row.Releases != nil {
			releases := make([]BoardRelease, 0, len(row.Releases))
			for _, release := range row.Releases {
				releases = append(releases, BoardRelease{
					ReleaseID: release.ID, RevisionID: release.RevisionID, RevisionSequence: optionalSequence(release.RevisionSequence),
					Version: release.Version, PreparedAt: release.PreparedAt, PreparedBy: Principal(release.PreparedBy),
				})
			}
			item.Releases, item.ReleaseCount = &releases, &row.ReleaseCount
		}
		if row.Placements != nil {
			placements := make([]BoardPlacement, 0, len(row.Placements))
			for _, slot := range row.Placements {
				placements = append(placements, showPlacement(slot))
			}
			item.Placements = &placements
		}
		board.Items = append(board.Items, item)
	}
	return board, nil
}

// showPlacement shows a slot through the functions the single reads show it
// with, so that it reads the same on the board.
func showPlacement(slot BoardSlot) BoardPlacement {
	read := showSlot(slot.SlotView)
	placement := BoardPlacement{
		Kind: PublicationTargetKind(slot.Kind), TargetID: slot.TargetID, Generation: read.Generation,
		Visibility: BoardPlacementVisibility(read.Visibility), ActiveReleaseID: read.ActiveReleaseID, Blocked: read.Blocked,
	}
	if !slot.ChangedAt.IsZero() {
		by := Principal(slot.ChangedBy)
		placement.ChangedAt, placement.ChangedBy = &slot.ChangedAt, &by
	}
	if release := slot.Release; release != nil {
		placement.Version, placement.RevisionID = &release.Version, &release.RevisionID
		placement.RevisionSequence = optionalSequence(release.RevisionSequence)
	}
	if slot.Kind == publicationdomain.KindGatewayRoute {
		gateway := showGatewaySlot(publicationdomain.GatewaySlotView{
			SlotView: slot.SlotView, Paused: slot.Paused, Routes: slot.Routes, Summary: slot.Summary,
		})
		summary := BoardPlacementRouteSummary(gateway.RouteSummary)
		placement.RouteSummary, placement.Paused, placement.Routes = &summary, gateway.Paused, &gateway.Routes
	}
	if on := slot.Ingress; on != nil {
		summary := BoardPlacementRouteSummary(slot.Summary)
		placement.RouteSummary, placement.Paused = &summary, showPause(slot.Paused)
		shown := BoardIngress{
			BackendKey: on.BackendKey, LatestSubmission: showIngressSubmission(on.Latest, on.Action),
			InEffectReleaseID: optionalString(on.InEffectReleaseID), Serving: showServing(on.Serving),
			InEffectOperationCount: on.InEffectOperations,
		}
		if on.Latest != nil {
			count := len(on.Latest.Routes)
			shown.RouteCount = &count
		}
		placement.Ingress = &shown
	}
	return placement
}

func showPause(pause publicationdomain.PauseReason) *GatewayPause {
	if pause == "" {
		return nil
	}
	shown := GatewayPause(pause)
	return &shown
}

func optionalSequence(sequence int64) *int64 {
	if sequence == 0 {
		return nil
	}
	return &sequence
}

func (o operations) ListProductActivity(ctx context.Context, request ListProductActivityRequestObject) (ListProductActivityResponseObject, error) {
	base, err := catalogRequest(ctx, request.ProductID)
	if err != nil {
		return nil, err
	}
	list := "activity/" + request.ProductID
	size, position, err := paging(list, request.Params.PageSize, request.Params.PageToken)
	if err != nil {
		return nil, err
	}
	page, err := o.workbench.Activity(ctx, ActivityQuery{
		Request: base, WorkspaceID: domain.WorkspaceID(valueOf(request.Params.WorkspaceID)),
		AssetID: domain.AssetID(valueOf(request.Params.APIAssetID)), Kind: valueOf(request.Params.Kind),
		OccurredSince: request.Params.OccurredSince, OccurredBefore: request.Params.OccurredBefore,
		PerformedBy: Principal{Issuer: valueOf(request.Params.PerformedByIssuer), Subject: valueOf(request.Params.PerformedBySubject)},
		PageSize:    size, Before: position, IncludeRetired: request.Params.IncludeRetired != nil && *request.Params.IncludeRetired,
	})
	if err != nil {
		return nil, err
	}
	body := ProductActivityList{Items: make([]ProductActivity, 0, len(page.Items)), NextPageToken: nextPageToken(list, page.Next)}
	for _, fact := range page.Items {
		body.Items = append(body.Items, showActivity(fact))
	}
	return ListProductActivity200JSONResponse{Body: body, Headers: ListProductActivity200ResponseHeaders{CacheControl: noStore}}, nil
}

func showActivity(fact Activity) ProductActivity {
	shown := ProductActivity{
		ActivityID: fact.ID, Kind: fact.Kind, OccurredAt: fact.At, APIAssetID: fact.AssetID, AssetName: fact.AssetName,
		WorkspaceID: fact.WorkspaceID, RevisionID: optionalString(fact.RevisionID), RevisionSequence: optionalSequence(fact.RevisionSequence),
		CheckRunID: optionalString(fact.CheckRunID), ReleaseID: optionalString(fact.ReleaseID), Version: optionalString(fact.Version),
		PreviousVersion: optionalString(fact.PreviousVersion), Reason: optionalString(fact.Reason),
		RouteOperationID: optionalString(fact.RouteOperationID),
	}
	if fact.By != (Principal{}) {
		shown.PerformedBy = &fact.By
	}
	if fact.CheckStatus != "" {
		status := CheckRunStatus(fact.CheckStatus)
		shown.CheckStatus = &status
	}
	if fact.Action != "" {
		action := PublicationAction(fact.Action)
		shown.Action = &action
	}
	if fact.TargetID != "" {
		shown.Destination = &struct {
			Environment Environment           `json:"environment"`
			Kind        PublicationTargetKind `json:"kind"`
			TargetID    Identifier            `json:"target_id"`
		}{Environment(fact.Environment), PublicationTargetKind(fact.TargetKind), fact.TargetID}
	}
	return shown
}
