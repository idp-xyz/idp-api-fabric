package application

import (
	"context"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

// SlotRecord is what a slot holds that a publish of several destinations asks
// about before it does anything (ADR-0011 §2 and §3).
type SlotRecord struct {
	// Keyed is the operation the slot recorded under the idempotency key,
	// and Found says there is one.
	Keyed domain.Operation
	Found bool
	// LastRelease is the release the slot served last, empty if it served
	// none.
	LastRelease string
	// KeyedTargets are the targets on whose slots of the asset the caller
	// put the release of Keyed under the same key: the destinations of the
	// publish that recorded it.
	KeyedTargets []string
	// KeyedClosures are what Keyed acknowledged, on an ingress target.
	KeyedClosures []string
	// Active is the release the slot points at, and Served says the slot
	// served the release asked about before.
	Active string
	Served bool
}

// SlotRecord reads what the slot of a target of the given kind holds for a
// publish, as a publisher of the asset. It is authorized as the activation
// of a release on the slot is, and a refusal is put on record as one of an
// activation, so that a caller who may not publish is refused before
// anything is written for it. releaseID is the release a publish puts on the
// slot, empty where it is not prepared yet.
func (s *Publication) SlotRecord(ctx context.Context, request domain.Request, kind domain.TargetKind,
	idempotencyKey, releaseID string) (SlotRecord, error) {
	if kind.OfGateway() {
		if err := s.gatewayReady(); err != nil {
			return SlotRecord{}, err
		}
	}
	action, _, _ := operationNames(domain.Activate)
	digest := domain.Change{IdempotencyKey: idempotencyKey}.KeyDigest()
	var result SlotRecord
	err := s.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		access, err := s.asset(tx, request, true)
		if err != nil {
			return err
		}
		if kind == domain.KindGatewayRoute {
			target, err := s.gatewayTarget(tx, request, ports.Unlocked)
			if err != nil {
				return err
			}
			if target.AssetID != request.AssetID || access.ProviderID != target.ProviderID {
				return ErrOriginMismatch
			}
		} else if kind == domain.KindGatewayIngress {
			if _, _, err := s.boundBackend(tx, request, ports.Unlocked); err != nil {
				return err
			}
			if access.ProviderID != "" {
				return ErrOriginMismatch
			}
		} else if _, err := s.target(tx, request, ports.Unlocked); err != nil {
			return err
		}
		slot, err := s.slot(tx, request, false)
		if err != nil || slot.ID == "" {
			return err
		}
		result.Keyed, result.Found, err = s.deps.Store.OperationByKey(tx, slot.ID, digest)
		if err != nil {
			return err
		}
		if result.Found {
			result.KeyedTargets, err = s.deps.Store.KeyedTargets(tx, request, digest, result.Keyed.ReleaseID)
			if err != nil {
				return err
			}
			if kind == domain.KindGatewayIngress {
				queued, _, err := s.deps.Gateway.SubmissionOf(tx, result.Keyed.ID)
				if err != nil {
					return err
				}
				result.KeyedClosures = queued.AcknowledgedClosures
			}
		}
		result.Active = slot.ActiveReleaseID
		if releaseID != "" {
			if result.Served, err = s.deps.Store.PriorRelease(tx, slot.ID, releaseID); err != nil {
				return err
			}
		}
		result.LastRelease, err = s.deps.Store.LatestRelease(tx, slot.ID)
		return err
	})
	if err != nil {
		return SlotRecord{}, s.refused(ctx, request, action, "PublicationSlot", err)
	}
	return result, nil
}
