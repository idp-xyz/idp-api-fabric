package application

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/developeraccess/domain"
	"go.idp.xyz/idp-api-fabric/internal/developeraccess/ports"
)

var (
	ErrForbidden            = errors.New("the caller may not perform this action")
	ErrProductNotFound      = errors.New("no such product")
	ErrAssetNotFound        = errors.New("no such API asset in the visible scope")
	ErrConsumerNotFound     = errors.New("no such consumer application in the visible scope")
	ErrGrantNotFound        = errors.New("no such access grant in the visible scope")
	ErrAnnouncementNotFound = errors.New("no such announcement of the API asset")
	ErrGrantExists          = errors.New("the consumer has an open grant of the asset in the environment")
	ErrAssetRetired         = errors.New("the API asset takes no new access")
	ErrProductSuspended     = errors.New("the product is suspended")
	ErrNotExpected          = errors.New("the consumer is not one that acknowledges this announcement")
	ErrVersionMismatch      = errors.New("the object changed since it was read")
	ErrIdempotency          = errors.New("the key is already bound to another request")
	ErrIssuerNotTrusted     = errors.New("the issuer of the owner is not trusted")
	ErrRefusalNotAudited    = errors.New("a developer access refusal could not be audited")
)

const (
	ruleRegister            = "AC-70"
	ruleConsumerRead        = "AC-71"
	ruleConsumerChange      = "AC-72"
	ruleRequest             = "AC-73"
	ruleDecide              = "AC-74"
	ruleWithdrawRequest     = "AC-75"
	ruleGrantRead           = "AC-76"
	rulePublish             = "AC-77"
	ruleWithdrawNotice      = "AC-78"
	ruleNoticeRead          = "AC-79"
	ruleAcknowledge         = "AC-80"
	ruleAcknowledgementRead = "AC-81"
	rulePublishedRead       = "AC-16"
	ruleDenied              = "DENY-03"

	resourceConsumer     = "ConsumerApplication"
	resourceGrant        = "AccessGrant"
	resourceAnnouncement = "Announcement"
	resourceRelease      = "ContractRelease"

	defaultPageSize = 50
	maxPageSize     = 100
)

type Dependencies struct {
	Transactions  ports.Transactor
	Scopes        ports.Scopes
	Assets        ports.Assets
	Issuers       ports.Issuers
	Consumers     ports.Consumers
	Grants        ports.Grants
	Announcements ports.Announcements
	Releases      ports.Releases
	Audit         func(context.Context, ports.AuditEntry) error
	Events        ports.Events
	Clock         ports.Clock
	Identifiers   ports.Identifiers
}

type DeveloperAccess struct{ deps Dependencies }

func New(deps Dependencies) (*DeveloperAccess, error) {
	if deps.Transactions == nil || deps.Scopes == nil || deps.Assets == nil || deps.Issuers == nil ||
		deps.Consumers == nil || deps.Grants == nil || deps.Announcements == nil || deps.Releases == nil ||
		deps.Audit == nil || deps.Events == nil || deps.Clock == nil || deps.Identifiers == nil {
		return nil, errors.New("Developer Access requires transactions, scopes, assets, issuers, storage, releases, audit, events, a clock and identifiers")
	}
	return &DeveloperAccess{deps: deps}, nil
}

// Request is who asks.
type Request struct {
	Caller        domain.Principal
	CorrelationID string
}

// AssetRequest is who asks about which asset.
type AssetRequest struct {
	Request
	ProductID string
	AssetID   string
}

// Paging is where a page starts and how much it holds at most. A size of zero
// is the default.
type Paging struct {
	Size  int
	After *ports.Position
}

func (p Paging) size() (int, error) {
	size := p.Size
	if size == 0 {
		size = defaultPageSize
	}
	if size < 1 || size > maxPageSize ||
		p.After != nil && (p.After.At.IsZero() || !domain.ValidIdentifier(p.After.ID)) {
		return 0, domain.ErrInvalid
	}
	return size, nil
}

// cut is a page of the items read, one more than it holds, and where the
// next one starts.
func cut[T any](items []T, size int, position func(T) ports.Position) ([]T, *ports.Position) {
	if len(items) <= size {
		return items, nil
	}
	next := position(items[size-1])
	return items[:size], &next
}

func (r Request) validate() error {
	if !r.Caller.Valid() {
		return ErrForbidden
	}
	return nil
}

// refusal is a refused attempt, with the record it leaves.
type refusal struct {
	cause error
	entry ports.AuditEntry
}

func (r *refusal) Error() string { return r.cause.Error() }
func (r *refusal) Unwrap() error { return r.cause }

func (r Request) refuse(cause error, action, product, resource, id string) error {
	if !domain.ValidIdentifier(product) {
		product = ""
	}
	if !domain.ValidIdentifier(id) {
		id = ""
	}
	return &refusal{cause, ports.AuditEntry{
		Actor: r.Caller, ProductID: product, ResourceType: resource, ResourceID: id,
		CorrelationID: r.CorrelationID, Action: action, Rule: ruleDenied,
	}}
}

// finish records a refusal once any transaction has ended.
func (s *DeveloperAccess) finish(ctx context.Context, what string, err error) error {
	var refused *refusal
	if errors.As(err, &refused) {
		if audit := s.deps.Audit(ctx, refused.entry); audit != nil {
			return fmt.Errorf("%w: %w: %v", refused.cause, ErrRefusalNotAudited, audit)
		}
		return refused.cause
	}
	if err != nil {
		return fmt.Errorf("%s: %w", what, err)
	}
	return nil
}

func (s *DeveloperAccess) within(ctx context.Context, what string, work func(context.Context) error) error {
	return s.finish(ctx, what, s.deps.Transactions.WithinTransaction(ctx, work))
}

// record writes the audit record and the event of a change, in its
// transaction.
func (s *DeveloperAccess) record(ctx context.Context, request Request, action, rule, resource string, event ports.Event) error {
	if err := s.deps.Audit(ctx, ports.AuditEntry{
		Actor: request.Caller, ProductID: event.ProductID, ResourceType: resource, ResourceID: event.AggregateID,
		CorrelationID: request.CorrelationID, Action: action, Rule: rule, Allowed: true,
	}); err != nil {
		return err
	}
	event.Aggregate, event.CorrelationID = resource, request.CorrelationID
	return s.deps.Events.Publish(ctx, event)
}

// visible is an asset the caller reads and what the caller holds there, with
// the grants of the caller locked until the transaction of ctx ends.
func (s *DeveloperAccess) visible(ctx context.Context, request AssetRequest, action, resource string) (ports.Standing, ports.Asset, error) {
	var none ports.Standing
	if err := request.validate(); err != nil {
		return none, ports.Asset{}, err
	}
	if !domain.ValidIdentifier(request.ProductID) {
		return none, ports.Asset{}, ErrProductNotFound
	}
	standing, err := s.deps.Scopes.Standing(ctx, request.ProductID, request.Caller)
	if err != nil {
		return none, ports.Asset{}, err
	}
	if !standing.Found {
		return none, ports.Asset{}, ErrProductNotFound
	}
	if !standing.Known {
		return none, ports.Asset{}, request.refuse(ErrProductNotFound, action, request.ProductID, resource, "")
	}
	if !domain.ValidIdentifier(request.AssetID) {
		return none, ports.Asset{}, ErrAssetNotFound
	}
	asset, err := s.deps.Assets.Asset(ctx, request.ProductID, request.AssetID)
	if err != nil {
		return none, ports.Asset{}, err
	}
	if !asset.Found {
		return none, ports.Asset{}, ErrAssetNotFound
	}
	if standing, err = s.deps.Scopes.Hold(ctx, request.ProductID, asset.WorkspaceID, request.Caller); err != nil {
		return none, ports.Asset{}, err
	}
	if !standing.Sees(asset.WorkspaceID) {
		return none, ports.Asset{}, request.refuse(ErrAssetNotFound, action, request.ProductID, resource, "")
	}
	return standing, asset, nil
}

// hold keeps a visible asset as it is until the transaction of ctx ends, for a
// write that names it. It comes after the grants of the caller are locked, the
// order in which the Catalog takes the two.
func (s *DeveloperAccess) hold(ctx context.Context, product, asset string) (ports.Asset, error) {
	held, err := s.deps.Assets.Hold(ctx, product, asset)
	if err == nil && !held.Found {
		err = ErrAssetNotFound
	}
	return held, err
}

func (s *DeveloperAccess) now() time.Time { return s.deps.Clock.Now().UTC().Truncate(time.Microsecond) }

var idempotencyKey = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

// keyed is the key of a creation and the digest of what it asks for.
func keyed(key string, asked ...any) (ports.Keyed, error) {
	if !idempotencyKey.MatchString(key) {
		return ports.Keyed{}, domain.ErrInvalid
	}
	encoded, err := json.Marshal(asked)
	if err != nil {
		return ports.Keyed{}, err
	}
	return ports.Keyed{Key: key, Request: fmt.Sprintf("%x", sha256.Sum256(encoded))}, nil
}
