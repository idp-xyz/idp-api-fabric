package domain

import (
	"errors"
	"slices"
	"time"
)

type Environment string

const (
	Sandbox    Environment = "sandbox"
	Production Environment = "production"
)

func (e Environment) Valid() bool { return e == Sandbox || e == Production }

type GrantStatus string

const (
	Requested GrantStatus = "REQUESTED"
	Approved  GrantStatus = "APPROVED"
	Rejected  GrantStatus = "REJECTED"
	Withdrawn GrantStatus = "WITHDRAWN"
	Ended     GrantStatus = "ENDED"
)

type GrantAction string

const (
	Approve  GrantAction = "APPROVE"
	Reject   GrantAction = "REJECT"
	Withdraw GrantAction = "WITHDRAW"
	End      GrantAction = "END"
)

var (
	// ErrGrantState refuses an action the grant is in no state for.
	ErrGrantState = errors.New("the access grant is not in a state for this action")
	// ErrReasonRequired refuses a rejection or an end without a reason.
	ErrReasonRequired = errors.New("the action needs a reason")
)

// Grant is an AccessGrant: that a consumer uses an API in an environment, or
// asked to. A grant that was rejected, withdrawn or ended is a record;
// another one is asked for afresh.
type Grant struct {
	ID         string
	ConsumerID string
	ProductID  string
	AssetID    string
	// WorkspaceID owns the asset, which does not change.
	WorkspaceID string
	Environment Environment
	Status      GrantStatus
	Purpose     string
	// Recorded says a maintainer entered a use that existed already, approved
	// as it was entered.
	Recorded    bool
	Version     int64
	RequestedAt time.Time
	RequestedBy Principal
	// The decision is the approval, the rejection or the withdrawal.
	DecidedAt    time.Time
	DecidedBy    Principal
	DecisionNote string
	EndedAt      time.Time
	EndedBy      Principal
	EndReason    string
}

// Request asks for access.
func Request(id string, consumerID, productID, assetID, workspaceID string, environment Environment, purpose string, by Principal, at time.Time) (Grant, error) {
	purpose, err := prose(purpose, 500, true)
	if err != nil || !environment.Valid() {
		return Grant{}, ErrInvalid
	}
	if carriesSecret(purpose) {
		return Grant{}, ErrSecret
	}
	return Grant{
		ID: id, ConsumerID: consumerID, ProductID: productID, AssetID: assetID, WorkspaceID: workspaceID,
		Environment: environment, Status: Requested, Purpose: purpose, Version: 1,
		RequestedAt: instant(at), RequestedBy: by,
	}, nil
}

// Record enters a use that exists already: a request approved as it is made.
func (g Grant) Record(note string) (Grant, error) {
	note, err := prose(note, 500, false)
	if err != nil {
		return Grant{}, err
	}
	if carriesSecret(note) {
		return Grant{}, ErrSecret
	}
	g.Recorded, g.Status, g.DecidedAt, g.DecidedBy, g.DecisionNote = true, Approved, g.RequestedAt, g.RequestedBy, note
	return g, nil
}

// Open says whether the grant is not settled: there is at most one open grant
// of a consumer, an asset and an environment.
func (g Grant) Open() bool { return g.Status == Requested || g.Status == Approved }

// Actions are what can be done to the grant by somebody who decides for the
// asset, holds the consumer, or both.
func (g Grant) Actions(decides, holds bool) []GrantAction {
	actions := []GrantAction{}
	if g.Status == Requested && decides {
		actions = append(actions, Approve, Reject)
	}
	if g.Status == Requested && holds {
		actions = append(actions, Withdraw)
	}
	if g.Status == Approved && decides {
		actions = append(actions, End)
	}
	return actions
}

// Apply does the action. Whether the caller may is decided before.
func (g Grant) Apply(action GrantAction, note string, by Principal, at time.Time) (Grant, error) {
	if !slices.Contains(g.Actions(true, true), action) {
		return Grant{}, ErrGrantState
	}
	note, err := prose(note, 500, false)
	if err != nil {
		return Grant{}, err
	}
	if carriesSecret(note) {
		return Grant{}, ErrSecret
	}
	if note == "" && (action == Reject || action == End) {
		return Grant{}, ErrReasonRequired
	}
	at = instant(at)
	switch action {
	case Approve, Reject, Withdraw:
		g.Status = map[GrantAction]GrantStatus{Approve: Approved, Reject: Rejected, Withdraw: Withdrawn}[action]
		g.DecidedAt, g.DecidedBy, g.DecisionNote = at, by, note
	case End:
		g.Status, g.EndedAt, g.EndedBy, g.EndReason = Ended, at, by, note
	}
	g.Version++
	return g, nil
}
