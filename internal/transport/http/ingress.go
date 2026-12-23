package http

import (
	"context"
	"errors"
)

// errIngressNotBuilt answers the operations of ingress targets (ADR-0010),
// which the contract declares ahead of their use cases.
var errIngressNotBuilt = errors.New("ingress targets are not served yet")

func (operations) ListIngressTargets(context.Context, ListIngressTargetsRequestObject) (ListIngressTargetsResponseObject, error) {
	return nil, errIngressNotBuilt
}

func (operations) RegisterIngressTarget(context.Context, RegisterIngressTargetRequestObject) (RegisterIngressTargetResponseObject, error) {
	return nil, errIngressNotBuilt
}

func (operations) GetIngressTarget(context.Context, GetIngressTargetRequestObject) (GetIngressTargetResponseObject, error) {
	return nil, errIngressNotBuilt
}

func (operations) ConfigureIngressTarget(context.Context, ConfigureIngressTargetRequestObject) (ConfigureIngressTargetResponseObject, error) {
	return nil, errIngressNotBuilt
}

func (operations) ResumeIngressTarget(context.Context, ResumeIngressTargetRequestObject) (ResumeIngressTargetResponseObject, error) {
	return nil, errIngressNotBuilt
}

func (operations) BindIngressBackend(context.Context, BindIngressBackendRequestObject) (BindIngressBackendResponseObject, error) {
	return nil, errIngressNotBuilt
}

func (operations) UnbindIngressBackend(context.Context, UnbindIngressBackendRequestObject) (UnbindIngressBackendResponseObject, error) {
	return nil, errIngressNotBuilt
}

func (operations) GetIngressSlot(context.Context, GetIngressSlotRequestObject) (GetIngressSlotResponseObject, error) {
	return nil, errIngressNotBuilt
}

func (operations) ListIngressOperations(context.Context, ListIngressOperationsRequestObject) (ListIngressOperationsResponseObject, error) {
	return nil, errIngressNotBuilt
}

func (operations) ChangeIngressSlot(context.Context, ChangeIngressSlotRequestObject) (ChangeIngressSlotResponseObject, error) {
	return nil, errIngressNotBuilt
}

func (operations) PreviewIngressPublication(context.Context, PreviewIngressPublicationRequestObject) (PreviewIngressPublicationResponseObject, error) {
	return nil, errIngressNotBuilt
}
