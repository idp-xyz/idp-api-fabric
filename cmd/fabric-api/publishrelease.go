package main

import (
	"context"

	publication "go.idp.xyz/idp-api-fabric/internal/publication/application"
	publicationdomain "go.idp.xyz/idp-api-fabric/internal/publication/domain"
	httptransport "go.idp.xyz/idp-api-fabric/internal/transport/http"
)

// PublishRelease puts a release that is prepared on its destinations, as
// Publish puts the one it prepares (ADR-0012). It is for a publisher of the
// asset; nothing is checked or prepared.
func (p contractPublisher) PublishRelease(ctx context.Context, command httptransport.PublishRelease) (httptransport.PublishedRelease, error) {
	return bounded(ctx, p.limit, func(ctx context.Context) (httptransport.PublishedRelease, error) {
		return p.publishRelease(ctx, command)
	})
}

func (p contractPublisher) publishRelease(ctx context.Context, command httptransport.PublishRelease) (httptransport.PublishedRelease, error) {
	var none httptransport.PublishedRelease
	if err := validateDestinations(command.Destinations, func(destination httptransport.ContractDestination) publicationdomain.Change {
		return releaseChange(command, destination, publicationdomain.Activate)
	}); err != nil {
		return none, err
	}
	requestOf := func(destination httptransport.ContractDestination) publicationdomain.Request {
		return publicationdomain.Request{
			Caller: publicationdomain.Principal(command.Caller), ProductID: command.ProductID, TargetID: destination.TargetID,
			AssetID: command.AssetID, CorrelationID: command.CorrelationID,
		}
	}
	// Reading the slots is what refuses a caller that is no publisher, and
	// looks for the retry, before anything else is said.
	read := func() ([]publication.SlotRecord, *httptransport.PublishedRelease, error) {
		return recordedOn(command.Destinations, func(destination httptransport.ContractDestination) (publication.SlotRecord, error) {
			return p.publications.SlotRecord(ctx, requestOf(destination), destination.Kind, command.IdempotencyKey, command.ReleaseID)
		}, func(records []publication.SlotRecord) (httptransport.PublishedRelease, error) {
			return p.replayRelease(ctx, command, records)
		})
	}
	records, recorded, err := read()
	if err != nil {
		return none, err
	}
	if recorded != nil {
		return *recorded, nil
	}
	release, err := p.releases.GetRelease(ctx, command.ScopeQuery, command.ReleaseID)
	if err != nil {
		return none, err
	}

	// A slot that served the release before is returned to it, unless the
	// release is the one it served last: then nothing is rolled back, and it
	// is activated, as is a release it never served. A release that is active
	// is left to the activation to refuse.
	actions := map[string]publicationdomain.Action{}
	for i, destination := range command.Destinations {
		actions[destination.TargetID] = publicationdomain.Activate
		record := records[i]
		if record.Served && record.LastRelease != release.ID && record.Active != release.ID {
			if command.Reason == "" {
				return none, httptransport.ErrRollbackReason
			}
			actions[destination.TargetID] = publicationdomain.Restore
		}
	}
	destinations, err := p.change(ctx, command.Destinations, nil,
		func(destination httptransport.ContractDestination) (publicationdomain.Request, publicationdomain.Change) {
			return requestOf(destination), releaseChange(command, destination, actions[destination.TargetID])
		})
	if err != nil {
		// The same request sent twice at once may have committed in between.
		if committedMeanwhile(err) {
			if _, recorded, again := read(); again == nil && recorded != nil {
				return *recorded, nil
			}
		}
		return none, err
	}
	return httptransport.PublishedRelease{Release: release, Destinations: destinations}, nil
}

func releaseChange(command httptransport.PublishRelease, destination httptransport.ContractDestination,
	action publicationdomain.Action) publicationdomain.Change {
	return publicationdomain.Change{
		Action: action, ExpectedGeneration: destination.ExpectedGeneration, ReleaseID: command.ReleaseID,
		Reason: command.Reason, IdempotencyKey: command.IdempotencyKey,
		AcknowledgedClosures: destination.AcknowledgedClosures,
		// The check of a release is fixed, and was made against what one
		// destination served. Elsewhere it is compared again (ADR-0012 §2).
		CompareAtAdmission: true,
	}
}

// replayRelease answers from what was recorded: an activation or a
// restoration of the release, as the request was made.
func (p contractPublisher) replayRelease(ctx context.Context, command httptransport.PublishRelease,
	records []publication.SlotRecord) (httptransport.PublishedRelease, error) {
	var none httptransport.PublishedRelease
	destinations, err := replayed(command.Destinations, records, publicationdomain.Principal(command.Caller),
		func(destination httptransport.ContractDestination, keyed publicationdomain.Operation) publicationdomain.Change {
			action := publicationdomain.Activate
			if keyed.Action == publicationdomain.Restore {
				action = keyed.Action
			}
			return releaseChange(command, destination, action)
		})
	if err != nil {
		return none, err
	}
	release, err := p.releases.GetRelease(ctx, command.ScopeQuery, command.ReleaseID)
	return httptransport.PublishedRelease{Release: release, Destinations: destinations}, err
}
