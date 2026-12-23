package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	bentopostgres "go.idp.xyz/idp-bento-go/postgres"

	"go.idp.xyz/idp-api-fabric/internal/developeraccess/domain"
	"go.idp.xyz/idp-api-fabric/internal/developeraccess/ports"
)

type Consumers struct{ database *bentopostgres.DB }

func NewConsumers(database *bentopostgres.DB) *Consumers { return &Consumers{database: database} }

const consumerColumns = `c.consumer_id, c.name, c.owner_issuer, c.owner_subject, c.contact, c.description, c.client_id,
    c.aggregate_version, c.created_at, c.created_by_issuer, c.created_by_subject, c.updated_at, c.updated_by_issuer, c.updated_by_subject`

// consumerFields are where the columns of consumerColumns are scanned to.
func consumerFields(c *domain.Consumer) []any {
	return []any{&c.ID, &c.Name, &c.Owner.Issuer, &c.Owner.Subject, &c.Contact, &c.Description, &c.ClientID,
		&c.Version, &c.CreatedAt, &c.CreatedBy.Issuer, &c.CreatedBy.Subject, &c.UpdatedAt, &c.UpdatedBy.Issuer, &c.UpdatedBy.Subject}
}

func scanConsumer(row pgx.CollectableRow) (domain.Consumer, error) {
	var c domain.Consumer
	err := row.Scan(consumerFields(&c)...)
	c.CreatedAt, c.UpdatedAt = c.CreatedAt.UTC(), c.UpdatedAt.UTC()
	return c, err
}

const selectConsumer = `SELECT ` + consumerColumns + ` FROM developeraccess.consumer_application c `

func (s *Consumers) Add(ctx context.Context, c domain.Consumer, keyed ports.Keyed) (domain.Consumer, string, error) {
	written, err := write(ctx, s.database, "a consumer application", `
INSERT INTO developeraccess.consumer_application (
    consumer_id, name, owner_issuer, owner_subject, contact, description, client_id, aggregate_version,
    created_at, created_by_issuer, created_by_subject, updated_at, updated_by_issuer, updated_by_subject,
    idempotency_key, request_digest
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
ON CONFLICT (created_by_issuer, created_by_subject, idempotency_key) DO NOTHING`,
		c.ID, c.Name, c.Owner.Issuer, c.Owner.Subject, c.Contact, c.Description, c.ClientID, c.Version,
		c.CreatedAt, c.CreatedBy.Issuer, c.CreatedBy.Subject, c.UpdatedAt, c.UpdatedBy.Issuer, c.UpdatedBy.Subject,
		keyed.Key, keyed.Request)
	if err != nil || written == 1 {
		return domain.Consumer{}, "", err
	}
	var prior domain.Consumer
	var asked string
	_, found, err := one(ctx, s.database, "the consumer application of a key", func(row pgx.CollectableRow) (struct{}, error) {
		err := row.Scan(append(consumerFields(&prior), &asked)...)
		prior.CreatedAt, prior.UpdatedAt = prior.CreatedAt.UTC(), prior.UpdatedAt.UTC()
		return struct{}{}, err
	}, `SELECT `+consumerColumns+`, c.request_digest FROM developeraccess.consumer_application c
WHERE c.created_by_issuer = $1 AND c.created_by_subject = $2 AND c.idempotency_key = $3`,
		c.CreatedBy.Issuer, c.CreatedBy.Subject, keyed.Key)
	if err == nil && !found {
		err = errors.New("the consumer application of the key is not there")
	}
	return prior, asked, err
}

func (s *Consumers) Find(ctx context.Context, id string, lock ports.Lock) (domain.Consumer, bool, error) {
	return one(ctx, s.database, "a consumer application", scanConsumer,
		selectConsumer+`WHERE c.consumer_id = $1`+lockClause(lock), id)
}

func (s *Consumers) Change(ctx context.Context, c domain.Consumer) error {
	return writeOne(ctx, s.database, "the consumer application", `
UPDATE developeraccess.consumer_application
SET name = $2, owner_issuer = $3, owner_subject = $4, contact = $5, description = $6, client_id = $7,
    aggregate_version = $8, updated_at = $9, updated_by_issuer = $10, updated_by_subject = $11
WHERE consumer_id = $1 AND aggregate_version = $8 - 1`,
		c.ID, c.Name, c.Owner.Issuer, c.Owner.Subject, c.Contact, c.Description, c.ClientID,
		c.Version, c.UpdatedAt, c.UpdatedBy.Issuer, c.UpdatedBy.Subject)
}

// behind is the condition of a page of consumers, newest first.
const behindConsumer = `($3::timestamptz IS NULL OR (c.created_at, c.consumer_id) < ($3, $4::uuid))
ORDER BY c.created_at DESC, c.consumer_id DESC LIMIT $5`

func (s *Consumers) Held(ctx context.Context, holder domain.Principal, after *ports.Position, limit int) ([]domain.Consumer, error) {
	at, id := position(after)
	return query(ctx, s.database, "consumer applications", scanConsumer, selectConsumer+`
WHERE (c.created_by_issuer = $1 AND c.created_by_subject = $2 OR c.owner_issuer = $1 AND c.owner_subject = $2)
  AND `+behindConsumer, holder.Issuer, holder.Subject, at, id, limit)
}

func (s *Consumers) OfProduct(ctx context.Context, product string, after *ports.Position, limit int) ([]domain.Consumer, error) {
	at, id := position(after)
	return query(ctx, s.database, "consumer applications", scanConsumer, selectConsumer+`
WHERE EXISTS (SELECT 1 FROM developeraccess.access_grant g WHERE g.product_id = $1 AND g.consumer_id = c.consumer_id)
  AND ($2::timestamptz IS NULL OR (c.created_at, c.consumer_id) < ($2, $3::uuid))
ORDER BY c.created_at DESC, c.consumer_id DESC LIMIT $4`, product, at, id, limit)
}

func (s *Consumers) Products(ctx context.Context, consumer string) ([]string, error) {
	return query(ctx, s.database, "the products of a consumer", pgx.RowTo[string],
		`SELECT DISTINCT product_id::text FROM developeraccess.access_grant WHERE consumer_id = $1 ORDER BY 1`, consumer)
}
