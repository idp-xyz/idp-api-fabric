package postgres

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	bentopostgres "go.idp.xyz/idp-bento-go/postgres"

	"go.idp.xyz/idp-api-fabric/internal/developeraccess/domain"
	"go.idp.xyz/idp-api-fabric/internal/developeraccess/ports"
)

type Grants struct{ database *bentopostgres.DB }

func NewGrants(database *bentopostgres.DB) *Grants { return &Grants{database: database} }

const grantColumns = `g.grant_id, g.consumer_id, g.product_id, g.api_asset_id, g.workspace_id, g.environment, g.status,
    g.purpose, g.recorded, g.aggregate_version, g.requested_at, g.requested_by_issuer, g.requested_by_subject,
    g.decided_at, coalesce(g.decided_by_issuer, ''), coalesce(g.decided_by_subject, ''), g.decision_note,
    g.ended_at, coalesce(g.ended_by_issuer, ''), coalesce(g.ended_by_subject, ''), g.end_reason`

const selectGrant = `SELECT ` + grantColumns + `, ` + consumerColumns + `
FROM developeraccess.access_grant g
JOIN developeraccess.consumer_application c ON c.consumer_id = g.consumer_id `

func scanGrant(row pgx.CollectableRow) (ports.Grant, error) {
	var (
		g                   ports.Grant
		environment, status string
		decided, ended      *time.Time
	)
	err := row.Scan(append([]any{
		&g.ID, &g.ConsumerID, &g.ProductID, &g.AssetID, &g.WorkspaceID, &environment, &status,
		&g.Purpose, &g.Recorded, &g.Version, &g.RequestedAt, &g.RequestedBy.Issuer, &g.RequestedBy.Subject,
		&decided, &g.DecidedBy.Issuer, &g.DecidedBy.Subject, &g.DecisionNote,
		&ended, &g.EndedBy.Issuer, &g.EndedBy.Subject, &g.EndReason,
	}, consumerFields(&g.Consumer)...)...)
	g.Environment, g.Status = domain.Environment(environment), domain.GrantStatus(status)
	g.RequestedAt, g.DecidedAt, g.EndedAt = g.RequestedAt.UTC(), instantOf(decided), instantOf(ended)
	g.Consumer.CreatedAt, g.Consumer.UpdatedAt = g.Consumer.CreatedAt.UTC(), g.Consumer.UpdatedAt.UTC()
	return g, err
}

func (s *Grants) Add(ctx context.Context, g domain.Grant) (bool, error) {
	written, err := write(ctx, s.database, "an access grant", `
INSERT INTO developeraccess.access_grant (
    grant_id, consumer_id, product_id, api_asset_id, workspace_id, environment, status, purpose, recorded,
    aggregate_version, requested_at, requested_by_issuer, requested_by_subject,
    decided_at, decided_by_issuer, decided_by_subject, decision_note
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NULLIF($15, ''),NULLIF($16, ''),$17)
ON CONFLICT (consumer_id, api_asset_id, environment) WHERE status IN ('REQUESTED', 'APPROVED') DO NOTHING`,
		g.ID, g.ConsumerID, g.ProductID, g.AssetID, g.WorkspaceID, string(g.Environment), string(g.Status), g.Purpose,
		g.Recorded, g.Version, g.RequestedAt, g.RequestedBy.Issuer, g.RequestedBy.Subject,
		optional(g.DecidedAt), g.DecidedBy.Issuer, g.DecidedBy.Subject, g.DecisionNote)
	return written == 1, err
}

// Find locks the grant and not its consumer: a change of the grant does not
// wait for one of the consumer.
func (s *Grants) Find(ctx context.Context, product, asset, grant string, lock ports.Lock) (ports.Grant, bool, error) {
	clause := lockClause(lock)
	if clause != "" {
		clause += " OF g"
	}
	return one(ctx, s.database, "an access grant", scanGrant,
		selectGrant+`WHERE g.product_id = $1 AND g.api_asset_id = $2 AND g.grant_id = $3`+clause, product, asset, grant)
}

func (s *Grants) Change(ctx context.Context, g domain.Grant) error {
	return writeOne(ctx, s.database, "the access grant", `
UPDATE developeraccess.access_grant
SET status = $2, aggregate_version = $3, decided_at = $4, decided_by_issuer = NULLIF($5, ''),
    decided_by_subject = NULLIF($6, ''), decision_note = $7, ended_at = $8, ended_by_issuer = NULLIF($9, ''),
    ended_by_subject = NULLIF($10, ''), end_reason = $11
WHERE grant_id = $1 AND aggregate_version = $3 - 1`,
		g.ID, string(g.Status), g.Version, optional(g.DecidedAt), g.DecidedBy.Issuer, g.DecidedBy.Subject, g.DecisionNote,
		optional(g.EndedAt), g.EndedBy.Issuer, g.EndedBy.Subject, g.EndReason)
}

// holds is the condition that the caller, $1 and $2, holds the consumer.
const holds = `(c.created_by_issuer = $1 AND c.created_by_subject = $2 OR c.owner_issuer = $1 AND c.owner_subject = $2)`

func (s *Grants) OfAsset(ctx context.Context, product, asset string, filter ports.GrantFilter, after *ports.Position, limit int) ([]ports.Grant, error) {
	var holder domain.Principal
	if filter.Holder != nil {
		holder = *filter.Holder
	}
	at, id := position(after)
	return query(ctx, s.database, "the grants of an API", scanGrant, selectGrant+`
WHERE ($3 OR `+holds+`) AND g.product_id = $4 AND g.api_asset_id = $5 AND ($6 = '' OR g.status = $6)
  AND ($7::timestamptz IS NULL OR (g.requested_at, g.grant_id) < ($7, $8::uuid))
ORDER BY g.requested_at DESC, g.grant_id DESC LIMIT $9`,
		holder.Issuer, holder.Subject, filter.Holder == nil, product, asset, string(filter.Status), at, id, limit)
}

func (s *Grants) Held(ctx context.Context, holder domain.Principal, status domain.GrantStatus, after *ports.Position, limit int) ([]ports.Grant, error) {
	at, id := position(after)
	return query(ctx, s.database, "the caller's grants", scanGrant, selectGrant+`
WHERE `+holds+` AND ($3 = '' OR g.status = $3)
  AND ($4::timestamptz IS NULL OR (g.requested_at, g.grant_id) < ($4, $5::uuid))
ORDER BY g.requested_at DESC, g.grant_id DESC LIMIT $6`,
		holder.Issuer, holder.Subject, string(status), at, id, limit)
}

const waiting = `g.product_id = $1 AND g.status = 'REQUESTED' AND ($2 OR g.workspace_id = ANY($3::text[]::uuid[]))`

func (s *Grants) Pending(ctx context.Context, product string, workspaces []string, all bool, after *ports.Position, limit int) ([]ports.Grant, int, error) {
	if workspaces == nil {
		workspaces = []string{}
	}
	at, id := position(after)
	items, err := query(ctx, s.database, "the requests that wait", scanGrant, selectGrant+`
WHERE `+waiting+`
  AND ($4::timestamptz IS NULL OR (g.requested_at, g.grant_id) > ($4, $5::uuid))
ORDER BY g.requested_at, g.grant_id LIMIT $6`, product, all, workspaces, at, id, limit)
	if err != nil {
		return nil, 0, err
	}
	total, _, err := one(ctx, s.database, "how many requests wait", pgx.RowTo[int],
		`SELECT count(*) FROM developeraccess.access_grant g WHERE `+waiting, product, all, workspaces)
	return items, total, err
}
