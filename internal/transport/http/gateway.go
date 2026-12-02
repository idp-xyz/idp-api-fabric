package http

import (
	"context"
	"time"

	governanceports "go.idp.xyz/idp-api-fabric/internal/productgovernance/ports"
	publication "go.idp.xyz/idp-api-fabric/internal/publication/application"
	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

// GatewayPublications serves gateway route targets (ADR-0009).
type GatewayPublications interface {
	RegisterGatewayTarget(context.Context, domain.Request, domain.GatewayTarget) (publication.GatewayRegistration, error)
	GetGatewayTarget(context.Context, domain.Request) (domain.GatewayTarget, error)
	ListGatewayTargets(context.Context, domain.Request, *ports.TargetPosition, int) (publication.GatewayTargetPage, error)
	ReconfigureGatewayTarget(context.Context, domain.Request, int64, domain.GatewayConfiguration) (domain.GatewayTarget, error)
	ResumeGatewayTarget(context.Context, domain.Request, int64, string) (domain.GatewayTarget, error)
	GetGatewaySlot(context.Context, domain.Request) (domain.GatewaySlotView, error)
	ChangeGatewaySlot(context.Context, domain.Request, domain.Change) (domain.Operation, error)
	ListGatewayOperations(context.Context, domain.Request, int64, int) (publication.OperationPage, error)
}

func gatewayTargetLocation(product, target string) string {
	return "/v1/products/" + product + "/gateway-route-targets/" + target
}

func configurationOf(given GatewayRouteConfiguration) domain.GatewayConfiguration {
	routes := make([]domain.GatewayRoute, 0, len(given.Routes))
	for _, route := range given.Routes {
		routes = append(routes, domain.GatewayRoute{
			OperationID: route.OperationID, Method: string(route.Method), IntentID: route.IntentID,
			LogicalPath: route.LogicalPath, AuthzProfile: route.AuthzProfile, PolicyBundleRef: route.PolicyBundleRef,
		})
	}
	return domain.GatewayConfiguration{
		CredentialBindingRef: given.CredentialBindingRef, UpstreamHostname: given.UpstreamHostname,
		UpstreamPort: given.UpstreamPort, UpstreamTLS: string(given.UpstreamTLS), Routes: routes,
	}
}

func (o operations) RegisterGatewayRouteTarget(ctx context.Context, request RegisterGatewayRouteTargetRequestObject) (RegisterGatewayRouteTargetResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, "", "")
	if err != nil {
		return nil, err
	}
	body := request.Body
	result, err := o.publication.RegisterGatewayTarget(ctx, input, domain.GatewayTarget{
		Target:     domain.Target{Environment: string(body.Environment)},
		GatewayKey: body.GatewayKey, Pool: body.GatewayPool, GatewayEnvironment: string(body.GatewayEnvironment),
		ProviderID: body.ProviderID, AssetID: body.APIAssetID, Configuration: configurationOf(body.Configuration),
		State: domain.GatewayState{KnownGeneration: body.GatewayGeneration},
	})
	if err != nil {
		return nil, err
	}
	shown := showGatewayTarget(result.Target)
	if result.Created {
		return RegisterGatewayRouteTarget201JSONResponse{Body: shown, Headers: RegisterGatewayRouteTarget201ResponseHeaders{
			CacheControl: noStore, Location: gatewayTargetLocation(input.ProductID, result.Target.ID),
		}}, nil
	}
	return RegisterGatewayRouteTarget200JSONResponse{Body: shown, Headers: RegisterGatewayRouteTarget200ResponseHeaders{CacheControl: noStore}}, nil
}

func (o operations) GetGatewayRouteTarget(ctx context.Context, request GetGatewayRouteTargetRequestObject) (GetGatewayRouteTargetResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, request.GatewayRouteTargetID, "")
	if err != nil {
		return nil, err
	}
	target, err := o.publication.GetGatewayTarget(ctx, input)
	if err != nil {
		return nil, err
	}
	return GetGatewayRouteTarget200JSONResponse{Body: showGatewayTarget(target), Headers: GetGatewayRouteTarget200ResponseHeaders{CacheControl: noStore}}, nil
}

func (o operations) ListGatewayRouteTargets(ctx context.Context, request ListGatewayRouteTargetsRequestObject) (ListGatewayRouteTargetsResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, "", "")
	if err != nil {
		return nil, err
	}
	list := "gateway-route-targets/" + input.ProductID
	size, position, err := paging(list, request.Params.PageSize, request.Params.PageToken)
	if err != nil {
		return nil, err
	}
	if size == 0 {
		size = 50
	}
	var after *ports.TargetPosition
	if position != nil {
		after = &ports.TargetPosition{At: position.At, ID: position.ID}
	}
	page, err := o.publication.ListGatewayTargets(ctx, input, after, size)
	if err != nil {
		return nil, err
	}
	items := make([]GatewayRouteTarget, 0, len(page.Items))
	for _, target := range page.Items {
		items = append(items, showGatewayTarget(target))
	}
	var next *NextPageToken
	if page.Next != nil {
		next = nextPageToken(list, &governanceports.Position{At: page.Next.At, ID: page.Next.ID})
	}
	return ListGatewayRouteTargets200JSONResponse{
		Body: GatewayRouteTargetList{Items: items, NextPageToken: next}, Headers: ListGatewayRouteTargets200ResponseHeaders{CacheControl: noStore},
	}, nil
}

func (o operations) ConfigureGatewayRouteTarget(ctx context.Context, request ConfigureGatewayRouteTargetRequestObject) (ConfigureGatewayRouteTargetResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, request.GatewayRouteTargetID, "")
	if err != nil {
		return nil, err
	}
	target, err := o.publication.ReconfigureGatewayTarget(ctx, input, request.Body.ExpectedConfigurationVersion, configurationOf(request.Body.Configuration))
	if err != nil {
		return nil, err
	}
	return ConfigureGatewayRouteTarget200JSONResponse{Body: showGatewayTarget(target), Headers: ConfigureGatewayRouteTarget200ResponseHeaders{CacheControl: noStore}}, nil
}

func (o operations) ResumeGatewayRouteTarget(ctx context.Context, request ResumeGatewayRouteTargetRequestObject) (ResumeGatewayRouteTargetResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, request.GatewayRouteTargetID, "")
	if err != nil {
		return nil, err
	}
	target, err := o.publication.ResumeGatewayTarget(ctx, input, request.Body.GatewayGeneration, request.Body.Reason)
	if err != nil {
		return nil, err
	}
	return ResumeGatewayRouteTarget200JSONResponse{Body: showGatewayTarget(target), Headers: ResumeGatewayRouteTarget200ResponseHeaders{CacheControl: noStore}}, nil
}

func (o operations) GetGatewayRouteSlot(ctx context.Context, request GetGatewayRouteSlotRequestObject) (GetGatewayRouteSlotResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, request.GatewayRouteTargetID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	slot, err := o.publication.GetGatewaySlot(ctx, input)
	if err != nil {
		return nil, err
	}
	return GetGatewayRouteSlot200JSONResponse{Body: showGatewaySlot(slot), Headers: GetGatewayRouteSlot200ResponseHeaders{CacheControl: noStore}}, nil
}

func (o operations) ChangeGatewayRouteSlot(ctx context.Context, request ChangeGatewayRouteSlotRequestObject) (ChangeGatewayRouteSlotResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, request.GatewayRouteTargetID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	result, err := o.publication.ChangeGatewaySlot(ctx, input, domain.Change{
		Action: domain.Action(request.Body.Action), ExpectedGeneration: request.Body.ExpectedGeneration,
		ReleaseID: valueOf(request.Body.ReleaseID), Reason: valueOf(request.Body.Reason), IdempotencyKey: request.Params.IdempotencyKey,
	})
	if err != nil {
		return nil, err
	}
	return ChangeGatewayRouteSlot200JSONResponse{Body: showOperation(result), Headers: ChangeGatewayRouteSlot200ResponseHeaders{CacheControl: noStore}}, nil
}

func (o operations) ListGatewayRouteOperations(ctx context.Context, request ListGatewayRouteOperationsRequestObject) (ListGatewayRouteOperationsResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, request.GatewayRouteTargetID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	after, size := publicationPage(request.Params.AfterGeneration, request.Params.PageSize)
	page, err := o.publication.ListGatewayOperations(ctx, input, after, size)
	if err != nil {
		return nil, err
	}
	items := make([]PublicationOperation, 0, len(page.Items))
	for _, op := range page.Items {
		items = append(items, showOperation(op))
	}
	return ListGatewayRouteOperations200JSONResponse{
		Body: PublicationOperationList{Items: items, NextAfterGeneration: page.Next}, Headers: ListGatewayRouteOperations200ResponseHeaders{CacheControl: noStore},
	}, nil
}

func showGatewayTarget(target domain.GatewayTarget) GatewayRouteTarget {
	shown := GatewayRouteTarget{
		GatewayRouteTargetID: target.ID, ProductID: target.ProductID, APIAssetID: target.AssetID,
		GatewayKey: target.GatewayKey, GatewayTargetRef: target.Ref(), GatewayPool: target.Pool,
		GatewayEnvironment: GatewayEnvironment(target.GatewayEnvironment), Environment: Environment(target.Environment),
		ProviderID: target.ProviderID, ConfigurationVersion: target.Configuration.Version,
		GatewayGeneration: target.State.KnownGeneration, Paused: pauseOf(target.State.Pause),
		BlockGeneration: target.BlockGeneration, CreatedAt: target.CreatedAt,
	}
	c := target.Configuration
	shown.Configuration.CredentialBindingRef, shown.Configuration.UpstreamHostname = c.CredentialBindingRef, c.UpstreamHostname
	shown.Configuration.UpstreamPort = c.UpstreamPort
	shown.Configuration.UpstreamTLS = GatewayRouteTargetConfigurationUpstreamTLS(c.UpstreamTLS)
	shown.Configuration.Routes = make([]GatewayRoute, 0, len(c.Routes))
	for _, route := range c.Routes {
		shown.Configuration.Routes = append(shown.Configuration.Routes, GatewayRoute{
			Line: route.Line, OperationID: route.OperationID, Method: GatewayRouteMethod(route.Method), IntentID: route.IntentID,
			LogicalPath: route.LogicalPath, AuthzProfile: route.AuthzProfile, PolicyBundleRef: route.PolicyBundleRef,
		})
	}
	return shown
}

func pauseOf(pause domain.PauseReason) *GatewayPause {
	if pause == "" {
		return nil
	}
	shown := GatewayPause(pause)
	return &shown
}

func showGatewaySlot(slot domain.GatewaySlotView) GatewayRouteSlot {
	shown := GatewayRouteSlot{
		SlotID: optionalString(slot.ID), GatewayRouteTargetID: slot.TargetID, APIAssetID: slot.AssetID,
		Generation: slot.Generation, Visibility: GatewayRouteSlotVisibility(slot.Visibility()),
		ActiveReleaseID: optionalString(slot.ActiveReleaseID), Blocked: slot.Blocked, Paused: pauseOf(slot.Paused),
		RouteSummary: GatewayRouteSlotRouteSummary(slot.Summary), Routes: make([]GatewayRouteState, 0, len(slot.Routes)),
	}
	for _, route := range slot.Routes {
		state := GatewayRouteState{
			Line: route.Route.Line, OperationID: route.Route.OperationID, Method: route.Route.Method,
			IntentID: route.Route.IntentID, InEffectReleaseID: optionalString(route.ActiveReleaseID),
		}
		if latest := route.Latest; latest != nil {
			submission := GatewaySubmission{
				SubmissionID: latest.ID, OperationID: latest.OperationID, ReleaseID: latest.ReleaseID,
				IdempotencyKey: latest.IdempotencyKey, Status: GatewaySubmissionStatus(latest.Status), Attempts: latest.Attempts,
				LastError: optionalString(latest.LastError), DesiredDigest: optionalString(latest.DesiredDigest),
				ObservedDigest: optionalString(latest.ObservedDigest), QueuedAt: latest.QueuedAt,
				ReadAt: optionalTime(latest.ReadAt), ConcludedAt: optionalTime(latest.ConcludedAt),
			}
			if latest.GatewayState != "" {
				word := GatewayReleaseState(latest.GatewayState)
				submission.GatewayState = &word
			}
			state.LatestSubmission = &submission
		}
		shown.Routes = append(shown.Routes, state)
	}
	return shown
}

func optionalTime(at time.Time) *time.Time {
	if at.IsZero() {
		return nil
	}
	return &at
}
