package application

import (
	"context"
	"errors"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

var (
	// ErrTargetPaused says a gateway route target sends nothing until the
	// generation of its pool is settled, by the gateway or by its owner.
	ErrTargetPaused = errors.New("the gateway route target is paused")
	// ErrAssetNotFound says the asset a gateway route target is to publish
	// is not an asset of the product.
	ErrAssetNotFound = errors.New("no such API asset in the product")
)

type GatewayRegistration struct {
	Target  domain.GatewayTarget
	Created bool
}

func (s *Publication) gatewayReady() error {
	if s.deps.Gateway == nil || s.deps.GatewayAuthority == nil {
		return ErrUnavailableTarget
	}
	return nil
}

// RegisterGatewayTarget registers a gateway route target for the external
// provider API it publishes, as the product owner (AC-09). The routes are
// numbered in the order given. The generation is the one the owner confirmed
// the pool holds; a new pool holds 0. A retry of the same registration
// returns the target; another target already sending to the endpoint is a
// conflict.
func (s *Publication) RegisterGatewayTarget(ctx context.Context, request domain.Request, target domain.GatewayTarget) (GatewayRegistration, error) {
	if err := s.gatewayReady(); err != nil {
		return GatewayRegistration{}, err
	}
	now := s.now()
	target.Target = domain.Target{
		ID: s.deps.IDs.NewID(), ProductID: request.ProductID, Kind: domain.KindGatewayRoute,
		Environment: target.Environment, CreatedAt: now,
	}
	target.Configuration.Version = 1
	for i := range target.Configuration.Routes {
		target.Configuration.Routes[i].Line = i + 1
	}
	target.State = domain.GatewayState{KnownGeneration: target.State.KnownGeneration, UpdatedAt: now}
	if err := domain.ValidateGatewayTarget(target); err != nil || target.State.KnownGeneration < 0 {
		return GatewayRegistration{}, domain.ErrInvalid
	}
	const action = "publication.gateway_target.create"
	var result GatewayRegistration
	err := s.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		active, err := s.deps.Authority.TargetManager(tx, request)
		if err != nil {
			return err
		}
		if !active {
			return ErrProductSuspended
		}
		provider, found, err := s.deps.GatewayAuthority.ProviderAsset(tx, request.ProductID, target.AssetID)
		if err != nil {
			return err
		}
		if !found {
			return ErrAssetNotFound
		}
		if provider != target.ProviderID {
			return ErrOriginMismatch
		}
		stored, created, err := s.deps.Gateway.PutGatewayTarget(tx, target)
		if err != nil {
			return err
		}
		if !created && (stored.ProductID != target.ProductID || stored.AssetID != target.AssetID ||
			stored.Pool != target.Pool || stored.GatewayEnvironment != target.GatewayEnvironment ||
			stored.ProviderID != target.ProviderID || stored.Environment != target.Environment) {
			return ports.ErrGatewayKeyTaken
		}
		result = GatewayRegistration{Target: stored, Created: created}
		if !created {
			return nil
		}
		return s.record(tx, request, action, "AC-09", "PublicationTarget", stored.ID, ports.Event{
			Name: "target.created", Aggregate: "publication_target", AggregateID: stored.ID,
			AggregateVersion: 1, TargetID: stored.ID, AssetID: stored.AssetID, At: now,
		})
	})
	return result, s.refused(ctx, request, action, "PublicationTarget", err)
}

func (s *Publication) gatewayTarget(ctx context.Context, request domain.Request, lock ports.TargetLock) (domain.GatewayTarget, error) {
	target, found, err := s.deps.Gateway.GatewayTarget(ctx, request.ProductID, request.TargetID, lock)
	if err == nil && !found {
		err = ErrTargetNotFound
	}
	return target, err
}

func (s *Publication) GetGatewayTarget(ctx context.Context, request domain.Request) (domain.GatewayTarget, error) {
	if err := s.gatewayReady(); err != nil {
		return domain.GatewayTarget{}, err
	}
	if err := s.deps.Authority.ProductKnown(ctx, request); err != nil {
		return domain.GatewayTarget{}, s.refused(ctx, request, "publication.target.read", "PublicationTarget", err)
	}
	target, err := s.gatewayTarget(ctx, request, ports.Unlocked)
	return target, s.refused(ctx, request, "publication.target.read", "PublicationTarget", err)
}

type GatewayTargetPage struct {
	Items []domain.GatewayTarget
	Next  *ports.TargetPosition
}

func (s *Publication) ListGatewayTargets(ctx context.Context, request domain.Request, after *ports.TargetPosition, limit int) (GatewayTargetPage, error) {
	if err := s.gatewayReady(); err != nil {
		return GatewayTargetPage{}, err
	}
	if limit < 1 || limit > 100 {
		return GatewayTargetPage{}, domain.ErrInvalid
	}
	if err := s.deps.Authority.ProductKnown(ctx, request); err != nil {
		return GatewayTargetPage{}, s.refused(ctx, request, "publication.target.read", "PublicationTarget", err)
	}
	items, err := s.deps.Gateway.GatewayTargets(ctx, request.ProductID, after, limit+1)
	if err != nil {
		return GatewayTargetPage{}, err
	}
	if len(items) <= limit {
		return GatewayTargetPage{Items: items}, nil
	}
	last := items[limit-1]
	return GatewayTargetPage{Items: items[:limit], Next: &ports.TargetPosition{At: last.CreatedAt, ID: last.ID}}, nil
}

// ReconfigureGatewayTarget replaces what of a target follows the gateway
// catalog, as the product owner, on the version read. A route keeps its line;
// a new route is added after the last; no route leaves the table. What is
// queued and not handed over yet is made with the new configuration when it
// is sent; what was handed over stays as it was sent.
func (s *Publication) ReconfigureGatewayTarget(ctx context.Context, request domain.Request, expectedVersion int64, next domain.GatewayConfiguration) (domain.GatewayTarget, error) {
	if err := s.gatewayReady(); err != nil {
		return domain.GatewayTarget{}, err
	}
	const action = "publication.gateway_target.configure"
	var result domain.GatewayTarget
	err := s.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		active, err := s.deps.Authority.TargetManager(tx, request)
		if err != nil {
			return err
		}
		if !active {
			return ErrProductSuspended
		}
		target, err := s.gatewayTarget(tx, request, ports.EditBlock)
		if err != nil {
			return err
		}
		configured, err := target.Reconfigure(next, expectedVersion)
		if err != nil {
			return err
		}
		now := s.now()
		if err := s.deps.Gateway.Reconfigure(tx, target.ID, configured, now); err != nil {
			return err
		}
		target.Configuration, result = configured, target
		result.Configuration = configured
		return s.record(tx, request, action, "AC-09", "PublicationTarget", target.ID, ports.Event{
			Name: "gateway_target.configured", Aggregate: "publication_target", AggregateID: target.ID,
			AggregateVersion: configured.Version, TargetID: target.ID, AssetID: target.AssetID, At: now,
		})
	})
	return result, s.refused(ctx, request, action, "PublicationTarget", err)
}

// ResumeGatewayTarget records the generation the owner confirmed with the
// gateway and lets the target send again. A target is paused when the gateway
// answered that Fabric counted the generation wrong, did not know the
// identity of Fabric, or left the outcome of a route to reconciliation.
func (s *Publication) ResumeGatewayTarget(ctx context.Context, request domain.Request, generation int64, reason string) (domain.GatewayTarget, error) {
	if err := s.gatewayReady(); err != nil {
		return domain.GatewayTarget{}, err
	}
	if generation < 0 {
		return domain.GatewayTarget{}, domain.ErrInvalid
	}
	if err := domain.ValidateReason(reason); err != nil {
		return domain.GatewayTarget{}, err
	}
	const action = "publication.gateway_target.resume"
	var result domain.GatewayTarget
	err := s.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		if _, err := s.deps.Authority.TargetManager(tx, request); err != nil {
			return err
		}
		target, err := s.gatewayTarget(tx, request, ports.HoldTarget)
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
			Name: "gateway_target.resumed", Aggregate: "publication_target", AggregateID: target.ID,
			AggregateVersion: target.Configuration.Version, TargetID: target.ID, AssetID: target.AssetID, At: now,
		})
	})
	return result, s.refused(ctx, request, action, "PublicationTarget", err)
}

// GetGatewaySlot reads a slot of a gateway route target with its routes, for
// whoever reads the slots of the asset.
func (s *Publication) GetGatewaySlot(ctx context.Context, request domain.Request) (domain.GatewaySlotView, error) {
	if err := s.gatewayReady(); err != nil {
		return domain.GatewaySlotView{}, err
	}
	var result domain.GatewaySlotView
	err := s.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		if _, err := s.asset(tx, request, false); err != nil {
			return err
		}
		target, err := s.gatewayTarget(tx, request, ports.HoldTarget)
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
		routes, err := s.deps.Gateway.RouteViews(tx, target, slot.ID)
		if err != nil {
			return err
		}
		result = domain.GatewaySlotView{
			SlotView: view, Paused: target.State.Pause, Routes: routes,
			Summary: domain.Summarize(slot, target.State.Pause, routes),
		}
		return nil
	})
	return result, s.refused(ctx, request, "publication.read", "PublicationSlot", err)
}

// ChangeGatewaySlot activates, restores, resubmits or redelivers a release of
// the external provider API on its gateway route target, as a publisher of the
// asset (AC-04). The pointer records Fabric's decision; the routes of the
// release are queued for the worker to hand over, a submission per line of
// the route table, in the same transaction. An activation and a redelivery
// queue every line. A restoration and a resubmission queue the lines whose
// latest submission is not in effect with the release.
// What the slot queued before and did not hand over is superseded. The gateway
// cannot withdraw a route, so the target is not withdrawn.
func (s *Publication) ChangeGatewaySlot(ctx context.Context, request domain.Request, change domain.Change) (domain.Operation, error) {
	if err := s.gatewayReady(); err != nil {
		return domain.Operation{}, err
	}
	if err := change.Validate(); err != nil {
		return domain.Operation{}, err
	}
	if change.Action == domain.Withdraw {
		return domain.Operation{}, domain.ErrWithdrawUnavailable
	}
	var result domain.Operation
	action, rule, event := operationNames(change.Action)
	key := change.KeyDigest()
	err := s.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		access, err := s.asset(tx, request, true)
		if err != nil {
			return err
		}
		target, err := s.gatewayTarget(tx, request, ports.HoldTarget)
		if err != nil {
			return err
		}
		if target.AssetID != request.AssetID || access.ProviderID != target.ProviderID {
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
				result = previous
				return nil
			}
		}
		if target.State.Pause != "" {
			return ErrTargetPaused
		}
		op, err := slot.Operation(change, s.deps.IDs.NewID(), request.Caller, s.now())
		if err != nil {
			return err
		}
		submissions, err := s.admitToGateway(tx, request, access, target, slot, op, change.CompareAtAdmission)
		if err != nil {
			return err
		}
		if err := s.deps.Store.Apply(tx, slot, op, key); err != nil {
			return err
		}
		if err := s.deps.Gateway.SupersedeUnsent(tx, slot.ID, op.At); err != nil {
			return err
		}
		if err := s.deps.Gateway.Queue(tx, submissions); err != nil {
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

// admitToGateway decides whether a release goes to the gateway, as
// checkActivation does for a portal, and what is queued of it. Every route of
// the table is an operation of the release (ROUTE_NOT_IN_RELEASE).
func (s *Publication) admitToGateway(ctx context.Context, request domain.Request, access ports.AssetAccess,
	target domain.GatewayTarget, slot domain.Slot, op domain.Operation, compare bool) ([]domain.Submission, error) {
	if !access.Active {
		return nil, ErrProductSuspended
	}
	blocked, err := s.deps.Store.HasBlock(ctx, target.Target, slot.AssetID, op.ReleaseID)
	if err != nil {
		return nil, err
	}
	if blocked {
		return nil, ErrBlocked
	}
	var baseline string
	switch op.Action {
	case domain.Restore:
		found, err := s.deps.Store.PriorRelease(ctx, slot.ID, op.ReleaseID)
		if err != nil {
			return nil, err
		}
		if !found {
			return nil, domain.ErrNotInHistory
		}
	case domain.Activate:
		if baseline, err = s.deps.Store.LatestRelease(ctx, slot.ID); err != nil {
			return nil, err
		}
	}
	release, err := s.deps.GatewayAuthority.GatewayAdmission(ctx, request, access.WorkspaceID, op.ReleaseID, baseline, compare)
	if err != nil {
		return nil, err
	}
	if err := domain.Explains(op.Reason, release.Compatibility); err != nil {
		return nil, err
	}
	if err := target.Configuration.CheckRoutes(release.Operations); err != nil {
		return nil, err
	}
	inEffect := map[int]bool{}
	if op.Action == domain.Restore || op.Action == domain.Resubmit {
		views, err := s.deps.Gateway.RouteViews(ctx, target, slot.ID)
		if err != nil {
			return nil, err
		}
		for _, view := range views {
			inEffect[view.Route.Line] = view.Latest.InEffect(op.ReleaseID)
		}
	}
	var queued []domain.Submission
	for _, route := range target.Configuration.Routes {
		if inEffect[route.Line] {
			continue
		}
		queued = append(queued, domain.Submission{
			ID: s.deps.IDs.NewID(), TargetID: target.ID, SlotID: slot.ID, OperationID: op.ID, Line: route.Line,
			ReleaseID: op.ReleaseID, CheckRunID: release.CheckRunID,
			IdempotencyKey: domain.SubmissionKey(op.ID, route.Line), QueuedAt: op.At, Status: domain.SubmissionPending,
		})
	}
	if len(queued) == 0 {
		return nil, domain.ErrAlreadyActive
	}
	return queued, nil
}

// ListGatewayOperations is the history of a slot of a gateway route target.
func (s *Publication) ListGatewayOperations(ctx context.Context, request domain.Request, after int64, limit int) (OperationPage, error) {
	if err := s.gatewayReady(); err != nil {
		return OperationPage{}, err
	}
	return s.operations(ctx, request, after, limit, func(tx context.Context) error {
		_, err := s.gatewayTarget(tx, request, ports.Unlocked)
		return err
	})
}
