package application

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

var (
	// ErrAssetNotBound says no backend of the ingress target is bound to the
	// asset.
	ErrAssetNotBound = errors.New("no backend of the ingress target is bound to the asset")
	// ErrBindingInUse says what was published of the bound asset is not
	// withdrawn, so the binding stays.
	ErrBindingInUse = errors.New("the routes of the bound asset are not withdrawn")
)

// RoutesRefused is a set of routes Fabric does not queue. Closes says that it
// is refused only for closing routes written by hand that nobody
// acknowledged.
type RoutesRefused struct {
	Closes       bool
	Problems     []domain.RouteProblem
	ProblemCount int
}

func (e *RoutesRefused) Error() string {
	if e.Closes {
		return fmt.Sprintf("the publication closes %d routes written by hand that are not acknowledged", e.ProblemCount)
	}
	return fmt.Sprintf("the routes of the release are refused for %d problems", e.ProblemCount)
}

func refusedRoutes(closes bool, problems []domain.RouteProblem) error {
	return &RoutesRefused{Closes: closes, ProblemCount: len(problems), Problems: problems[:min(len(problems), domain.MaxRouteProblems)]}
}

type IngressRegistration struct {
	Target  domain.IngressTarget
	Created bool
}

// RegisterIngressTarget registers an ingress pool of the gateway by its
// excerpt, as the product owner (AC-09). A retry for the same pool returns
// the target as it is; another target already sending to the endpoint is a
// conflict.
func (s *Publication) RegisterIngressTarget(ctx context.Context, request domain.Request, target domain.IngressTarget) (IngressRegistration, error) {
	if err := s.gatewayReady(); err != nil {
		return IngressRegistration{}, err
	}
	now := s.now()
	target.Target = domain.Target{
		ID: s.deps.IDs.NewID(), ProductID: request.ProductID, Kind: domain.KindGatewayIngress,
		Environment: target.Environment, CreatedAt: now,
	}
	target.ConfigurationVersion = 1
	target.State = domain.GatewayState{KnownGeneration: target.State.KnownGeneration, UpdatedAt: now}
	for i := range target.Backends {
		target.Backends[i].AssetID, target.Backends[i].Serving = "", nil
	}
	if err := domain.ValidateIngressTarget(target); err != nil || target.State.KnownGeneration < 0 {
		return IngressRegistration{}, domain.ErrInvalid
	}
	const action = "publication.ingress_target.create"
	var result IngressRegistration
	err := s.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		active, err := s.deps.Authority.TargetManager(tx, request)
		if err != nil {
			return err
		}
		if !active {
			return ErrProductSuspended
		}
		stored, created, err := s.deps.Gateway.PutIngressTarget(tx, target)
		if err != nil {
			return err
		}
		if !created && (stored.ProductID != target.ProductID || stored.Pool != target.Pool ||
			stored.GatewayEnvironment != target.GatewayEnvironment || stored.Environment != target.Environment) {
			return ports.ErrGatewayKeyTaken
		}
		result = IngressRegistration{Target: stored, Created: created}
		if !created {
			return nil
		}
		return s.record(tx, request, action, "AC-09", "PublicationTarget", stored.ID, ports.Event{
			Name: "target.created", Aggregate: "publication_target", AggregateID: stored.ID,
			AggregateVersion: 1, TargetID: stored.ID, At: now,
		})
	})
	return result, s.refused(ctx, request, action, "PublicationTarget", err)
}

func (s *Publication) ingressTarget(ctx context.Context, request domain.Request, lock ports.TargetLock) (domain.IngressTarget, error) {
	target, found, err := s.deps.Gateway.IngressTarget(ctx, request.ProductID, request.TargetID, lock)
	if err == nil && !found {
		err = ErrTargetNotFound
	}
	return target, err
}

func (s *Publication) GetIngressTarget(ctx context.Context, request domain.Request) (domain.IngressTarget, error) {
	if err := s.gatewayReady(); err != nil {
		return domain.IngressTarget{}, err
	}
	if err := s.deps.Authority.ProductKnown(ctx, request); err != nil {
		return domain.IngressTarget{}, s.refused(ctx, request, "publication.target.read", "PublicationTarget", err)
	}
	target, err := s.ingressTarget(ctx, request, ports.Unlocked)
	return target, s.refused(ctx, request, "publication.target.read", "PublicationTarget", err)
}

type IngressTargetPage struct {
	Items []domain.IngressTarget
	Next  *ports.TargetPosition
}

func (s *Publication) ListIngressTargets(ctx context.Context, request domain.Request, after *ports.TargetPosition, limit int) (IngressTargetPage, error) {
	if err := s.gatewayReady(); err != nil {
		return IngressTargetPage{}, err
	}
	if limit < 1 || limit > 100 {
		return IngressTargetPage{}, domain.ErrInvalid
	}
	if err := s.deps.Authority.ProductKnown(ctx, request); err != nil {
		return IngressTargetPage{}, s.refused(ctx, request, "publication.target.read", "PublicationTarget", err)
	}
	items, err := s.deps.Gateway.IngressTargets(ctx, request.ProductID, after, limit+1)
	if err != nil {
		return IngressTargetPage{}, err
	}
	if len(items) <= limit {
		return IngressTargetPage{Items: items}, nil
	}
	last := items[limit-1]
	return IngressTargetPage{Items: items[:limit], Next: &ports.TargetPosition{At: last.CreatedAt, ID: last.ID}}, nil
}

// changeTarget changes an ingress target as the product owner, holding it
// against every publication and every other change. change returns the
// target to write, or nothing to write when it returns false.
func (s *Publication) changeTarget(ctx context.Context, request domain.Request, action, event string,
	change func(context.Context, domain.IngressTarget) (domain.IngressTarget, bool, error)) (domain.IngressTarget, error) {
	if err := s.gatewayReady(); err != nil {
		return domain.IngressTarget{}, err
	}
	var result domain.IngressTarget
	err := s.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		active, err := s.deps.Authority.TargetManager(tx, request)
		if err != nil {
			return err
		}
		if !active {
			return ErrProductSuspended
		}
		target, err := s.ingressTarget(tx, request, ports.EditBlock)
		if err != nil {
			return err
		}
		next, changed, err := change(tx, target)
		if err != nil || !changed {
			result = target
			return err
		}
		now := s.now()
		if err := s.deps.Gateway.ConfigureIngress(tx, next, now); err != nil {
			return err
		}
		next.State.UpdatedAt = now
		result = next
		return s.record(tx, request, action, "AC-09", "PublicationTarget", target.ID, ports.Event{
			Name: event, Aggregate: "publication_target", AggregateID: target.ID,
			AggregateVersion: next.ConfigurationVersion, TargetID: target.ID, AssetID: request.AssetID, At: now,
		})
	})
	return result, s.refused(ctx, request, action, "PublicationTarget", err)
}

// ConfigureIngressTarget replaces the excerpt and the public address of a
// target, on the version read. What is queued keeps its routes.
func (s *Publication) ConfigureIngressTarget(ctx context.Context, request domain.Request, expectedVersion int64, next domain.IngressTarget) (domain.IngressTarget, error) {
	return s.changeTarget(ctx, request, "publication.ingress_target.configure", "ingress_target.configured",
		func(_ context.Context, target domain.IngressTarget) (domain.IngressTarget, bool, error) {
			configured, err := target.Reconfigure(next, expectedVersion)
			return configured, err == nil, err
		})
}

// BindIngressBackend binds a backend to an HTTP API of IDP. Binding what is
// bound already changes nothing, whatever version it names.
func (s *Publication) BindIngressBackend(ctx context.Context, request domain.Request, key string, expectedVersion int64) (domain.IngressTarget, error) {
	return s.changeTarget(ctx, request, "publication.ingress_backend.bind", "ingress_backend.bound",
		func(tx context.Context, target domain.IngressTarget) (domain.IngressTarget, bool, error) {
			none := func(err error) (domain.IngressTarget, bool, error) { return domain.IngressTarget{}, false, err }
			backend, found := target.Backend(key)
			if !found {
				return none(domain.ErrBackendNotFound)
			}
			if backend.AssetID == request.AssetID {
				return target, false, nil
			}
			bound, err := target.Bind(key, request.AssetID, expectedVersion)
			if err != nil {
				return none(err)
			}
			provider, http, found, err := s.deps.GatewayAuthority.OwnAPI(tx, request.ProductID, request.AssetID)
			switch {
			case err != nil:
				return none(err)
			case !found:
				return none(ErrAssetNotFound)
			case provider != "" || !http:
				return none(ErrOriginMismatch)
			}
			if err := s.releasable(tx, request, backend.AssetID); err != nil {
				return none(err)
			}
			elsewhere, err := s.deps.Gateway.AssetBinding(tx, request.AssetID, target.Environment)
			if err != nil {
				return none(err)
			}
			if elsewhere {
				return none(ports.ErrAssetBound)
			}
			return bound, true, nil
		})
}

func (s *Publication) UnbindIngressBackend(ctx context.Context, request domain.Request, key string, expectedVersion int64) (domain.IngressTarget, error) {
	return s.changeTarget(ctx, request, "publication.ingress_backend.unbind", "ingress_backend.unbound",
		func(tx context.Context, target domain.IngressTarget) (domain.IngressTarget, bool, error) {
			none := func(err error) (domain.IngressTarget, bool, error) { return domain.IngressTarget{}, false, err }
			backend, found := target.Backend(key)
			if !found {
				return none(domain.ErrBackendNotFound)
			}
			if backend.AssetID == "" {
				return none(ErrAssetNotBound)
			}
			unbound, err := target.Bind(key, "", expectedVersion)
			if err != nil {
				return none(err)
			}
			if err := s.releasable(tx, request, backend.AssetID); err != nil {
				return none(err)
			}
			return unbound, true, nil
		})
}

// releasable says that the binding of the asset may be taken away: nothing of
// it was published on the target, or what was is withdrawn and the gateway
// was read REVOKED.
func (s *Publication) releasable(ctx context.Context, request domain.Request, assetID string) error {
	if assetID == "" {
		return nil
	}
	request.AssetID = assetID
	slot, err := s.slot(ctx, request, false)
	if err != nil || slot.ID == "" {
		return err
	}
	queued, err := s.deps.Gateway.IngressSlots(ctx, []string{slot.ID})
	if err != nil {
		return err
	}
	if domain.Exposed(queued[slot.ID].Taken) {
		return ErrBindingInUse
	}
	return nil
}

// ResumeIngressTarget is ResumeGatewayTarget for an ingress target.
func (s *Publication) ResumeIngressTarget(ctx context.Context, request domain.Request, generation int64, reason string) (domain.IngressTarget, error) {
	if err := s.gatewayReady(); err != nil {
		return domain.IngressTarget{}, err
	}
	if generation < 0 {
		return domain.IngressTarget{}, domain.ErrInvalid
	}
	if err := domain.ValidateReason(reason); err != nil {
		return domain.IngressTarget{}, err
	}
	const action = "publication.ingress_target.resume"
	var result domain.IngressTarget
	err := s.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		if _, err := s.deps.Authority.TargetManager(tx, request); err != nil {
			return err
		}
		target, err := s.ingressTarget(tx, request, ports.HoldTarget)
		if err != nil {
			return err
		}
		if _, err := s.deps.Gateway.HoldGatewayState(tx, target.ID); err != nil {
			return err
		}
		now := s.now()
		target.State = domain.GatewayState{KnownGeneration: generation, UpdatedAt: now}
		if err := s.deps.Gateway.SetGatewayState(tx, target.ID, target.State); err != nil {
			return err
		}
		result = target
		return s.record(tx, request, action, "AC-09", "PublicationTarget", target.ID, ports.Event{
			Name: "ingress_target.resumed", Aggregate: "publication_target", AggregateID: target.ID,
			AggregateVersion: target.ConfigurationVersion, TargetID: target.ID, At: now,
		})
	})
	return result, s.refused(ctx, request, action, "PublicationTarget", err)
}

// boundBackend is the target of the request and the backend of it the asset
// is bound to.
func (s *Publication) boundBackend(ctx context.Context, request domain.Request, lock ports.TargetLock) (domain.IngressTarget, domain.IngressBackend, error) {
	target, err := s.ingressTarget(ctx, request, lock)
	if err != nil {
		return domain.IngressTarget{}, domain.IngressBackend{}, err
	}
	backend, bound := target.BoundTo(request.AssetID)
	if !bound {
		err = ErrAssetNotBound
	}
	return target, backend, err
}

func (s *Publication) queuedOn(ctx context.Context, slotID string) (ports.IngressSlot, error) {
	if slotID == "" {
		return ports.IngressSlot{}, nil
	}
	queued, err := s.deps.Gateway.IngressSlots(ctx, []string{slotID})
	return queued[slotID], err
}

func (s *Publication) GetIngressSlot(ctx context.Context, request domain.Request) (domain.IngressSlotView, error) {
	if err := s.gatewayReady(); err != nil {
		return domain.IngressSlotView{}, err
	}
	var result domain.IngressSlotView
	err := s.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		if _, err := s.asset(tx, request, false); err != nil {
			return err
		}
		target, backend, err := s.boundBackend(tx, request, ports.HoldTarget)
		if err != nil {
			return err
		}
		slot, err := s.slot(tx, request, false)
		if err != nil {
			return err
		}
		view, err := s.view(tx, request, target.Target, slot)
		if err != nil {
			return err
		}
		queued, err := s.queuedOn(tx, slot.ID)
		if err != nil {
			return err
		}
		result = domain.IngressSlotView{
			SlotView: view, BackendKey: backend.Key, Paused: target.State.Pause, Latest: queued.Latest, Action: queued.Action,
			InEffectReleaseID: queued.InEffectReleaseID, Serving: backend.Serving,
			Summary: domain.SummarizeIngress(slot, target.State.Pause, queued.Latest, queued.InEffectReleaseID),
		}
		return nil
	})
	return result, s.refused(ctx, request, "publication.read", "PublicationSlot", err)
}

func (s *Publication) ListIngressOperations(ctx context.Context, request domain.Request, after int64, limit int) (OperationPage, error) {
	if err := s.gatewayReady(); err != nil {
		return OperationPage{}, err
	}
	return s.operations(ctx, request, after, limit, func(tx context.Context) error {
		_, err := s.ingressTarget(tx, request, ports.Unlocked)
		return err
	})
}

// ChangeIngressSlot activates, restores, resubmits, redelivers or withdraws
// the routes of an API of IDP, as a publisher of the asset (AC-04). The whole
// set of the release is made from its contract and queued in the transaction
// that moves the pointer; a withdrawal queues the empty set. A withdrawal may
// be repeated while the gateway was not read to have revoked the routes and
// nothing of the slot is on its way.
func (s *Publication) ChangeIngressSlot(ctx context.Context, request domain.Request, change domain.Change) (domain.Operation, error) {
	if err := s.gatewayReady(); err != nil {
		return domain.Operation{}, err
	}
	if err := change.Validate(); err != nil {
		return domain.Operation{}, err
	}
	var result domain.Operation
	action, rule, event := operationNames(change.Action)
	key := change.KeyDigest()
	err := s.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		access, err := s.asset(tx, request, true)
		if err != nil {
			return err
		}
		target, backend, err := s.boundBackend(tx, request, ports.HoldTarget)
		if err != nil {
			return err
		}
		if access.ProviderID != "" {
			return ErrOriginMismatch
		}
		slot, err := s.slot(tx, request, true)
		if err != nil {
			return err
		}
		if slot.ID == "" && change.Action == domain.Activate && change.ExpectedGeneration == 0 {
			slot.ID = s.deps.IDs.NewID()
			if err := s.deps.Store.EnsureSlot(tx, slot); err != nil {
				return err
			}
			if slot, err = s.slot(tx, request, true); err != nil {
				return err
			}
		}
		if slot.ID != "" {
			previous, found, err := s.deps.Store.OperationByKey(tx, slot.ID, key)
			if err != nil {
				return err
			}
			if found {
				if !previous.Matches(change, request.Caller) {
					return domain.ErrIdempotency
				}
				queued, found, err := s.deps.Gateway.SubmissionOf(tx, previous.ID)
				if err != nil {
					return err
				}
				if found && !sameSet(queued.AcknowledgedClosures, change.AcknowledgedClosures) {
					return domain.ErrIdempotency
				}
				result = previous
				return nil
			}
		}
		if target.State.Pause != "" {
			return ErrTargetPaused
		}
		queued, err := s.queuedOn(tx, slot.ID)
		if err != nil {
			return err
		}
		// A withdrawn slot takes the withdrawal again until the gateway was
		// read to have revoked the routes.
		asked := slot
		again := change.Action == domain.Withdraw && slot.ActiveReleaseID == "" && !queued.Unsettled &&
			queued.Latest != nil && queued.Latest.Withdrawal && domain.Exposed(queued.Latest)
		if again {
			asked.ActiveReleaseID = queued.Latest.ReleaseID
		}
		op, err := asked.Operation(change, s.deps.IDs.NewID(), request.Caller, s.now())
		if err != nil {
			return err
		}
		if again {
			op.PreviousReleaseID = ""
		}
		submission := domain.Submission{
			ID: s.deps.IDs.NewID(), TargetID: target.ID, SlotID: slot.ID, OperationID: op.ID, BackendKey: backend.Key,
			IdempotencyKey: domain.SubmissionKey(op.ID, 1), QueuedAt: op.At, Status: domain.SubmissionPending,
		}
		if change.Action == domain.Withdraw {
			// The empty set names the release it takes away.
			if queued.Latest == nil {
				return domain.ErrNoActiveRelease
			}
			// What the request acknowledges goes with it: before anything
			// of Fabric took effect the gateway judges the empty set by the
			// routes written by hand too.
			submission.Withdrawal, submission.Routes = true, []domain.IngressRoute{}
			submission.AcknowledgedClosures = change.AcknowledgedClosures
			submission.ReleaseID, submission.CheckRunID = queued.Latest.ReleaseID, queued.Latest.CheckRunID
		} else {
			submission.ReleaseID, submission.AcknowledgedClosures = op.ReleaseID, change.AcknowledgedClosures
			submission.Routes, submission.CheckRunID, err = s.admitToIngress(tx, request, access, target, backend, slot, queued, op, change)
			if err != nil {
				return err
			}
		}
		if err := s.deps.Store.Apply(tx, slot, op, key); err != nil {
			return err
		}
		if err := s.deps.Gateway.SupersedeUnsent(tx, slot.ID, op.At); err != nil {
			return err
		}
		if err := s.deps.Gateway.Queue(tx, []domain.Submission{submission}); err != nil {
			return err
		}
		result = op
		return s.record(tx, request, action, rule, "PublicationSlot", slot.ID, ports.Event{
			Name: event, Aggregate: "publication_slot", AggregateID: slot.ID, AggregateVersion: op.Generation,
			TargetID: target.ID, AssetID: slot.AssetID, ReleaseID: op.ReleaseID, At: op.At,
		})
	})
	return result, s.refused(ctx, request, action, "PublicationSlot", err)
}

func sameSet(a, b []string) bool {
	a, b = slices.Clone(a), slices.Clone(b)
	slices.Sort(a)
	slices.Sort(b)
	return slices.Equal(a, b)
}

// admitToIngress decides whether a release goes to the gateway, as
// checkActivation does for a portal, and makes its set: the conditions of its
// contract, the scope the excerpt opens, and on the first publication of the
// backend the routes written by hand it would close.
func (s *Publication) admitToIngress(ctx context.Context, request domain.Request, access ports.AssetAccess,
	target domain.IngressTarget, backend domain.IngressBackend, slot domain.Slot, queued ports.IngressSlot,
	op domain.Operation, change domain.Change) ([]domain.IngressRoute, string, error) {
	none := func(err error) ([]domain.IngressRoute, string, error) { return nil, "", err }
	if !access.Active {
		return none(ErrProductSuspended)
	}
	blocked, err := s.deps.Store.HasBlock(ctx, target.Target, slot.AssetID, op.ReleaseID)
	if err != nil {
		return none(err)
	}
	if blocked {
		return none(ErrBlocked)
	}
	var baseline string
	switch op.Action {
	case domain.Restore:
		found, err := s.deps.Store.PriorRelease(ctx, slot.ID, op.ReleaseID)
		if err != nil {
			return none(err)
		}
		if !found {
			return none(domain.ErrNotInHistory)
		}
	case domain.Activate:
		if baseline, err = s.deps.Store.LatestRelease(ctx, slot.ID); err != nil {
			return none(err)
		}
	}
	release, err := s.deps.GatewayAuthority.IngressAdmission(ctx, request, access.WorkspaceID, op.ReleaseID, baseline, change.CompareAtAdmission)
	if err != nil {
		return none(err)
	}
	if err := domain.Explains(op.Reason, release.Compatibility); err != nil {
		return none(err)
	}
	routes := release.Contract.Routes()
	problems := append(slices.Clone(release.Contract.Problems), backend.OutOfScope(routes)...)
	if len(problems) > 0 {
		return none(refusedRoutes(false, problems))
	}
	first, err := s.handwrittenServes(ctx, target, backend)
	if err != nil {
		return none(err)
	}
	if first {
		if left := domain.Unacknowledged(backend.Closures(routes), change.AcknowledgedClosures); len(left) > 0 {
			return none(refusedRoutes(true, left))
		}
	}
	if op.Action == domain.Resubmit && queued.Latest != nil && !queued.Latest.Withdrawal && queued.Latest.InEffect(op.ReleaseID) {
		return none(domain.ErrAlreadyActive)
	}
	return routes, release.CheckRunID, nil
}

// handwrittenServes says that no set of Fabric took effect on the backend
// yet, as far as the gateway was read, so its routes written by hand serve.
func (s *Publication) handwrittenServes(ctx context.Context, target domain.IngressTarget, backend domain.IngressBackend) (bool, error) {
	if backend.Serving != nil {
		return backend.Serving.Source == domain.ServingHandwritten, nil
	}
	took, err := s.deps.Gateway.TookEffect(ctx, target.ID, backend.Key)
	return !took, err
}

// PreviewIngressPublication says what publishing a release, or a revision,
// would open and close against what is in effect. It writes nothing and
// refuses nothing for what stands against the publication.
func (s *Publication) PreviewIngressPublication(ctx context.Context, request domain.Request, releaseID, revisionID string) (domain.IngressPreview, error) {
	if err := s.gatewayReady(); err != nil {
		return domain.IngressPreview{}, err
	}
	if (releaseID == "") == (revisionID == "") {
		return domain.IngressPreview{}, domain.ErrInvalid
	}
	var result domain.IngressPreview
	err := s.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		access, err := s.asset(tx, request, false)
		if err != nil {
			return err
		}
		target, backend, err := s.boundBackend(tx, request, ports.Unlocked)
		if err != nil {
			return err
		}
		contract, err := s.deps.GatewayAuthority.Contract(tx, request, access.WorkspaceID, releaseID, revisionID)
		if err != nil {
			return err
		}
		slot, err := s.slot(tx, request, false)
		if err != nil {
			return err
		}
		queued, err := s.queuedOn(tx, slot.ID)
		if err != nil {
			return err
		}
		handwritten, err := s.handwrittenServes(tx, target, backend)
		if err != nil {
			return err
		}
		routes := contract.Routes()
		problems := append(slices.Clone(contract.Problems), backend.OutOfScope(routes)...)
		preview := domain.IngressPreview{
			BackendKey: backend.Key, PublicHostname: backend.PublicHostname, ServingSource: domain.ServingNone,
			FirstPublication: handwritten, RouteCount: len(routes), OperationCount: len(contract.Operations),
			ProblemCount: len(problems), Problems: problems[:min(len(problems), domain.MaxRouteProblems)],
		}
		var current []domain.IngressRoute
		var named []domain.PreviewRoute
		switch {
		case queued.InEffect != nil:
			preview.ServingSource, preview.ServingReleaseID = domain.ServingFabric, queued.InEffectReleaseID
			current = queued.InEffect.Routes
			served, err := s.deps.GatewayAuthority.Contract(tx, request, access.WorkspaceID, queued.InEffectReleaseID, "")
			if err != nil {
				return err
			}
			preview.ServingVersion, named = served.Version, served.Operations
		case handwritten:
			preview.ServingSource, current = domain.ServingHandwritten, backend.Handwritten
			for _, closed := range backend.Closures(routes) {
				preview.HandwrittenClosures = append(preview.HandwrittenClosures, closed.Method+" "+closed.Path)
			}
		case backend.Serving != nil:
			preview.ServingSource, preview.ServingReleaseID = backend.Serving.Source, backend.Serving.ReleaseID
		}
		preview.Opened, preview.Closed, preview.KeptCount = domain.Differences(contract.Operations, current, named)
		result = preview
		return nil
	})
	return result, s.refused(ctx, request, "publication.read", "PublicationSlot", err)
}
