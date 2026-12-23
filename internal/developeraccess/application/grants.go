package application

import (
	"context"
	"slices"
	"strings"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/developeraccess/domain"
	"go.idp.xyz/idp-api-fabric/internal/developeraccess/ports"
)

// GrantView is a grant as the caller reads it, with the names of what it is
// of and what the caller may do to it.
type GrantView struct {
	ports.Grant
	AssetName   string
	ProductName string
	Actions     []domain.GrantAction
}

type GrantPage struct {
	Items []GrantView
	Next  *ports.Position
}

type AssetGrantPage struct {
	GrantPage
	// MayDecide says the caller approves, rejects, ends and records the
	// access of the asset, and so is listed every grant of it.
	MayDecide bool
	// MayRequest says new access to the asset can be asked for.
	MayRequest bool
}

type RequestPage struct {
	GrantPage
	Total     int
	MayDecide bool
}

type RequestAccess struct {
	AssetRequest
	ConsumerID  string
	Environment domain.Environment
	Purpose     string
	// Existing records a use that is there already, approved as it is
	// entered, with an optional note. Whoever decides for the asset may.
	Existing bool
	Note     string
}

// RequestAccess asks for access to an API for a consumer the caller holds.
// Whoever reads the API may.
func (s *DeveloperAccess) RequestAccess(ctx context.Context, command RequestAccess) (GrantView, error) {
	action, rule, event := "access.request", ruleRequest, "grant.requested"
	if command.Existing {
		action, rule, event = "access.record", ruleDecide, "grant.recorded"
	} else if command.Note != "" {
		return GrantView{}, domain.ErrInvalid
	}
	var view GrantView
	err := s.within(ctx, "request access to an API", func(tx context.Context) error {
		standing, asset, err := s.visible(tx, command.AssetRequest, action, resourceGrant)
		if err != nil {
			return err
		}
		if asset, err = s.hold(tx, command.ProductID, command.AssetID); err != nil {
			return err
		}
		decides := standing.Decides(asset.WorkspaceID)
		if command.Existing && !decides {
			return command.refuse(ErrForbidden, action, command.ProductID, resourceGrant, "")
		}
		consumer, err := s.consumer(tx, command.Request, command.ConsumerID, ports.Share, action)
		if err != nil {
			return err
		}
		// Asking is for one's own consumers. Recording a use is for any the
		// caller reads.
		if !command.Existing && !consumer.HeldBy(command.Caller) {
			return command.refuse(ErrConsumerNotFound, action, command.ProductID, resourceConsumer, consumer.ID)
		}
		if !standing.Active {
			return ErrProductSuspended
		}
		if !asset.AcceptsGrants {
			return ErrAssetRetired
		}
		grant, err := domain.Request(s.deps.Identifiers.NewID(), consumer.ID, command.ProductID, command.AssetID,
			asset.WorkspaceID, command.Environment, command.Purpose, command.Caller, s.now())
		if err != nil {
			return err
		}
		if command.Existing {
			if grant, err = grant.Record(command.Note); err != nil {
				return err
			}
		}
		added, err := s.deps.Grants.Add(tx, grant)
		if err != nil {
			return err
		}
		if !added {
			return ErrGrantExists
		}
		view = GrantView{
			Grant: ports.Grant{Grant: grant, Consumer: consumer}, AssetName: asset.Name, ProductName: standing.ProductName,
			Actions: grant.Actions(decides, consumer.HeldBy(command.Caller)),
		}
		return s.record(tx, command.Request, action, rule, resourceGrant, grantEvent(event, grant, grant.RequestedAt))
	})
	if err != nil {
		return GrantView{}, err
	}
	return view, nil
}

func grantEvent(event string, grant domain.Grant, at time.Time) ports.Event {
	return ports.Event{
		Type: event, AggregateID: grant.ID, Version: grant.Version, ProductID: grant.ProductID,
		AssetID: grant.AssetID, ConsumerID: grant.ConsumerID, At: at,
	}
}

type GetGrant struct {
	AssetRequest
	GrantID string
}

// grant is a grant the caller reads: whoever decides for the asset reads
// every one of it, and whoever holds a consumer reads that consumer's.
func (s *DeveloperAccess) grant(ctx context.Context, query GetGrant, lock ports.Lock, action string) (ports.Standing, ports.Asset, ports.Grant, error) {
	var (
		none  ports.Standing
		asset ports.Asset
		grant ports.Grant
	)
	if err := query.validate(); err != nil {
		return none, asset, grant, err
	}
	if !domain.ValidIdentifier(query.ProductID) || !domain.ValidIdentifier(query.AssetID) || !domain.ValidIdentifier(query.GrantID) {
		return none, asset, grant, ErrGrantNotFound
	}
	asset, err := s.deps.Assets.Asset(ctx, query.ProductID, query.AssetID)
	if err != nil {
		return none, asset, grant, err
	}
	if !asset.Found {
		return none, asset, grant, query.refuse(ErrGrantNotFound, action, query.ProductID, resourceGrant, "")
	}
	standing, err := s.deps.Scopes.Hold(ctx, query.ProductID, asset.WorkspaceID, query.Caller)
	if err != nil {
		return none, asset, grant, err
	}
	grant, found, err := s.deps.Grants.Find(ctx, query.ProductID, query.AssetID, query.GrantID, lock)
	if err != nil {
		return none, asset, grant, err
	}
	if !found {
		return none, asset, grant, ErrGrantNotFound
	}
	if !standing.Decides(asset.WorkspaceID) && !grant.Consumer.HeldBy(query.Caller) {
		return none, asset, grant, query.refuse(ErrGrantNotFound, action, query.ProductID, resourceGrant, grant.ID)
	}
	return standing, asset, grant, nil
}

func (s *DeveloperAccess) GetGrant(ctx context.Context, query GetGrant) (GrantView, error) {
	var view GrantView
	err := s.within(ctx, "read an access grant", func(tx context.Context) error {
		standing, asset, grant, err := s.grant(tx, query, ports.Unlocked, "access.read")
		if err != nil {
			return err
		}
		view = GrantView{
			Grant: grant, AssetName: asset.Name, ProductName: standing.ProductName,
			Actions: grant.Actions(standing.Decides(asset.WorkspaceID), grant.Consumer.HeldBy(query.Caller)),
		}
		return nil
	})
	return view, err
}

type ChangeGrant struct {
	GetGrant
	Version int64
	Action  domain.GrantAction
	// Note says why. A rejection and an end need it.
	Note string
}

// ChangeGrant approves, rejects, withdraws or ends a grant. Whoever decides
// for the asset approves, rejects and ends; whoever holds the consumer
// withdraws its request.
func (s *DeveloperAccess) ChangeGrant(ctx context.Context, command ChangeGrant) (GrantView, error) {
	rule, event := ruleDecide, ""
	switch command.Action {
	case domain.Approve:
		event = "grant.approved"
	case domain.Reject:
		event = "grant.rejected"
	case domain.Withdraw:
		rule, event = ruleWithdrawRequest, "grant.withdrawn"
	case domain.End:
		event = "grant.ended"
	default:
		return GrantView{}, domain.ErrInvalid
	}
	action := "access." + strings.ToLower(string(command.Action))
	var view GrantView
	err := s.within(ctx, "change an access grant", func(tx context.Context) error {
		standing, asset, grant, err := s.grant(tx, command.GetGrant, ports.Update, action)
		if err != nil {
			return err
		}
		decides, holds := standing.Decides(asset.WorkspaceID), grant.Consumer.HeldBy(command.Caller)
		if command.Action == domain.Withdraw && !holds || command.Action != domain.Withdraw && !decides {
			return command.refuse(ErrForbidden, action, command.ProductID, resourceGrant, grant.ID)
		}
		if grant.Version != command.Version {
			return ErrVersionMismatch
		}
		changed, err := grant.Apply(command.Action, command.Note, command.Caller, s.now())
		if err != nil {
			return err
		}
		if command.Action == domain.Approve {
			if !standing.Active {
				return ErrProductSuspended
			}
			if asset, err = s.hold(tx, command.ProductID, command.AssetID); err != nil {
				return err
			}
			if !asset.AcceptsGrants {
				return ErrAssetRetired
			}
		}
		if err := s.deps.Grants.Change(tx, changed); err != nil {
			return err
		}
		at := changed.DecidedAt
		if command.Action == domain.End {
			at = changed.EndedAt
		}
		grant.Grant = changed
		view = GrantView{Grant: grant, AssetName: asset.Name, ProductName: standing.ProductName, Actions: changed.Actions(decides, holds)}
		return s.record(tx, command.Request, action, rule, resourceGrant, grantEvent(event, changed, at))
	})
	if err != nil {
		return GrantView{}, err
	}
	return view, nil
}

func grantPosition(g ports.Grant) ports.Position { return ports.Position{At: g.RequestedAt, ID: g.ID} }

func validStatus(status domain.GrantStatus) bool {
	return status == "" || slices.Contains([]domain.GrantStatus{
		domain.Requested, domain.Approved, domain.Rejected, domain.Withdrawn, domain.Ended,
	}, status)
}

type ListAssetGrants struct {
	AssetRequest
	Paging
	Status domain.GrantStatus
}

// ListAssetGrants lists who uses an API, or asked to: all of it to whoever
// decides for the asset, and to anybody else who reads the API only its own.
func (s *DeveloperAccess) ListAssetGrants(ctx context.Context, query ListAssetGrants) (AssetGrantPage, error) {
	size, err := query.size()
	if err != nil || !validStatus(query.Status) {
		return AssetGrantPage{}, domain.ErrInvalid
	}
	var page AssetGrantPage
	err = s.within(ctx, "list the access of an API", func(tx context.Context) error {
		standing, asset, err := s.visible(tx, query.AssetRequest, "access.list", resourceGrant)
		if err != nil {
			return err
		}
		decides := standing.Decides(asset.WorkspaceID)
		filter := ports.GrantFilter{Status: query.Status}
		if !decides {
			filter.Holder = &query.Caller
		}
		items, err := s.deps.Grants.OfAsset(tx, query.ProductID, query.AssetID, filter, query.After, size+1)
		if err != nil {
			return err
		}
		items, next := cut(items, size, grantPosition)
		page = AssetGrantPage{
			GrantPage: GrantPage{Items: make([]GrantView, 0, len(items)), Next: next},
			MayDecide: decides, MayRequest: standing.Active && asset.AcceptsGrants,
		}
		for _, grant := range items {
			page.Items = append(page.Items, GrantView{
				Grant: grant, AssetName: asset.Name, ProductName: standing.ProductName,
				Actions: grant.Actions(decides, grant.Consumer.HeldBy(query.Caller)),
			})
		}
		return nil
	})
	return page, err
}

// named fills in the names of grants of many assets, and what the caller may
// do to each.
func (s *DeveloperAccess) named(ctx context.Context, caller domain.Principal, grants []ports.Grant) ([]GrantView, error) {
	standings := map[string]ports.Standing{}
	assets := map[string]ports.Asset{}
	views := make([]GrantView, 0, len(grants))
	for _, grant := range grants {
		standing, read := standings[grant.ProductID]
		if !read {
			var err error
			if standing, err = s.deps.Scopes.Standing(ctx, grant.ProductID, caller); err != nil {
				return nil, err
			}
			standings[grant.ProductID] = standing
		}
		asset, read := assets[grant.AssetID]
		if !read {
			var err error
			if asset, err = s.deps.Assets.Asset(ctx, grant.ProductID, grant.AssetID); err != nil {
				return nil, err
			}
			assets[grant.AssetID] = asset
		}
		views = append(views, GrantView{
			Grant: grant, AssetName: asset.Name, ProductName: standing.ProductName,
			Actions: grant.Actions(standing.Decides(grant.WorkspaceID), grant.Consumer.HeldBy(caller)),
		})
	}
	return views, nil
}

type ListMyGrants struct {
	Request
	Paging
	Status domain.GrantStatus
}

// ListMyGrants lists the access of the consumers the caller holds, in every
// product.
func (s *DeveloperAccess) ListMyGrants(ctx context.Context, query ListMyGrants) (GrantPage, error) {
	if err := query.validate(); err != nil {
		return GrantPage{}, err
	}
	size, err := query.size()
	if err != nil || !validStatus(query.Status) {
		return GrantPage{}, domain.ErrInvalid
	}
	items, err := s.deps.Grants.Held(ctx, query.Caller, query.Status, query.After, size+1)
	if err != nil {
		return GrantPage{}, s.finish(ctx, "list the caller's access", err)
	}
	items, next := cut(items, size, grantPosition)
	views, err := s.named(ctx, query.Caller, items)
	if err != nil {
		return GrantPage{}, s.finish(ctx, "name the caller's access", err)
	}
	return GrantPage{Items: views, Next: next}, nil
}

type ListRequests struct {
	Request
	Paging
	ProductID string
}

// ListRequests lists the requests of a product that wait for the caller. One
// who decides for no API of it is answered with none, which is what waits
// for it.
func (s *DeveloperAccess) ListRequests(ctx context.Context, query ListRequests) (RequestPage, error) {
	if err := query.validate(); err != nil {
		return RequestPage{}, err
	}
	size, err := query.size()
	if err != nil {
		return RequestPage{}, err
	}
	if !domain.ValidIdentifier(query.ProductID) {
		return RequestPage{}, ErrProductNotFound
	}
	standing, err := s.deps.Scopes.Standing(ctx, query.ProductID, query.Caller)
	if err != nil {
		return RequestPage{}, s.finish(ctx, "read the standing of the caller", err)
	}
	if !standing.Found {
		return RequestPage{}, ErrProductNotFound
	}
	if !standing.Known {
		return RequestPage{}, s.finish(ctx, "list access requests",
			query.refuse(ErrProductNotFound, "access.list", query.ProductID, resourceGrant, ""))
	}
	if !standing.DecidesSome() {
		return RequestPage{GrantPage: GrantPage{Items: []GrantView{}}}, nil
	}
	items, total, err := s.deps.Grants.Pending(ctx, query.ProductID, standing.Maintainer, standing.Owner, query.After, size+1)
	if err != nil {
		return RequestPage{}, s.finish(ctx, "list access requests", err)
	}
	items, next := cut(items, size, grantPosition)
	views, err := s.named(ctx, query.Caller, items)
	if err != nil {
		return RequestPage{}, s.finish(ctx, "name access requests", err)
	}
	return RequestPage{GrantPage: GrantPage{Items: views, Next: next}, Total: total, MayDecide: true}, nil
}
