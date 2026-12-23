package main

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	registry "go.idp.xyz/idp-api-fabric/internal/contractregistry/application"
	registrydomain "go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
	checks "go.idp.xyz/idp-api-fabric/internal/policyreview/application"
	checkdomain "go.idp.xyz/idp-api-fabric/internal/policyreview/domain"
	checkports "go.idp.xyz/idp-api-fabric/internal/policyreview/ports"
	governanceports "go.idp.xyz/idp-api-fabric/internal/productgovernance/ports"
	publication "go.idp.xyz/idp-api-fabric/internal/publication/application"
	publicationdomain "go.idp.xyz/idp-api-fabric/internal/publication/domain"
	httptransport "go.idp.xyz/idp-api-fabric/internal/transport/http"
)

// publishTimeLimit bounds a publish. The portal waits 25 seconds for an
// answer, so the work ends and says so before the portal gives up
// (ADR-0011).
var publishTimeLimit = 20 * time.Second

// heldRefusals keeps the refusals the use cases put on record while they
// share the transaction of a publish. A use case records a refusal after its
// own transaction was rolled back; inside an outer one that record would be
// refused or rolled back with it. It is written once the outer transaction
// has ended.
type heldRefusals struct{ entries []governanceports.AuditEntry }

type heldRefusalsKey struct{}

// holdRefusal keeps the entry for later if it is a refusal and ctx belongs to
// a publish that holds them.
func holdRefusal(ctx context.Context, entry governanceports.AuditEntry) bool {
	held, ok := ctx.Value(heldRefusalsKey{}).(*heldRefusals)
	if ok && !entry.Allowed {
		held.entries = append(held.entries, entry)
		return true
	}
	return false
}

// contractPublisher composes the check, the release and the activations of a publish
// from the use cases of the three contexts that own them (ADR-0011).
type contractPublisher struct {
	transactions interface {
		WithinTransaction(context.Context, func(context.Context) error) error
	}
	checks       *checks.Checks
	releases     *registry.Releases
	publications *publication.Publication
	audit        auditTrail
	limit        time.Duration
}

func (p contractPublisher) Publish(ctx context.Context, command httptransport.PublishContract) (httptransport.PublishedContract, error) {
	return bounded(ctx, p.limit, func(ctx context.Context) (httptransport.PublishedContract, error) {
		return p.publish(ctx, command)
	})
}

// bounded runs a publish. It goes on when the caller goes away, so that what
// it started ends one way or the other, and it ends within the limit.
func bounded[T any](ctx context.Context, limit time.Duration, publish func(context.Context) (T, error)) (T, error) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), limit)
	defer cancel()
	result, err := publish(ctx)
	if err != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		// What failed when the time ran out is not what is wrong with the
		// request, and the commit may have gone either way. The cause is
		// only logged.
		err = fmt.Errorf("%w: the publish ran out of time: %v", governanceports.ErrOutcomeUncertain, err)
	}
	return result, err
}

func (p contractPublisher) publish(ctx context.Context, command httptransport.PublishContract) (httptransport.PublishedContract, error) {
	var none httptransport.PublishedContract
	if err := validatePublish(command); err != nil {
		return none, err
	}
	// The retry is looked for first: once a publish has committed, its
	// destinations serve its release, and the baseline chosen from them
	// would be another one than the release was checked against.
	records, replayed, err := p.recorded(ctx, command)
	if err != nil || replayed != nil {
		return valueOrZero(replayed), err
	}
	baseline, err := p.baseline(ctx, command, records)
	if err != nil {
		return none, err
	}
	// The check commits by itself, so that it stays on record when it is
	// what stops the publish.
	execution, err := p.checks.Run(ctx, checkTargetOf(command, command.RevisionID), baseline)
	if err != nil {
		return none, err
	}
	result, err := p.apply(ctx, command, execution.Run)
	if err == nil {
		return result, nil
	}
	// The same request sent twice at once may have committed in between.
	if errors.Is(err, registry.ErrReleaseConflict) || committedMeanwhile(err) {
		if _, replayed, again := p.recorded(ctx, command); again == nil && replayed != nil {
			return *replayed, nil
		}
	}
	if errors.Is(err, checkdomain.ErrReleaseBlocked) || errors.Is(err, checkdomain.ErrWaiverMissing) ||
		errors.Is(err, checkdomain.ErrReleaseCheckMissing) {
		err = &httptransport.CheckStopped{CheckRunID: execution.Run.ID, Err: err}
	}
	return none, err
}

// committedMeanwhile says the refusal is one that the same request, sent at
// the same time and committed first, causes.
func committedMeanwhile(err error) bool {
	return errors.Is(err, publicationdomain.ErrGeneration) || errors.Is(err, publicationdomain.ErrIdempotency)
}

func valueOrZero(result *httptransport.PublishedContract) httptransport.PublishedContract {
	if result == nil {
		return httptransport.PublishedContract{}
	}
	return *result
}

// validatePublish holds what the contract cannot state, and the forms the use
// cases would only refuse after the check was recorded.
func validatePublish(command httptransport.PublishContract) error {
	if err := registrydomain.ValidateReleaseVersion(command.Version); err != nil {
		return err
	}
	// The release is not prepared yet; the revision stands in for it.
	return validateDestinations(command.Destinations, func(destination httptransport.ContractDestination) publicationdomain.Change {
		return activation(command, destination, command.RevisionID)
	})
}

// validateDestinations takes one destination of each kind and holds the
// change of each to its form.
func validateDestinations(destinations []httptransport.ContractDestination,
	change func(httptransport.ContractDestination) publicationdomain.Change) error {
	targets := map[string]bool{}
	kinds := map[publicationdomain.TargetKind]bool{}
	for _, destination := range destinations {
		if targets[destination.TargetID] || kinds[destination.Kind] {
			return publicationdomain.ErrInvalid
		}
		targets[destination.TargetID], kinds[destination.Kind] = true, true
		if destination.AcknowledgedClosures != nil && destination.Kind != publicationdomain.KindGatewayIngress {
			return publicationdomain.ErrInvalid
		}
		if err := change(destination).Validate(); err != nil {
			return err
		}
	}
	return nil
}

func activation(command httptransport.PublishContract, destination httptransport.ContractDestination, releaseID string) publicationdomain.Change {
	return publicationdomain.Change{
		Action: publicationdomain.Activate, ExpectedGeneration: destination.ExpectedGeneration, ReleaseID: releaseID,
		Reason: command.Reason, IdempotencyKey: command.IdempotencyKey,
		AcknowledgedClosures: destination.AcknowledgedClosures,
	}
}

func publicationRequestOf(command httptransport.PublishContract, destination httptransport.ContractDestination) publicationdomain.Request {
	return publicationdomain.Request{
		Caller: publicationdomain.Principal(command.Caller), ProductID: command.ProductID, TargetID: destination.TargetID,
		AssetID: command.AssetID, CorrelationID: command.CorrelationID,
	}
}

func checkTargetOf(command httptransport.PublishContract, revisionID string) checkports.Target {
	return checkports.Target{
		Caller: checkdomain.Principal(command.Caller), ProductID: command.ProductID, AssetID: command.AssetID,
		RevisionID: revisionID, CorrelationID: command.CorrelationID,
	}
}

// recorded reads the slots of the destinations. Where they recorded the key,
// it answers the publish from what they recorded, or refuses the key.
func (p contractPublisher) recorded(ctx context.Context, command httptransport.PublishContract) (
	[]publication.SlotRecord, *httptransport.PublishedContract, error) {
	return recordedOn(command.Destinations, func(destination httptransport.ContractDestination) (publication.SlotRecord, error) {
		return p.publications.SlotRecord(ctx, publicationRequestOf(command, destination), destination.Kind, command.IdempotencyKey, "")
	}, func(records []publication.SlotRecord) (httptransport.PublishedContract, error) {
		return p.replay(ctx, command, records)
	})
}

// recordedOn reads what each destination recorded, and replays the publish if
// any recorded its key.
func recordedOn[T any](destinations []httptransport.ContractDestination,
	read func(httptransport.ContractDestination) (publication.SlotRecord, error),
	replay func([]publication.SlotRecord) (T, error)) ([]publication.SlotRecord, *T, error) {
	for attempt := 1; ; attempt++ {
		records := make([]publication.SlotRecord, 0, len(destinations))
		found := false
		for _, destination := range destinations {
			record, err := read(destination)
			if err != nil {
				return nil, nil, err
			}
			found = found || record.Found
			records = append(records, record)
		}
		if !found {
			return records, nil, nil
		}
		result, err := replay(records)
		// The slots are read one after the other. A publish that committed
		// in between shows on some and not on others, and on all of them
		// when they are read again.
		if errors.Is(err, publicationdomain.ErrIdempotency) && attempt == 1 {
			continue
		}
		if err != nil {
			return nil, nil, err
		}
		return records, &result, nil
	}
}

// replay answers a publish from what was recorded, if it is the request that
// was recorded: by the same caller, to the same destinations from the same
// generations, for the same reason, of a release of the same revision,
// version and waivers.
func (p contractPublisher) replay(ctx context.Context, command httptransport.PublishContract,
	records []publication.SlotRecord) (httptransport.PublishedContract, error) {
	var none, result httptransport.PublishedContract
	releaseID := ""
	if len(records) > 0 {
		releaseID = records[0].Keyed.ReleaseID
	}
	destinations, err := replayed(command.Destinations, records, publicationdomain.Principal(command.Caller),
		func(destination httptransport.ContractDestination, _ publicationdomain.Operation) publicationdomain.Change {
			return activation(command, destination, releaseID)
		})
	if err != nil {
		return none, err
	}
	result.Destinations = destinations
	release, err := p.releases.GetRelease(ctx, command.ScopeQuery, releaseID)
	if err != nil {
		return none, err
	}
	waivers := slices.Clone(command.Waivers)
	slices.SortFunc(waivers, func(a, b registrydomain.Waiver) int { return strings.Compare(a.RuleID, b.RuleID) })
	if release.RevisionID != command.RevisionID || release.Version != command.Version || release.ReviewID != "" ||
		!slices.Equal(release.Waivers, waivers) {
		return none, publicationdomain.ErrIdempotency
	}
	result.Release = release
	result.Check, err = p.checks.Get(ctx, checkTargetOf(command, release.RevisionID), release.Evidence.CheckRunID)
	return result, err
}

// replayed are the operations recorded under the key, if each destination
// recorded the change that change says the request makes of it, by the same
// caller, and no other destination recorded one.
func replayed(destinations []httptransport.ContractDestination, records []publication.SlotRecord, caller publicationdomain.Principal,
	change func(httptransport.ContractDestination, publicationdomain.Operation) publicationdomain.Change) (
	[]httptransport.PublishedDestination, error) {
	result := make([]httptransport.PublishedDestination, 0, len(destinations))
	for i, destination := range destinations {
		record := records[i]
		if !record.Found || !record.Keyed.Matches(change(destination, record.Keyed), caller) ||
			!sameClosures(record.KeyedClosures, destination.AcknowledgedClosures) {
			return nil, publicationdomain.ErrIdempotency
		}
		for _, keyed := range record.KeyedTargets {
			if !slices.ContainsFunc(destinations, func(d httptransport.ContractDestination) bool { return d.TargetID == keyed }) {
				return nil, publicationdomain.ErrIdempotency
			}
		}
		result = append(result, httptransport.PublishedDestination{
			Kind: destination.Kind, TargetID: destination.TargetID, Operation: record.Keyed,
		})
	}
	return result, nil
}

// sameClosures says that two requests acknowledge the same routes.
func sameClosures(a, b []string) bool {
	a, b = slices.Clone(a), slices.Clone(b)
	slices.Sort(a)
	slices.Sort(b)
	return slices.Equal(a, b)
}

// baseline is the revision the check compares with: the one of the release a
// destination served last, where that is another revision than the one
// published (ADR-0011 §3).
func (p contractPublisher) baseline(ctx context.Context, command httptransport.PublishContract, records []publication.SlotRecord) (string, error) {
	baseline := ""
	for _, record := range records {
		if record.LastRelease == "" {
			continue
		}
		release, err := p.releases.GetRelease(ctx, command.ScopeQuery, record.LastRelease)
		if err != nil {
			return "", err
		}
		switch release.RevisionID {
		case command.RevisionID, baseline:
		default:
			if baseline != "" {
				return "", httptransport.ErrBaselineAmbiguous
			}
			baseline = release.RevisionID
		}
	}
	return baseline, nil
}

// apply prepares the release and activates it on every destination in one
// transaction.
func (p contractPublisher) apply(ctx context.Context, command httptransport.PublishContract,
	run checkdomain.CheckRun) (httptransport.PublishedContract, error) {
	result := httptransport.PublishedContract{Check: run}
	destinations, err := p.change(ctx, command.Destinations, func(tx context.Context) error {
		prepared, err := p.releases.Prepare(tx, registry.PrepareRelease{
			ScopeQuery: command.ScopeQuery, RevisionID: command.RevisionID, CheckRunID: run.ID,
			Waivers: command.Waivers, Version: command.Version,
		})
		result.Release = prepared.Release
		return err
	}, func(destination httptransport.ContractDestination) (publicationdomain.Request, publicationdomain.Change) {
		return publicationRequestOf(command, destination), activation(command, destination, result.Release.ID)
	})
	if err != nil {
		return httptransport.PublishedContract{}, err
	}
	result.Destinations = destinations
	return result, nil
}

// change runs before, if there is one, and then the change of every
// destination in one transaction, and records the refusals the use cases made
// in it afterwards. The destinations it returns are in the order given.
//
// The locks are taken in one order by every publish: first the version of the
// release, and its artifact, if it inserts them; then the slot of each
// destination in the order of the target identifiers, each behind a shared
// lock of the caller's grants and of the target. Two publishes therefore wait
// for each other in one direction only, and every other change of a slot
// locks a single slot.
func (p contractPublisher) change(ctx context.Context, destinations []httptransport.ContractDestination,
	before func(context.Context) error,
	changeOf func(httptransport.ContractDestination) (publicationdomain.Request, publicationdomain.Change)) (
	[]httptransport.PublishedDestination, error) {
	order := make([]int, len(destinations))
	for i := range order {
		order[i] = i
	}
	slices.SortFunc(order, func(a, b int) int {
		return cmp.Compare(destinations[a].TargetID, destinations[b].TargetID)
	})

	result := make([]httptransport.PublishedDestination, len(destinations))
	held := &heldRefusals{}
	err := p.transactions.WithinTransaction(context.WithValue(ctx, heldRefusalsKey{}, held), func(tx context.Context) error {
		if before != nil {
			if err := before(tx); err != nil {
				return err
			}
		}
		for _, i := range order {
			destination := destinations[i]
			change := p.publications.ChangeSlot
			switch destination.Kind {
			case publicationdomain.KindGatewayRoute:
				change = p.publications.ChangeGatewaySlot
			case publicationdomain.KindGatewayIngress:
				change = p.publications.ChangeIngressSlot
			}
			request, of := changeOf(destination)
			operation, err := change(tx, request, of)
			if err != nil {
				return err
			}
			result[i] = httptransport.PublishedDestination{
				Kind: destination.Kind, TargetID: destination.TargetID, Operation: operation,
			}
		}
		return nil
	})

	// The refusals are written even if the time of the publish has run out.
	auditing, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	for _, entry := range held.entries {
		if audit := p.audit.Record(auditing, entry); audit != nil {
			err = fmt.Errorf("%w: %w: %v", err, publication.ErrRefusalNotAudited, audit)
		}
	}
	return result, err
}
