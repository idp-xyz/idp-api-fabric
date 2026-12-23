package domain

import (
	"errors"
	"time"
)

type AnnouncementKind string

const (
	Change      AnnouncementKind = "CHANGE"
	Deprecation AnnouncementKind = "DEPRECATION"
	Retirement  AnnouncementKind = "RETIREMENT"
	Maintenance AnnouncementKind = "MAINTENANCE"
)

var ErrAnnouncementWithdrawn = errors.New("the announcement was withdrawn")

// changeStays is how long a change is current after it took effect.
const changeStays = 30 * 24 * time.Hour

// Announcement tells the readers and the consumers of an API something about
// it. It does not change after it is published; it can be withdrawn.
type Announcement struct {
	ID          string
	ProductID   string
	AssetID     string
	WorkspaceID string
	Kind        AnnouncementKind
	Title       string
	Body        string
	// EffectiveOn is a date, YYYY-MM-DD, or empty.
	EffectiveOn string
	// CurrentUntil is the last date on which the announcement is current,
	// or empty for one that stays until it is withdrawn.
	CurrentUntil     string
	PublishedAt      time.Time
	PublishedBy      Principal
	WithdrawnAt      time.Time
	WithdrawnBy      Principal
	WithdrawalReason string
}

// Date is the calendar date of an instant where the announcements are read,
// China, which keeps no summer time.
func Date(at time.Time) string { return at.In(time.FixedZone("CST", 8*60*60)).Format(time.DateOnly) }

// Announce publishes an announcement. A deprecation and a retirement stay
// current until they are withdrawn, a change for thirty days after it takes
// effect, and maintenance until its day is over, or thirty days where it
// names none.
func Announce(id, productID, assetID, workspaceID string, kind AnnouncementKind, title, body, effectiveOn string, by Principal, at time.Time) (Announcement, error) {
	title, err := line(title, 120, true)
	if err != nil {
		return Announcement{}, err
	}
	if body, err = prose(body, 4000, true); err != nil {
		return Announcement{}, err
	}
	if carriesSecret(title) || carriesSecret(body) {
		return Announcement{}, ErrSecret
	}
	at = instant(at)
	var effective time.Time
	if effectiveOn != "" {
		if effective, err = time.Parse(time.DateOnly, effectiveOn); err != nil {
			return Announcement{}, ErrInvalid
		}
	}
	published, _ := time.Parse(time.DateOnly, Date(at))
	from := published
	if effective.After(from) {
		from = effective
	}
	until := ""
	switch kind {
	case Deprecation, Retirement:
	case Change:
		until = from.Add(changeStays).Format(time.DateOnly)
	case Maintenance:
		if effectiveOn == "" {
			until = published.Add(changeStays).Format(time.DateOnly)
		} else {
			until = effectiveOn
		}
	default:
		return Announcement{}, ErrInvalid
	}
	return Announcement{
		ID: id, ProductID: productID, AssetID: assetID, WorkspaceID: workspaceID, Kind: kind,
		Title: title, Body: body, EffectiveOn: effectiveOn, CurrentUntil: until, PublishedAt: at, PublishedBy: by,
	}, nil
}

// Current says whether the announcement still stands on the day of at.
func (a Announcement) Current(at time.Time) bool {
	return a.WithdrawnAt.IsZero() && (a.CurrentUntil == "" || a.CurrentUntil >= Date(at))
}

// Withdraw takes the announcement back, with the reason.
func (a Announcement) Withdraw(reason string, by Principal, at time.Time) (Announcement, error) {
	if !a.WithdrawnAt.IsZero() {
		return Announcement{}, ErrAnnouncementWithdrawn
	}
	reason, err := prose(reason, 500, false)
	if err != nil {
		return Announcement{}, err
	}
	if reason == "" {
		return Announcement{}, ErrReasonRequired
	}
	if carriesSecret(reason) {
		return Announcement{}, ErrSecret
	}
	a.WithdrawnAt, a.WithdrawnBy, a.WithdrawalReason = instant(at), by, reason
	return a, nil
}

// Acknowledgement is that somebody who holds a consumer has read an
// announcement for it.
type Acknowledgement struct {
	AnnouncementID string
	ConsumerID     string
	At             time.Time
	By             Principal
}
