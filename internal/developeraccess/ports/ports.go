// Package ports declares what the Developer Access use cases need from outside
// the context, as interfaces over this context's own domain types.
package ports

import (
	"context"
	"slices"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/developeraccess/domain"
)

// Standing is what a principal holds in one product, as far as Developer
// Access asks. The lists name workspaces.
type Standing struct {
	Found       bool
	ProductName string
	Active      bool
	// Known is whether the principal may know that the product exists.
	Known    bool
	Owner    bool
	Security bool
	// Member are the workspaces where it holds any role; the others those
	// where it maintains, publishes, reads the contract revisions, or reads
	// what is published.
	Member     []string
	Maintainer []string
	Publisher  []string
	Material   []string
	Reader     []string
}

// Sees says whether the principal reads the assets of the workspace.
func (s Standing) Sees(workspace string) bool {
	return s.Owner || s.Security || slices.Contains(s.Member, workspace)
}

// Decides says whether it decides who uses the APIs of the workspace.
func (s Standing) Decides(workspace string) bool {
	return s.Owner || slices.Contains(s.Maintainer, workspace)
}

// DecidesSome says whether there is a workspace it decides for.
func (s Standing) DecidesSome() bool { return s.Owner || len(s.Maintainer) > 0 }

// Publishes says whether it publishes the announcements of the workspace.
func (s Standing) Publishes(workspace string) bool {
	return s.Decides(workspace) || slices.Contains(s.Publisher, workspace)
}

// ReadsRevisions says whether it reads every revision of the workspace.
func (s Standing) ReadsRevisions(workspace string) bool {
	return s.Owner || slices.Contains(s.Material, workspace)
}

// ReadsPublished says whether it reads what the APIs of the workspace
// published (AC-16).
func (s Standing) ReadsPublished(workspace string) bool {
	return s.ReadsRevisions(workspace) || slices.Contains(s.Reader, workspace)
}

type Scopes interface {
	Standing(ctx context.Context, product string, caller domain.Principal) (Standing, error)
	// Hold is Standing for one workspace, with the grants it rests on locked
	// until the transaction of ctx ends.
	Hold(ctx context.Context, product, workspace string, caller domain.Principal) (Standing, error)
}

type Asset struct {
	Found       bool
	WorkspaceID string
	Name        string
	// AcceptsGrants is whether new access to the asset is taken.
	AcceptsGrants bool
}

type Assets interface {
	Asset(ctx context.Context, product, asset string) (Asset, error)
	// Hold is Asset for a write that stands on the asset: until the
	// transaction of ctx ends it is neither retired nor removed.
	Hold(ctx context.Context, product, asset string) (Asset, error)
}

// Issuers says whether an issuer is one the deployment trusts. A principal
// under another one could never act.
type Issuers interface{ Trusted(issuer string) bool }

type Lock int

const (
	Unlocked Lock = iota
	Share
	Update
)

// Position is where a page starts: behind the item of this time and
// identifier.
type Position struct {
	At time.Time
	ID string
}

// Keyed is the idempotency key of a creation and the digest of what it asked.
type Keyed struct {
	Key     string
	Request string
}

type Consumers interface {
	// Add stores the consumer. Where its registrant used the key already it
	// stores nothing and returns what the key made and the request it was
	// made by.
	Add(context.Context, domain.Consumer, Keyed) (prior domain.Consumer, priorRequest string, err error)
	Find(context.Context, string, Lock) (domain.Consumer, bool, error)
	Change(context.Context, domain.Consumer) error
	// Held are the consumers the principal registered or owns, newest first.
	Held(context.Context, domain.Principal, *Position, int) ([]domain.Consumer, error)
	// OfProduct are the consumers that have a grant of any status on an
	// asset of the product, newest first.
	OfProduct(ctx context.Context, product string, after *Position, limit int) ([]domain.Consumer, error)
	// Products are the products the consumer has a grant in.
	Products(ctx context.Context, consumer string) ([]string, error)
}

// Grant is a grant with the consumer it is of.
type Grant struct {
	domain.Grant
	Consumer domain.Consumer
}

type GrantFilter struct {
	Status domain.GrantStatus
	// Holder keeps the grants of the consumers it holds.
	Holder *domain.Principal
}

type Grants interface {
	// Add stores the grant. False says the consumer has an open grant of the
	// asset and the environment already.
	Add(context.Context, domain.Grant) (bool, error)
	Find(ctx context.Context, product, asset, grant string, lock Lock) (Grant, bool, error)
	Change(context.Context, domain.Grant) error
	// OfAsset and Held are newest first.
	OfAsset(ctx context.Context, product, asset string, filter GrantFilter, after *Position, limit int) ([]Grant, error)
	Held(ctx context.Context, holder domain.Principal, status domain.GrantStatus, after *Position, limit int) ([]Grant, error)
	// Pending are the requests of the product that wait, oldest first, and
	// how many there are: those of the workspaces named, or all.
	Pending(ctx context.Context, product string, workspaces []string, all bool, after *Position, limit int) ([]Grant, int, error)
}

// Unread is an announcement that consumers of a principal have not
// acknowledged.
type Unread struct {
	domain.Announcement
	Consumers []ConsumerName
}

type ConsumerName struct {
	ID   string
	Name string
}

// Recipient is a consumer an announcement concerns.
type Recipient struct {
	Consumer     domain.Consumer
	Environments []domain.Environment
	// Acknowledged is nil for one that has not.
	Acknowledged *domain.Acknowledgement
}

type Announcements interface {
	// Add stores the announcement, keyed by its publisher and asset as
	// Consumers.Add is.
	Add(context.Context, domain.Announcement, Keyed) (prior domain.Announcement, priorRequest string, err error)
	Find(ctx context.Context, product, asset, announcement string, lock Lock) (domain.Announcement, bool, error)
	Withdraw(context.Context, domain.Announcement) error
	// OfAsset are newest first; with a day, those current on it.
	OfAsset(ctx context.Context, product, asset, currentOn string, after *Position, limit int) ([]domain.Announcement, error)
	// Expected says whether the consumer has an approved grant of the asset.
	Expected(ctx context.Context, asset, consumer string) (bool, error)
	// Acknowledge records the acknowledgement, or returns the one that is
	// there.
	Acknowledge(context.Context, domain.Acknowledgement) (recorded domain.Acknowledgement, added bool, err error)
	// Recipients are the consumers that have an approved grant of the asset
	// or acknowledged, newest consumer first, with how many there are and
	// how many of them acknowledged.
	Recipients(ctx context.Context, a domain.Announcement, after *Position, limit int) (items []Recipient, total, acknowledged int, err error)
	// Unread are the announcements not withdrawn that a consumer the
	// principal holds, with an approved grant, has not acknowledged: those
	// current on the day and those published since the grant was approved.
	// Newest first, with how many there are.
	Unread(ctx context.Context, holder domain.Principal, day string, after *Position, limit int) ([]Unread, int, error)
	// Awaiting are, of each announcement named, the consumers the principal
	// holds that are still to acknowledge it.
	Awaiting(ctx context.Context, holder domain.Principal, day string, announcements []string) (map[string][]ConsumerName, error)
}

type AuditEntry struct {
	Actor         domain.Principal
	ProductID     string
	ResourceType  string
	ResourceID    string
	CorrelationID string
	Action        string
	Rule          string
	Allowed       bool
}

// Event is a fact other systems are told of.
type Event struct {
	// Type is what happened, such as grant.approved.
	Type          string
	Aggregate     string
	AggregateID   string
	Version       int64
	ProductID     string
	AssetID       string
	ConsumerID    string
	At            time.Time
	CorrelationID string
}

type Events interface {
	Publish(context.Context, Event) error
}

type Transactor interface {
	WithinTransaction(context.Context, func(context.Context) error) error
}

type Clock interface{ Now() time.Time }
type Identifiers interface{ NewID() string }

// AssetUse says what Developer Access keeps of an asset.
type AssetUse interface {
	// AssetNamed says a grant or an announcement names the asset.
	AssetNamed(ctx context.Context, product, asset string) (bool, error)
}
