package application

import (
	"context"
	"errors"
	"math"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

// Placement is the slot of an asset on a target with what its last operation
// was made by. Paused, Summary and Routes are of a gateway route target.
type Placement struct {
	Kind domain.TargetKind
	domain.SlotView
	ChangedAt time.Time
	ChangedBy domain.Principal
	Paused    domain.PauseReason
	Summary   domain.RouteSummary
	Routes    []domain.RouteView
	// Ingress is of a placement on an ingress target.
	Ingress *IngressPlacement
}

// IngressPlacement is what an ingress target keeps of the backend an asset is
// bound to.
type IngressPlacement struct {
	BackendKey        string
	Latest            *domain.Submission
	Action            domain.Action
	InEffectReleaseID string
	Serving           *domain.IngressServing
	// InEffectOperations is nil where it cannot be known.
	InEffectOperations *int
}

// Board is what each destination of a product serves of some assets.
// Targets are the portal targets of the product and Gateways the gateway
// route targets of the assets the caller reads the slots of. Placements has
// an entry for each asset asked about whose slots the caller reads.
type Board struct {
	Targets  []domain.Target
	Gateways []domain.GatewayTarget
	// Ingresses are every ingress target of the product, their backends
	// naming only the assets the caller reads the slots of.
	Ingresses  []domain.IngressTarget
	Placements map[string][]Placement
	// Blocks are what access blocks stop of each asset that has Placements,
	// whether it has a slot there or not.
	Blocks map[string][]ports.BlockedScope
}

// readable are the assets of the product whose slots the caller reads, as
// ListSlots decides it. A caller that reads none has none, and is not
// refused: what asks has a list of its own that it may read.
func (s *Publication) readable(ctx context.Context, request domain.Request) (map[string]bool, error) {
	assets, err := s.deps.Authority.ReadableAssets(ctx, request)
	if errors.Is(err, ErrForbidden) {
		err = nil
	}
	reads := make(map[string]bool, len(assets))
	for _, asset := range assets {
		reads[asset.AssetID] = true
	}
	return reads, err
}

// Board reads the slots of the assets as GetSlot and GetGatewaySlot read one,
// with a number of statements that does not grow with the assets. Like
// ListSlots it holds no target.
func (s *Publication) Board(ctx context.Context, request domain.Request, assets []string) (Board, error) {
	var board Board
	err := s.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		reads, err := s.readable(tx, request)
		if err != nil {
			return err
		}
		board = Board{Placements: map[string][]Placement{}, Blocks: map[string][]ports.BlockedScope{}}
		asked := make([]string, 0, len(assets))
		for _, asset := range assets {
			if reads[asset] {
				asked = append(asked, asset)
				board.Placements[asset] = []Placement{}
			}
		}
		if board.Targets, err = s.deps.Store.Targets(tx, request.ProductID, nil, math.MaxInt32); err != nil {
			return err
		}
		if s.gatewayReady() == nil {
			gateways, err := s.deps.Gateway.GatewayTargets(tx, request.ProductID, nil, math.MaxInt32)
			if err != nil {
				return err
			}
			for _, gateway := range gateways {
				if reads[gateway.AssetID] {
					board.Gateways = append(board.Gateways, gateway)
				}
			}
			if board.Ingresses, err = s.deps.Gateway.IngressTargets(tx, request.ProductID, nil, math.MaxInt32); err != nil {
				return err
			}
			for _, ingress := range board.Ingresses {
				for i := range ingress.Backends {
					if !reads[ingress.Backends[i].AssetID] {
						ingress.Backends[i].AssetID, ingress.Backends[i].Serving = "", nil
					}
				}
			}
		}
		scopes, err := s.deps.Store.BlockedScopes(tx, request.ProductID, asked)
		if err != nil {
			return err
		}
		// A block of a whole target of the gateway covers any asset, and the
		// target is a destination of those bound to it: to the others it is
		// not named.
		routedTo := make(map[string]string, len(board.Gateways))
		for _, gateway := range board.Gateways {
			routedTo[gateway.ID] = gateway.AssetID
		}
		bound := map[[2]string]bool{}
		for _, ingress := range board.Ingresses {
			for _, backend := range ingress.Backends {
				bound[[2]string{ingress.ID, backend.AssetID}] = true
			}
		}
		portals := make(map[string]bool, len(board.Targets))
		for _, target := range board.Targets {
			portals[target.ID] = true
		}
		for _, scope := range scopes {
			if portals[scope.TargetID] || routedTo[scope.TargetID] == scope.AssetID || bound[[2]string{scope.TargetID, scope.AssetID}] {
				board.Blocks[scope.AssetID] = append(board.Blocks[scope.AssetID], scope)
			}
		}
		return s.place(tx, request, asked, &board)
	})
	return board, err
}

func (s *Publication) place(ctx context.Context, request domain.Request, assets []string, board *Board) error {
	targets := make([]string, 0, len(board.Targets)+len(board.Gateways))
	for _, target := range board.Targets {
		targets = append(targets, target.ID)
	}
	for _, gateway := range board.Gateways {
		targets = append(targets, gateway.ID)
	}
	for _, ingress := range board.Ingresses {
		targets = append(targets, ingress.ID)
	}
	changed, err := s.deps.Store.ChangedSlots(ctx, targets, assets)
	if err != nil {
		return err
	}
	slots := make(map[[2]string]ports.ChangedSlot, len(changed))
	for _, slot := range changed {
		slots[[2]string{slot.Slot.TargetID, slot.Slot.AssetID}] = slot
	}

	// The placements in the order of the destinations.
	type place struct {
		asset     string
		placement Placement
		gateway   *domain.GatewayTarget
		ingress   *domain.IngressTarget
	}
	var places []place
	routed := map[string]domain.GatewayTarget{}
	add := func(kind domain.TargetKind, target, asset string, gateway *domain.GatewayTarget) {
		if _, read := board.Placements[asset]; !read {
			return
		}
		slot, found := slots[[2]string{target, asset}]
		// A portal target without a slot has no placement; a gateway route
		// target is listed for its asset from the start.
		if !found && gateway == nil {
			return
		}
		if !found {
			slot.Slot = domain.Slot{ProductID: request.ProductID, TargetID: target, AssetID: asset}
		}
		if gateway != nil && slot.Slot.ID != "" {
			routed[slot.Slot.ID] = *gateway
		}
		places = append(places, place{asset: asset, gateway: gateway, placement: Placement{
			Kind: kind, SlotView: domain.SlotView{Slot: slot.Slot}, ChangedAt: slot.ChangedAt, ChangedBy: slot.ChangedBy,
		}})
	}
	for _, target := range board.Targets {
		for _, asset := range assets {
			add(domain.KindPortal, target.ID, asset, nil)
		}
	}
	for i := range board.Gateways {
		add(domain.KindGatewayRoute, board.Gateways[i].ID, board.Gateways[i].AssetID, &board.Gateways[i])
	}
	// An ingress target is listed for every asset bound to it, from the start.
	var ingressSlots []string
	for i := range board.Ingresses {
		ingress := &board.Ingresses[i]
		for _, backend := range ingress.Backends {
			if _, read := board.Placements[backend.AssetID]; !read {
				continue
			}
			slot, found := slots[[2]string{ingress.ID, backend.AssetID}]
			if !found {
				slot.Slot = domain.Slot{ProductID: request.ProductID, TargetID: ingress.ID, AssetID: backend.AssetID}
			} else {
				ingressSlots = append(ingressSlots, slot.Slot.ID)
			}
			places = append(places, place{asset: backend.AssetID, ingress: ingress, placement: Placement{
				Kind: domain.KindGatewayIngress, SlotView: domain.SlotView{Slot: slot.Slot}, ChangedAt: slot.ChangedAt,
				ChangedBy: slot.ChangedBy, Ingress: &IngressPlacement{BackendKey: backend.Key, Serving: backend.Served()},
			}})
		}
	}

	refs := make([]ports.SlotRef, 0, len(places))
	for _, p := range places {
		refs = append(refs, ports.SlotRef{TargetID: p.placement.TargetID, AssetID: p.asset, ReleaseID: p.placement.ActiveReleaseID})
	}
	blocked, err := s.deps.Store.Blocked(ctx, request.ProductID, refs)
	if err != nil {
		return err
	}
	var views map[string][]domain.RouteView
	if len(routed) > 0 {
		if views, err = s.deps.Gateway.SlotRouteViews(ctx, routed); err != nil {
			return err
		}
	}
	var queued map[string]ports.IngressSlot
	if len(ingressSlots) > 0 {
		if queued, err = s.deps.Gateway.IngressSlots(ctx, ingressSlots); err != nil {
			return err
		}
	}
	for i, p := range places {
		p.placement.Blocked = blocked[i]
		if p.ingress != nil {
			on := queued[p.placement.ID]
			of := p.placement.Ingress
			of.Latest, of.Action, of.InEffectReleaseID = on.Latest, on.Action, on.InEffectReleaseID
			backend, _ := p.ingress.BoundTo(p.asset)
			of.InEffectOperations = backend.InEffectOperations(on.InEffect)
			p.placement.Paused = p.ingress.State.Pause
			p.placement.Summary = domain.SummarizeIngress(p.placement.Slot, p.placement.Paused, of.Latest, of.InEffectReleaseID)
		}
		if p.gateway != nil {
			p.placement.Routes = views[p.placement.ID]
			if p.placement.ID == "" {
				for _, route := range p.gateway.Configuration.Routes {
					p.placement.Routes = append(p.placement.Routes, domain.RouteView{Route: route})
				}
			}
			p.placement.Paused = p.gateway.State.Pause
			p.placement.Summary = domain.Summarize(p.placement.Slot, p.placement.Paused, p.placement.Routes)
		}
		board.Placements[p.asset] = append(board.Placements[p.asset], p.placement)
	}
	return nil
}

// Facts are the slot operations and the failed routes of the assets whose
// slots the caller reads, behind the position and newest first, at most limit
// of each. Either is left out where it is not asked for. A failed route has
// nobody who performed it: whoever filters by one asks for no routes.
func (s *Publication) Facts(ctx context.Context, request domain.Request, assets []string, operations, routes bool,
	filter ports.FactFilter, before *ports.FactPosition, limit int) ([]ports.OperationFact, []ports.FailedRoute, error) {
	var changed []ports.OperationFact
	var failed []ports.FailedRoute
	err := s.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		reads, err := s.readable(tx, request)
		if err != nil {
			return err
		}
		asked := make([]string, 0, len(assets))
		for _, asset := range assets {
			if reads[asset] {
				asked = append(asked, asset)
			}
		}
		if operations {
			if changed, err = s.deps.Store.OperationFacts(tx, request.ProductID, asked, filter, before, limit); err != nil {
				return err
			}
		}
		if routes && s.gatewayReady() == nil {
			failed, err = s.deps.Gateway.FailedRoutes(tx, request.ProductID, asked, filter.Since, filter.Until, before, limit)
		}
		return err
	})
	return changed, failed, err
}
