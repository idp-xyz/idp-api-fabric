package application

import (
	"context"

	"go.idp.xyz/idp-api-fabric/internal/developeraccess/domain"
	"go.idp.xyz/idp-api-fabric/internal/developeraccess/ports"
)

// ConsumerView is a consumer as the caller reads it.
type ConsumerView struct {
	domain.Consumer
	MayEdit bool
}

func viewOf(caller domain.Principal, consumer domain.Consumer) ConsumerView {
	return ConsumerView{Consumer: consumer, MayEdit: consumer.HeldBy(caller)}
}

type ConsumerPage struct {
	Items []ConsumerView
	Next  *ports.Position
}

type RegisterConsumer struct {
	Request
	Key     string
	Details domain.ConsumerDetails
}

// RegisterConsumer registers an application. Anybody who is signed in may:
// it gives nothing until somebody who decides for an API approves its access.
func (s *DeveloperAccess) RegisterConsumer(ctx context.Context, command RegisterConsumer) (ConsumerView, error) {
	if err := command.validate(); err != nil {
		return ConsumerView{}, err
	}
	key, err := keyed(command.Key, command.Details)
	if err != nil {
		return ConsumerView{}, err
	}
	consumer, err := domain.RegisterConsumer(s.deps.Identifiers.NewID(), command.Details, command.Caller, s.now())
	if err != nil {
		return ConsumerView{}, err
	}
	if !s.deps.Issuers.Trusted(consumer.Owner.Issuer) {
		return ConsumerView{}, ErrIssuerNotTrusted
	}
	err = s.within(ctx, "register a consumer application", func(tx context.Context) error {
		prior, asked, err := s.deps.Consumers.Add(tx, consumer, key)
		if err != nil {
			return err
		}
		if asked != "" {
			if asked != key.Request {
				return ErrIdempotency
			}
			consumer = prior
			return nil
		}
		return s.record(tx, command.Request, "consumer.register", ruleRegister, resourceConsumer, ports.Event{
			Type: "consumer.registered", AggregateID: consumer.ID, Version: consumer.Version,
			ConsumerID: consumer.ID, At: consumer.CreatedAt,
		})
	})
	if err != nil {
		return ConsumerView{}, err
	}
	return viewOf(command.Caller, consumer), nil
}

// seesConsumer says whether the caller reads the consumer: it registered or
// owns it, or decides for APIs of a product the consumer has a grant in.
func (s *DeveloperAccess) seesConsumer(ctx context.Context, caller domain.Principal, consumer domain.Consumer) (bool, error) {
	if consumer.HeldBy(caller) {
		return true, nil
	}
	products, err := s.deps.Consumers.Products(ctx, consumer.ID)
	if err != nil {
		return false, err
	}
	for _, product := range products {
		standing, err := s.deps.Scopes.Standing(ctx, product, caller)
		if err != nil {
			return false, err
		}
		if standing.DecidesSome() {
			return true, nil
		}
	}
	return false, nil
}

// consumer is a consumer the caller reads.
func (s *DeveloperAccess) consumer(ctx context.Context, request Request, id string, lock ports.Lock, action string) (domain.Consumer, error) {
	if !domain.ValidIdentifier(id) {
		return domain.Consumer{}, ErrConsumerNotFound
	}
	consumer, found, err := s.deps.Consumers.Find(ctx, id, lock)
	if err != nil {
		return domain.Consumer{}, err
	}
	if !found {
		return domain.Consumer{}, ErrConsumerNotFound
	}
	sees, err := s.seesConsumer(ctx, request.Caller, consumer)
	if err != nil {
		return domain.Consumer{}, err
	}
	if !sees {
		return domain.Consumer{}, request.refuse(ErrConsumerNotFound, action, "", resourceConsumer, id)
	}
	return consumer, nil
}

type GetConsumer struct {
	Request
	ConsumerID string
}

func (s *DeveloperAccess) GetConsumer(ctx context.Context, query GetConsumer) (ConsumerView, error) {
	if err := query.validate(); err != nil {
		return ConsumerView{}, err
	}
	consumer, err := s.consumer(ctx, query.Request, query.ConsumerID, ports.Unlocked, "consumer.read")
	if err != nil {
		return ConsumerView{}, s.finish(ctx, "read a consumer application", err)
	}
	return viewOf(query.Caller, consumer), nil
}

type ChangeConsumer struct {
	Request
	ConsumerID string
	Version    int64
	Details    domain.ConsumerDetails
}

// ChangeConsumer replaces what is said of an application. Whoever registered
// it and its owner may.
func (s *DeveloperAccess) ChangeConsumer(ctx context.Context, command ChangeConsumer) (ConsumerView, error) {
	if err := command.validate(); err != nil {
		return ConsumerView{}, err
	}
	var changed domain.Consumer
	err := s.within(ctx, "change a consumer application", func(tx context.Context) error {
		consumer, err := s.consumer(tx, command.Request, command.ConsumerID, ports.Update, "consumer.change")
		if err != nil {
			return err
		}
		if !consumer.HeldBy(command.Caller) {
			return command.refuse(ErrForbidden, "consumer.change", "", resourceConsumer, consumer.ID)
		}
		if consumer.Version != command.Version {
			return ErrVersionMismatch
		}
		if changed, err = consumer.Change(command.Details, command.Caller, s.now()); err != nil {
			return err
		}
		if changed == consumer {
			return nil
		}
		if changed.Owner != consumer.Owner && !s.deps.Issuers.Trusted(changed.Owner.Issuer) {
			return ErrIssuerNotTrusted
		}
		if err := s.deps.Consumers.Change(tx, changed); err != nil {
			return err
		}
		return s.record(tx, command.Request, "consumer.change", ruleConsumerChange, resourceConsumer, ports.Event{
			Type: "consumer.changed", AggregateID: changed.ID, Version: changed.Version,
			ConsumerID: changed.ID, At: changed.UpdatedAt,
		})
	})
	if err != nil {
		return ConsumerView{}, err
	}
	return viewOf(command.Caller, changed), nil
}

type ListConsumers struct {
	Request
	Paging
	// ProductID lists the consumers that have a grant in the product, for
	// whoever decides for APIs of it. Empty lists the caller's own.
	ProductID string
}

func (s *DeveloperAccess) ListConsumers(ctx context.Context, query ListConsumers) (ConsumerPage, error) {
	if err := query.validate(); err != nil {
		return ConsumerPage{}, err
	}
	size, err := query.size()
	if err != nil {
		return ConsumerPage{}, err
	}
	var items []domain.Consumer
	if query.ProductID == "" {
		items, err = s.deps.Consumers.Held(ctx, query.Caller, query.After, size+1)
	} else {
		items, err = s.consumersOf(ctx, query, size+1)
	}
	if err != nil {
		return ConsumerPage{}, s.finish(ctx, "list consumer applications", err)
	}
	items, next := cut(items, size, func(c domain.Consumer) ports.Position { return ports.Position{At: c.CreatedAt, ID: c.ID} })
	page := ConsumerPage{Items: make([]ConsumerView, 0, len(items)), Next: next}
	for _, item := range items {
		page.Items = append(page.Items, viewOf(query.Caller, item))
	}
	return page, nil
}

func (s *DeveloperAccess) consumersOf(ctx context.Context, query ListConsumers, limit int) ([]domain.Consumer, error) {
	if !domain.ValidIdentifier(query.ProductID) {
		return nil, ErrProductNotFound
	}
	standing, err := s.deps.Scopes.Standing(ctx, query.ProductID, query.Caller)
	if err != nil {
		return nil, err
	}
	if !standing.Found {
		return nil, ErrProductNotFound
	}
	if !standing.Known {
		return nil, query.refuse(ErrProductNotFound, "consumer.list", query.ProductID, resourceConsumer, "")
	}
	if !standing.DecidesSome() {
		return nil, query.refuse(ErrForbidden, "consumer.list", query.ProductID, resourceConsumer, "")
	}
	return s.deps.Consumers.OfProduct(ctx, query.ProductID, query.After, limit)
}
