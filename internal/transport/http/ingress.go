package http

import (
	"context"

	governanceports "go.idp.xyz/idp-api-fabric/internal/productgovernance/ports"
	publication "go.idp.xyz/idp-api-fabric/internal/publication/application"
	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

// IngressPublications serves ingress targets (ADR-0010).
type IngressPublications interface {
	RegisterIngressTarget(context.Context, domain.Request, domain.IngressTarget) (publication.IngressRegistration, error)
	GetIngressTarget(context.Context, domain.Request) (domain.IngressTarget, error)
	ListIngressTargets(context.Context, domain.Request, *ports.TargetPosition, int) (publication.IngressTargetPage, error)
	ConfigureIngressTarget(context.Context, domain.Request, int64, domain.IngressTarget) (domain.IngressTarget, error)
	ResumeIngressTarget(context.Context, domain.Request, int64, string) (domain.IngressTarget, error)
	BindIngressBackend(context.Context, domain.Request, string, int64) (domain.IngressTarget, error)
	UnbindIngressBackend(context.Context, domain.Request, string, int64) (domain.IngressTarget, error)
	GetIngressSlot(context.Context, domain.Request) (domain.IngressSlotView, error)
	ChangeIngressSlot(context.Context, domain.Request, domain.Change) (domain.Operation, error)
	ListIngressOperations(context.Context, domain.Request, int64, int) (publication.OperationPage, error)
	PreviewIngressPublication(context.Context, domain.Request, string, string) (domain.IngressPreview, error)
}

func ingressTargetLocation(product, target string) string {
	return "/v1/products/" + product + "/ingress-targets/" + target
}

// describedTarget is a target as an excerpt of the gateway says it.
func describedTarget(given IngressDescription, publicBaseURL *PublicBaseURL) domain.IngressTarget {
	target := domain.IngressTarget{
		Pool: given.GatewayPool, GatewayEnvironment: string(given.GatewayEnvironment), PublicBaseURL: valueOf(publicBaseURL),
	}
	for _, b := range given.Backends {
		backend := domain.IngressBackend{
			Key: b.BackendKey, PublicHostname: b.PublicHostname, ServiceRef: b.BackendServiceRef, PathPrefixes: b.PathPrefixes,
		}
		for _, method := range b.Methods {
			backend.Methods = append(backend.Methods, string(method))
		}
		for _, route := range b.HandwrittenRoutes {
			written := domain.IngressRoute{Path: route.Path}
			for _, method := range route.Methods {
				written.Methods = append(written.Methods, string(method))
			}
			backend.Handwritten = append(backend.Handwritten, written)
		}
		target.Backends = append(target.Backends, backend)
	}
	return target
}

func (o operations) RegisterIngressTarget(ctx context.Context, request RegisterIngressTargetRequestObject) (RegisterIngressTargetResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, "", "")
	if err != nil {
		return nil, err
	}
	body := request.Body
	target := describedTarget(body.Description, body.PublicBaseURL)
	target.Environment, target.GatewayKey = string(body.Environment), body.GatewayKey
	target.State.KnownGeneration = body.KnownGeneration
	result, err := o.publication.RegisterIngressTarget(ctx, input, target)
	if err != nil {
		return nil, err
	}
	shown := showIngressTarget(result.Target)
	if result.Created {
		return RegisterIngressTarget201JSONResponse{Body: shown, Headers: RegisterIngressTarget201ResponseHeaders{
			CacheControl: noStore, Location: ingressTargetLocation(input.ProductID, result.Target.ID),
		}}, nil
	}
	return RegisterIngressTarget200JSONResponse{Body: shown, Headers: RegisterIngressTarget200ResponseHeaders{CacheControl: noStore}}, nil
}

func (o operations) GetIngressTarget(ctx context.Context, request GetIngressTargetRequestObject) (GetIngressTargetResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, request.IngressTargetID, "")
	if err != nil {
		return nil, err
	}
	target, err := o.publication.GetIngressTarget(ctx, input)
	if err != nil {
		return nil, err
	}
	return GetIngressTarget200JSONResponse{Body: showIngressTarget(target), Headers: GetIngressTarget200ResponseHeaders{CacheControl: noStore}}, nil
}

func (o operations) ListIngressTargets(ctx context.Context, request ListIngressTargetsRequestObject) (ListIngressTargetsResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, "", "")
	if err != nil {
		return nil, err
	}
	list := "ingress-targets/" + input.ProductID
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
	page, err := o.publication.ListIngressTargets(ctx, input, after, size)
	if err != nil {
		return nil, err
	}
	items := make([]IngressTarget, 0, len(page.Items))
	for _, target := range page.Items {
		items = append(items, showIngressTarget(target))
	}
	var next *NextPageToken
	if page.Next != nil {
		next = nextPageToken(list, &governanceports.Position{At: page.Next.At, ID: page.Next.ID})
	}
	return ListIngressTargets200JSONResponse{
		Body: IngressTargetList{Items: items, NextPageToken: next}, Headers: ListIngressTargets200ResponseHeaders{CacheControl: noStore},
	}, nil
}

func (o operations) ConfigureIngressTarget(ctx context.Context, request ConfigureIngressTargetRequestObject) (ConfigureIngressTargetResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, request.IngressTargetID, "")
	if err != nil {
		return nil, err
	}
	body := request.Body
	target, err := o.publication.ConfigureIngressTarget(ctx, input, body.ExpectedVersion, describedTarget(body.Description, body.PublicBaseURL))
	if err != nil {
		return nil, err
	}
	return ConfigureIngressTarget200JSONResponse{Body: showIngressTarget(target), Headers: ConfigureIngressTarget200ResponseHeaders{CacheControl: noStore}}, nil
}

func (o operations) ResumeIngressTarget(ctx context.Context, request ResumeIngressTargetRequestObject) (ResumeIngressTargetResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, request.IngressTargetID, "")
	if err != nil {
		return nil, err
	}
	target, err := o.publication.ResumeIngressTarget(ctx, input, request.Body.GatewayGeneration, request.Body.Reason)
	if err != nil {
		return nil, err
	}
	return ResumeIngressTarget200JSONResponse{Body: showIngressTarget(target), Headers: ResumeIngressTarget200ResponseHeaders{CacheControl: noStore}}, nil
}

func (o operations) BindIngressBackend(ctx context.Context, request BindIngressBackendRequestObject) (BindIngressBackendResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, request.IngressTargetID, request.Body.APIAssetID)
	if err != nil {
		return nil, err
	}
	target, err := o.publication.BindIngressBackend(ctx, input, request.BackendKey, request.Body.ExpectedVersion)
	if err != nil {
		return nil, err
	}
	return BindIngressBackend200JSONResponse{Body: showIngressTarget(target), Headers: BindIngressBackend200ResponseHeaders{CacheControl: noStore}}, nil
}

func (o operations) UnbindIngressBackend(ctx context.Context, request UnbindIngressBackendRequestObject) (UnbindIngressBackendResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, request.IngressTargetID, "")
	if err != nil {
		return nil, err
	}
	target, err := o.publication.UnbindIngressBackend(ctx, input, request.BackendKey, request.Params.ExpectedVersion)
	if err != nil {
		return nil, err
	}
	return UnbindIngressBackend200JSONResponse{Body: showIngressTarget(target), Headers: UnbindIngressBackend200ResponseHeaders{CacheControl: noStore}}, nil
}

func (o operations) GetIngressSlot(ctx context.Context, request GetIngressSlotRequestObject) (GetIngressSlotResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, request.IngressTargetID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	slot, err := o.publication.GetIngressSlot(ctx, input)
	if err != nil {
		return nil, err
	}
	return GetIngressSlot200JSONResponse{Body: showIngressSlot(slot), Headers: GetIngressSlot200ResponseHeaders{CacheControl: noStore}}, nil
}

func (o operations) ChangeIngressSlot(ctx context.Context, request ChangeIngressSlotRequestObject) (ChangeIngressSlotResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, request.IngressTargetID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	change := domain.Change{
		Action: domain.Action(request.Body.Action), ExpectedGeneration: request.Body.ExpectedGeneration,
		ReleaseID: valueOf(request.Body.ReleaseID), Reason: valueOf(request.Body.Reason), IdempotencyKey: request.Params.IdempotencyKey,
	}
	if request.Body.AcknowledgedClosures != nil {
		change.AcknowledgedClosures = *request.Body.AcknowledgedClosures
	}
	result, err := o.publication.ChangeIngressSlot(ctx, input, change)
	if err != nil {
		return nil, err
	}
	return ChangeIngressSlot200JSONResponse{Body: showOperation(result), Headers: ChangeIngressSlot200ResponseHeaders{CacheControl: noStore}}, nil
}

func (o operations) ListIngressOperations(ctx context.Context, request ListIngressOperationsRequestObject) (ListIngressOperationsResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, request.IngressTargetID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	after, size := publicationPage(request.Params.AfterGeneration, request.Params.PageSize)
	page, err := o.publication.ListIngressOperations(ctx, input, after, size)
	if err != nil {
		return nil, err
	}
	items := make([]PublicationOperation, 0, len(page.Items))
	for _, op := range page.Items {
		items = append(items, showOperation(op))
	}
	return ListIngressOperations200JSONResponse{
		Body: PublicationOperationList{Items: items, NextAfterGeneration: page.Next}, Headers: ListIngressOperations200ResponseHeaders{CacheControl: noStore},
	}, nil
}

func (o operations) PreviewIngressPublication(ctx context.Context, request PreviewIngressPublicationRequestObject) (PreviewIngressPublicationResponseObject, error) {
	input, err := publicationRequest(ctx, request.ProductID, request.IngressTargetID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	preview, err := o.publication.PreviewIngressPublication(ctx, input, valueOf(request.Body.ReleaseID), valueOf(request.Body.RevisionID))
	if err != nil {
		return nil, err
	}
	return PreviewIngressPublication200JSONResponse{Body: showPreview(preview), Headers: PreviewIngressPublication200ResponseHeaders{CacheControl: noStore}}, nil
}

func showMethods(methods []string) []IngressMethod {
	shown := make([]IngressMethod, 0, len(methods))
	for _, method := range methods {
		shown = append(shown, IngressMethod(method))
	}
	return shown
}

func showServing(serving *domain.IngressServing) *IngressServing {
	if serving == nil {
		return nil
	}
	return &IngressServing{
		Source: IngressServingSource(serving.Source), ReleaseID: optionalString(serving.ReleaseID),
		RouteCount: serving.RouteCount, ReadAt: optionalTime(serving.ReadAt),
	}
}

func showIngressTarget(target domain.IngressTarget) IngressTarget {
	shown := IngressTarget{
		IngressTargetID: target.ID, ProductID: target.ProductID, Environment: Environment(target.Environment),
		GatewayKey: target.GatewayKey, GatewayPool: target.Pool, GatewayEnvironment: GatewayEnvironment(target.GatewayEnvironment),
		PublicBaseURL: optionalString(target.PublicBaseURL), ConfigurationVersion: target.ConfigurationVersion,
		KnownGeneration: target.State.KnownGeneration, ReportedGeneration: target.State.ReportedGeneration,
		Paused: pauseOf(target.State.Pause), CreatedAt: target.CreatedAt, UpdatedAt: target.State.UpdatedAt,
		Backends: make([]IngressBackend, 0, len(target.Backends)),
	}
	for _, b := range target.Backends {
		backend := IngressBackend{
			BackendKey: b.Key, PublicHostname: b.PublicHostname, BackendServiceRef: b.ServiceRef,
			PathPrefixes: append([]string{}, b.PathPrefixes...), Methods: showMethods(b.Methods),
			HandwrittenRoutes: make([]IngressRoute, 0, len(b.Handwritten)),
			APIAssetID:        optionalString(b.AssetID), Serving: showServing(b.Served()),
		}
		for _, route := range b.Handwritten {
			backend.HandwrittenRoutes = append(backend.HandwrittenRoutes, IngressRoute{Path: route.Path, Methods: showMethods(route.Methods)})
		}
		shown.Backends = append(shown.Backends, backend)
	}
	shown.GatewayReading = showGatewayReading(target)
	return shown
}

func showGatewayReading(target domain.IngressTarget) *IngressGatewayReading {
	reading := target.Reading
	if reading == nil {
		return nil
	}
	shown := &IngressGatewayReading{ReadAt: optionalTime(reading.ReadAt)}
	if excerpt := reading.Excerpt; excerpt != nil {
		generation, differs := reading.Generation, target.Differs(*excerpt)
		shown.Generation, shown.Differs = &generation, &differs
		shown.Description = showExcerpt(*excerpt)
	}
	if reason := reading.Failing(); reason != "" {
		shown.Failure = &IngressReadingFailure{Reason: IngressReadingFailureReason(reason), FailedAt: reading.FailedAt}
	}
	return shown
}

func showExcerpt(excerpt domain.IngressExcerpt) *IngressDescription {
	shown := &IngressDescription{
		Format: IngressDescriptionFormat(domain.IngressExcerptFormat), GatewayPool: excerpt.Pool,
		GatewayEnvironment: GatewayEnvironment(excerpt.GatewayEnvironment),
		Backends:           make([]IngressBackendDescription, 0, len(excerpt.Backends)),
	}
	for _, b := range excerpt.Backends {
		backend := IngressBackendDescription{
			BackendKey: b.Key, PublicHostname: b.PublicHostname, BackendServiceRef: b.ServiceRef,
			PathPrefixes: append([]string{}, b.PathPrefixes...), Methods: showMethods(b.Methods),
			HandwrittenRoutes: make([]IngressRoute, 0, len(b.Handwritten)),
		}
		for _, route := range b.Handwritten {
			backend.HandwrittenRoutes = append(backend.HandwrittenRoutes, IngressRoute{Path: route.Path, Methods: showMethods(route.Methods)})
		}
		shown.Backends = append(shown.Backends, backend)
	}
	return shown
}

func showProblems(problems []domain.RouteProblem) []IngressProblem {
	shown := make([]IngressProblem, 0, len(problems))
	for _, problem := range problems {
		shown = append(shown, IngressProblem{Reason: problem.Reason, Path: problem.Path, Method: problem.Method})
	}
	return shown
}

func showIngressSubmission(latest *domain.Submission, action domain.Action) *IngressSubmission {
	if latest == nil {
		return nil
	}
	shown := &IngressSubmission{
		SubmissionID: latest.ID, OperationID: latest.OperationID, Action: PublicationAction(action), ReleaseID: latest.ReleaseID,
		IdempotencyKey: latest.IdempotencyKey, Status: IngressSubmissionStatus(latest.Status), Attempts: latest.Attempts,
		RouteCount: len(latest.Routes), OperationCount: domain.OperationCount(latest.Routes), LastError: optionalString(latest.LastError), Problems: showProblems(latest.Problems),
		ProblemCount: latest.ProblemCount, DesiredDigest: optionalString(latest.DesiredDigest),
		ObservedDigest: optionalString(latest.ObservedDigest), QueuedAt: latest.QueuedAt,
		ReadAt: optionalTime(latest.ReadAt), ConcludedAt: optionalTime(latest.ConcludedAt),
	}
	if latest.GatewayState != "" {
		word := GatewayReleaseState(latest.GatewayState)
		shown.GatewayState = &word
	}
	return shown
}

func showIngressSlot(slot domain.IngressSlotView) IngressSlot {
	return IngressSlot{
		SlotID: optionalString(slot.ID), IngressTargetID: slot.TargetID, APIAssetID: slot.AssetID, BackendKey: slot.BackendKey,
		Generation: slot.Generation, Visibility: IngressSlotVisibility(slot.Visibility()),
		ActiveReleaseID: optionalString(slot.ActiveReleaseID), Blocked: slot.Blocked, Paused: pauseOf(slot.Paused),
		RouteSummary: IngressSlotRouteSummary(slot.Summary), LatestSubmission: showIngressSubmission(slot.Latest, slot.Action),
		InEffectReleaseID: optionalString(slot.InEffectReleaseID), Serving: showServing(slot.Serving),
		InEffectOperationCount: slot.InEffectOperations,
	}
}

func showPreview(preview domain.IngressPreview) IngressPreview {
	routes := func(listed []domain.PreviewRoute) []IngressPreviewRoute {
		shown := make([]IngressPreviewRoute, 0, len(listed))
		for _, route := range listed {
			shown = append(shown, IngressPreviewRoute{
				Method: IngressMethod(route.Method), Path: route.Path,
				OperationID: optionalString(route.OperationID), Summary: optionalString(route.Summary),
			})
		}
		return shown
	}
	shown := IngressPreview{
		BackendKey: preview.BackendKey, PublicHostname: preview.PublicHostname, FirstPublication: preview.FirstPublication,
		RouteCount: preview.RouteCount, OperationCount: preview.OperationCount, KeptCount: preview.KeptCount,
		Opened: routes(preview.Opened), Closed: routes(preview.Closed),
		HandwrittenClosures: append([]string{}, preview.HandwrittenClosures...),
		Problems:            showProblems(preview.Problems), ProblemCount: preview.ProblemCount,
	}
	shown.Serving.Source = IngressServingSource(preview.ServingSource)
	shown.Serving.ReleaseID = optionalString(preview.ServingReleaseID)
	shown.Serving.Version = optionalString(preview.ServingVersion)
	return shown
}
