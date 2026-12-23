package http

import (
	"context"
	"errors"

	registrydomain "go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
	registryports "go.idp.xyz/idp-api-fabric/internal/contractregistry/ports"
	checkdomain "go.idp.xyz/idp-api-fabric/internal/policyreview/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
)

// ContractPublishing checks a revision, prepares its release and puts it on
// its destinations in one request (ADR-0011). It crosses contexts, so it is
// composed outside them, and the transport declares what it needs of it.
type ContractPublishing interface {
	Publish(context.Context, PublishContract) (PublishedContract, error)
	// PublishRelease puts a release that is prepared on its destinations
	// (ADR-0012).
	PublishRelease(context.Context, PublishRelease) (PublishedRelease, error)
}

type PublishRelease struct {
	registryports.ScopeQuery
	ReleaseID      string
	Reason         string
	IdempotencyKey string
	Destinations   []ContractDestination
}

type PublishedRelease struct {
	Release registrydomain.Release
	// Destinations are in the order the request names them.
	Destinations []PublishedDestination
}

// ErrRollbackReason says a publish returns a destination to an earlier
// release and gives no reason.
var ErrRollbackReason = errors.New("returning a destination to an earlier release requires a reason")

type PublishContract struct {
	registryports.ScopeQuery
	RevisionID     string
	Version        string
	Reason         string
	IdempotencyKey string
	Waivers        []registrydomain.Waiver
	Destinations   []ContractDestination
}

type ContractDestination struct {
	Kind               domain.TargetKind
	TargetID           string
	ExpectedGeneration int64
	// AcknowledgedClosures are of an ingress destination only.
	AcknowledgedClosures []string
}

type PublishedContract struct {
	Check   checkdomain.CheckRun
	Release registrydomain.Release
	// Destinations are in the order the request names them.
	Destinations []PublishedDestination
}

type PublishedDestination struct {
	Kind      domain.TargetKind
	TargetID  string
	Operation domain.Operation
}

// ErrBaselineAmbiguous says the destinations of a publish served last
// releases of different revisions, and one check compares with one revision.
var ErrBaselineAmbiguous = errors.New("the destinations of the publish need different compatibility baselines")

// CheckStopped is a refusal of a publish because of what its check found. It
// names the check, for the caller to read what failed.
type CheckStopped struct {
	CheckRunID string
	Err        error
}

func (e *CheckStopped) Error() string { return e.Err.Error() }
func (e *CheckStopped) Unwrap() error { return e.Err }

func (o operations) PublishContract(ctx context.Context, request PublishContractRequestObject) (PublishContractResponseObject, error) {
	scope, err := revisionScope(ctx, request.ProductID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	command := PublishContract{
		ScopeQuery: scope, RevisionID: request.Body.RevisionID, Version: request.Body.Version,
		Reason: valueOf(request.Body.Reason), IdempotencyKey: request.Params.IdempotencyKey,
	}
	if request.Body.Waivers != nil {
		for _, waiver := range *request.Body.Waivers {
			command.Waivers = append(command.Waivers, registrydomain.Waiver{RuleID: waiver.RuleID, Reason: waiver.Reason})
		}
	}
	command.Destinations = destinationsOf(request.Body.Destinations)
	result, err := o.publishing.Publish(ctx, command)
	if err != nil {
		return nil, err
	}
	body := ContractPublicationResult{
		CheckRun: showCheckOverview(result.Check.Overview()), Release: showRelease(result.Release),
		Destinations: showPublished(result.Destinations),
	}
	return PublishContract200JSONResponse{Body: body, Headers: PublishContract200ResponseHeaders{CacheControl: noStore}}, nil
}

func (o operations) PublishRelease(ctx context.Context, request PublishReleaseRequestObject) (PublishReleaseResponseObject, error) {
	scope, err := revisionScope(ctx, request.ProductID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	result, err := o.publishing.PublishRelease(ctx, PublishRelease{
		ScopeQuery: scope, ReleaseID: request.ReleaseID, Reason: valueOf(request.Body.Reason),
		IdempotencyKey: request.Params.IdempotencyKey, Destinations: destinationsOf(request.Body.Destinations),
	})
	if err != nil {
		return nil, err
	}
	return PublishRelease200JSONResponse{
		Body:    ReleasePublicationResult{Release: showRelease(result.Release), Destinations: showPublished(result.Destinations)},
		Headers: PublishRelease200ResponseHeaders{CacheControl: noStore},
	}, nil
}

func destinationsOf(listed []PublishDestination) []ContractDestination {
	destinations := make([]ContractDestination, 0, len(listed))
	for _, destination := range listed {
		listedAs := ContractDestination{
			Kind: domain.TargetKind(destination.Kind), TargetID: destination.TargetID,
			ExpectedGeneration: destination.ExpectedGeneration,
		}
		if destination.AcknowledgedClosures != nil {
			// Given at all is what a destination of another kind refuses.
			listedAs.AcknowledgedClosures = append([]string{}, *destination.AcknowledgedClosures...)
		}
		destinations = append(destinations, listedAs)
	}
	return destinations
}

func showPublished(destinations []PublishedDestination) []PublishedDestinationResult {
	shown := make([]PublishedDestinationResult, 0, len(destinations))
	for _, destination := range destinations {
		shown = append(shown, PublishedDestinationResult{
			Kind: PublicationTargetKind(destination.Kind), TargetID: destination.TargetID,
			Operation: showOperation(destination.Operation),
		})
	}
	return shown
}
