package application

import (
	"context"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/developeraccess/domain"
	"go.idp.xyz/idp-api-fabric/internal/developeraccess/ports"
)

// AnnouncementView is an announcement as the caller reads it.
type AnnouncementView struct {
	domain.Announcement
	Current bool
	// Awaiting are the consumers the caller holds that are still to
	// acknowledge it.
	Awaiting []ports.ConsumerName
}

type AnnouncementPage struct {
	Items      []AnnouncementView
	Next       *ports.Position
	MayPublish bool
}

type PublishAnnouncement struct {
	AssetRequest
	Key         string
	Kind        domain.AnnouncementKind
	Title       string
	Body        string
	EffectiveOn string
}

// Announce publishes an announcement of an API. Its maintainers and
// publishers and the owners of the product may.
func (s *DeveloperAccess) Announce(ctx context.Context, command PublishAnnouncement) (AnnouncementView, error) {
	const action = "announcement.publish"
	key, err := keyed(command.Key, command.Kind, command.Title, command.Body, command.EffectiveOn)
	if err != nil {
		return AnnouncementView{}, err
	}
	var published domain.Announcement
	err = s.within(ctx, "publish an announcement", func(tx context.Context) error {
		standing, asset, err := s.visible(tx, command.AssetRequest, action, resourceAnnouncement)
		if err != nil {
			return err
		}
		if !standing.Publishes(asset.WorkspaceID) {
			return command.refuse(ErrForbidden, action, command.ProductID, resourceAnnouncement, "")
		}
		if !standing.Active {
			return ErrProductSuspended
		}
		// A retired API is still announced about; it is only not removed
		// meanwhile.
		if asset, err = s.hold(tx, command.ProductID, command.AssetID); err != nil {
			return err
		}
		announcement, err := domain.Announce(s.deps.Identifiers.NewID(), command.ProductID, command.AssetID, asset.WorkspaceID,
			command.Kind, command.Title, command.Body, command.EffectiveOn, command.Caller, s.now())
		if err != nil {
			return err
		}
		prior, asked, err := s.deps.Announcements.Add(tx, announcement, key)
		if err != nil {
			return err
		}
		if asked != "" {
			if asked != key.Request {
				return ErrIdempotency
			}
			published = prior
			return nil
		}
		published = announcement
		return s.record(tx, command.Request, action, rulePublish, resourceAnnouncement,
			announcementEvent("announcement.published", published, 1, published.PublishedAt))
	})
	if err != nil {
		return AnnouncementView{}, err
	}
	return AnnouncementView{Announcement: published, Current: published.Current(s.now()), Awaiting: []ports.ConsumerName{}}, nil
}

func announcementEvent(event string, a domain.Announcement, version int64, at time.Time) ports.Event {
	return ports.Event{Type: event, AggregateID: a.ID, Version: version, ProductID: a.ProductID, AssetID: a.AssetID, At: at}
}

type ListAnnouncements struct {
	AssetRequest
	Paging
	// Current keeps the announcements that still stand.
	Current bool
}

// ListAnnouncements lists the announcements of an API, newest first, to
// whoever reads the API.
func (s *DeveloperAccess) ListAnnouncements(ctx context.Context, query ListAnnouncements) (AnnouncementPage, error) {
	size, err := query.size()
	if err != nil {
		return AnnouncementPage{}, err
	}
	var page AnnouncementPage
	err = s.within(ctx, "list the announcements of an API", func(tx context.Context) error {
		standing, asset, err := s.visible(tx, query.AssetRequest, "announcement.list", resourceAnnouncement)
		if err != nil {
			return err
		}
		now := s.now()
		day := ""
		if query.Current {
			day = domain.Date(now)
		}
		items, err := s.deps.Announcements.OfAsset(tx, query.ProductID, query.AssetID, day, query.After, size+1)
		if err != nil {
			return err
		}
		items, next := cut(items, size, announcementPosition)
		ids := make([]string, 0, len(items))
		for _, item := range items {
			ids = append(ids, item.ID)
		}
		awaiting, err := s.deps.Announcements.Awaiting(tx, query.Caller, domain.Date(now), ids)
		if err != nil {
			return err
		}
		page = AnnouncementPage{Items: make([]AnnouncementView, 0, len(items)), Next: next, MayPublish: standing.Publishes(asset.WorkspaceID)}
		for _, item := range items {
			page.Items = append(page.Items, AnnouncementView{
				Announcement: item, Current: item.Current(now), Awaiting: append([]ports.ConsumerName{}, awaiting[item.ID]...),
			})
		}
		return nil
	})
	return page, err
}

func announcementPosition(a domain.Announcement) ports.Position {
	return ports.Position{At: a.PublishedAt, ID: a.ID}
}

type OfAnnouncement struct {
	AssetRequest
	AnnouncementID string
}

func (s *DeveloperAccess) announcement(ctx context.Context, query OfAnnouncement, lock ports.Lock) (domain.Announcement, error) {
	if !domain.ValidIdentifier(query.ProductID) || !domain.ValidIdentifier(query.AssetID) || !domain.ValidIdentifier(query.AnnouncementID) {
		return domain.Announcement{}, ErrAnnouncementNotFound
	}
	announcement, found, err := s.deps.Announcements.Find(ctx, query.ProductID, query.AssetID, query.AnnouncementID, lock)
	if err == nil && !found {
		err = ErrAnnouncementNotFound
	}
	return announcement, err
}

type WithdrawAnnouncement struct {
	OfAnnouncement
	Reason string
}

// WithdrawAnnouncement takes an announcement back. Whoever may publish one of
// the asset may.
func (s *DeveloperAccess) WithdrawAnnouncement(ctx context.Context, command WithdrawAnnouncement) (AnnouncementView, error) {
	const action = "announcement.withdraw"
	var withdrawn domain.Announcement
	err := s.within(ctx, "withdraw an announcement", func(tx context.Context) error {
		standing, asset, err := s.visible(tx, command.AssetRequest, action, resourceAnnouncement)
		if err != nil {
			return err
		}
		if !standing.Publishes(asset.WorkspaceID) {
			return command.refuse(ErrForbidden, action, command.ProductID, resourceAnnouncement, command.AnnouncementID)
		}
		announcement, err := s.announcement(tx, command.OfAnnouncement, ports.Update)
		if err != nil {
			return err
		}
		if withdrawn, err = announcement.Withdraw(command.Reason, command.Caller, s.now()); err != nil {
			return err
		}
		if err := s.deps.Announcements.Withdraw(tx, withdrawn); err != nil {
			return err
		}
		return s.record(tx, command.Request, action, ruleWithdrawNotice, resourceAnnouncement,
			announcementEvent("announcement.withdrawn", withdrawn, 2, withdrawn.WithdrawnAt))
	})
	if err != nil {
		return AnnouncementView{}, err
	}
	return AnnouncementView{Announcement: withdrawn, Awaiting: []ports.ConsumerName{}}, nil
}

type Acknowledge struct {
	OfAnnouncement
	ConsumerID string
}

// Acknowledge records that whoever holds a consumer has read an announcement
// for it. Doing it again returns what was recorded. It asks no grant in the
// product: a use that a maintainer recorded may belong to somebody who reads
// nothing there, and is told all the same.
func (s *DeveloperAccess) Acknowledge(ctx context.Context, command Acknowledge) (domain.Acknowledgement, error) {
	const action = "announcement.acknowledge"
	var recorded domain.Acknowledgement
	if err := command.validate(); err != nil {
		return recorded, err
	}
	err := s.within(ctx, "acknowledge an announcement", func(tx context.Context) error {
		if !domain.ValidIdentifier(command.ConsumerID) {
			return ErrConsumerNotFound
		}
		consumer, found, err := s.deps.Consumers.Find(tx, command.ConsumerID, ports.Share)
		if err != nil {
			return err
		}
		if !found {
			return ErrConsumerNotFound
		}
		if !consumer.HeldBy(command.Caller) {
			return command.refuse(ErrConsumerNotFound, action, command.ProductID, resourceConsumer, consumer.ID)
		}
		announcement, err := s.announcement(tx, command.OfAnnouncement, ports.Share)
		if err != nil {
			return err
		}
		expected, err := s.deps.Announcements.Expected(tx, announcement.AssetID, consumer.ID)
		if err != nil {
			return err
		}
		if !expected {
			// Whoever does not read the API is not told that there is such
			// an announcement.
			standing, err := s.deps.Scopes.Standing(tx, command.ProductID, command.Caller)
			if err != nil {
				return err
			}
			if !standing.Sees(announcement.WorkspaceID) {
				return command.refuse(ErrAnnouncementNotFound, action, command.ProductID, resourceAnnouncement, announcement.ID)
			}
			return ErrNotExpected
		}
		if !announcement.WithdrawnAt.IsZero() {
			return domain.ErrAnnouncementWithdrawn
		}
		var added bool
		recorded, added, err = s.deps.Announcements.Acknowledge(tx, domain.Acknowledgement{
			AnnouncementID: announcement.ID, ConsumerID: consumer.ID, At: s.now(), By: command.Caller,
		})
		if err != nil || !added {
			return err
		}
		event := announcementEvent("announcement.acknowledged", announcement, 1, recorded.At)
		event.ConsumerID = consumer.ID
		return s.record(tx, command.Request, action, ruleAcknowledge, resourceAnnouncement, event)
	})
	if err != nil {
		return domain.Acknowledgement{}, err
	}
	return recorded, nil
}

type RecipientPage struct {
	Items        []ports.Recipient
	Next         *ports.Position
	Total        int
	Acknowledged int
}

type ListRecipients struct {
	OfAnnouncement
	Paging
}

// ListRecipients lists whom an announcement concerns and who acknowledged it,
// to whoever may publish one of the asset.
func (s *DeveloperAccess) ListRecipients(ctx context.Context, query ListRecipients) (RecipientPage, error) {
	const action = "announcement.recipients"
	size, err := query.size()
	if err != nil {
		return RecipientPage{}, err
	}
	var page RecipientPage
	err = s.within(ctx, "list the recipients of an announcement", func(tx context.Context) error {
		standing, asset, err := s.visible(tx, query.AssetRequest, action, resourceAnnouncement)
		if err != nil {
			return err
		}
		if !standing.Publishes(asset.WorkspaceID) {
			return query.refuse(ErrForbidden, action, query.ProductID, resourceAnnouncement, query.AnnouncementID)
		}
		announcement, err := s.announcement(tx, query.OfAnnouncement, ports.Unlocked)
		if err != nil {
			return err
		}
		items, total, acknowledged, err := s.deps.Announcements.Recipients(tx, announcement, query.After, size+1)
		if err != nil {
			return err
		}
		items, next := cut(items, size, func(r ports.Recipient) ports.Position {
			return ports.Position{At: r.Consumer.CreatedAt, ID: r.Consumer.ID}
		})
		page = RecipientPage{Items: items, Next: next, Total: total, Acknowledged: acknowledged}
		return nil
	})
	return page, err
}

type UnreadView struct {
	ports.Unread
	Current     bool
	AssetName   string
	ProductName string
}

type UnreadPage struct {
	Items []UnreadView
	Next  *ports.Position
	Total int
}

type ListUnread struct {
	Request
	Paging
}

// ListUnread lists the announcements the consumers the caller holds are still
// to acknowledge, in every product.
func (s *DeveloperAccess) ListUnread(ctx context.Context, query ListUnread) (UnreadPage, error) {
	if err := query.validate(); err != nil {
		return UnreadPage{}, err
	}
	size, err := query.size()
	if err != nil {
		return UnreadPage{}, err
	}
	now := s.now()
	items, total, err := s.deps.Announcements.Unread(ctx, query.Caller, domain.Date(now), query.After, size+1)
	if err != nil {
		return UnreadPage{}, s.finish(ctx, "list unread announcements", err)
	}
	items, next := cut(items, size, func(u ports.Unread) ports.Position { return announcementPosition(u.Announcement) })
	page := UnreadPage{Items: make([]UnreadView, 0, len(items)), Next: next, Total: total}
	products, assets := map[string]string{}, map[string]string{}
	for _, item := range items {
		if _, read := products[item.ProductID]; !read {
			standing, err := s.deps.Scopes.Standing(ctx, item.ProductID, query.Caller)
			if err != nil {
				return UnreadPage{}, s.finish(ctx, "name a product", err)
			}
			products[item.ProductID] = standing.ProductName
		}
		if _, read := assets[item.AssetID]; !read {
			asset, err := s.deps.Assets.Asset(ctx, item.ProductID, item.AssetID)
			if err != nil {
				return UnreadPage{}, s.finish(ctx, "name an API asset", err)
			}
			assets[item.AssetID] = asset.Name
		}
		page.Items = append(page.Items, UnreadView{
			Unread: item, Current: item.Current(now), AssetName: assets[item.AssetID], ProductName: products[item.ProductID],
		})
	}
	return page, nil
}
