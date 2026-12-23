package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	bentopostgres "go.idp.xyz/idp-bento-go/postgres"

	"go.idp.xyz/idp-api-fabric/internal/developeraccess/domain"
	"go.idp.xyz/idp-api-fabric/internal/developeraccess/ports"
)

type Announcements struct{ database *bentopostgres.DB }

func NewAnnouncements(database *bentopostgres.DB) *Announcements {
	return &Announcements{database: database}
}

const announcementColumns = `a.announcement_id, a.product_id, a.api_asset_id, a.workspace_id, a.kind, a.title, a.body,
    coalesce(to_char(a.effective_on, 'YYYY-MM-DD'), ''), coalesce(to_char(a.current_until, 'YYYY-MM-DD'), ''),
    a.published_at, a.published_by_issuer, a.published_by_subject,
    a.withdrawn_at, coalesce(a.withdrawn_by_issuer, ''), coalesce(a.withdrawn_by_subject, ''), a.withdrawal_reason`

const selectAnnouncement = `SELECT ` + announcementColumns + ` FROM developeraccess.announcement a `

func scanAnnouncementInto(row pgx.CollectableRow, a *domain.Announcement, more ...any) error {
	var kind string
	var withdrawn *time.Time
	err := row.Scan(append([]any{
		&a.ID, &a.ProductID, &a.AssetID, &a.WorkspaceID, &kind, &a.Title, &a.Body, &a.EffectiveOn, &a.CurrentUntil,
		&a.PublishedAt, &a.PublishedBy.Issuer, &a.PublishedBy.Subject,
		&withdrawn, &a.WithdrawnBy.Issuer, &a.WithdrawnBy.Subject, &a.WithdrawalReason,
	}, more...)...)
	a.Kind, a.PublishedAt, a.WithdrawnAt = domain.AnnouncementKind(kind), a.PublishedAt.UTC(), instantOf(withdrawn)
	return err
}

func scanAnnouncement(row pgx.CollectableRow) (domain.Announcement, error) {
	var a domain.Announcement
	return a, scanAnnouncementInto(row, &a)
}

func (s *Announcements) Add(ctx context.Context, a domain.Announcement, keyed ports.Keyed) (domain.Announcement, string, error) {
	written, err := write(ctx, s.database, "an announcement", `
INSERT INTO developeraccess.announcement (
    announcement_id, product_id, api_asset_id, workspace_id, kind, title, body, effective_on, current_until,
    published_at, published_by_issuer, published_by_subject, idempotency_key, request_digest
) VALUES ($1,$2,$3,$4,$5,$6,$7,NULLIF($8, '')::date,NULLIF($9, '')::date,$10,$11,$12,$13,$14)
ON CONFLICT (api_asset_id, published_by_issuer, published_by_subject, idempotency_key) DO NOTHING`,
		a.ID, a.ProductID, a.AssetID, a.WorkspaceID, string(a.Kind), a.Title, a.Body, a.EffectiveOn, a.CurrentUntil,
		a.PublishedAt, a.PublishedBy.Issuer, a.PublishedBy.Subject, keyed.Key, keyed.Request)
	if err != nil || written == 1 {
		return domain.Announcement{}, "", err
	}
	var prior domain.Announcement
	var asked string
	_, found, err := one(ctx, s.database, "the announcement of a key", func(row pgx.CollectableRow) (struct{}, error) {
		return struct{}{}, scanAnnouncementInto(row, &prior, &asked)
	}, `SELECT `+announcementColumns+`, a.request_digest FROM developeraccess.announcement a
WHERE a.api_asset_id = $1 AND a.published_by_issuer = $2 AND a.published_by_subject = $3 AND a.idempotency_key = $4`,
		a.AssetID, a.PublishedBy.Issuer, a.PublishedBy.Subject, keyed.Key)
	if err == nil && !found {
		err = errors.New("the announcement of the key is not there")
	}
	return prior, asked, err
}

func (s *Announcements) Find(ctx context.Context, product, asset, announcement string, lock ports.Lock) (domain.Announcement, bool, error) {
	return one(ctx, s.database, "an announcement", scanAnnouncement,
		selectAnnouncement+`WHERE a.product_id = $1 AND a.api_asset_id = $2 AND a.announcement_id = $3`+lockClause(lock),
		product, asset, announcement)
}

func (s *Announcements) Withdraw(ctx context.Context, a domain.Announcement) error {
	return writeOne(ctx, s.database, "the announcement", `
UPDATE developeraccess.announcement
SET withdrawn_at = $2, withdrawn_by_issuer = $3, withdrawn_by_subject = $4, withdrawal_reason = $5
WHERE announcement_id = $1 AND withdrawn_at IS NULL`,
		a.ID, a.WithdrawnAt, a.WithdrawnBy.Issuer, a.WithdrawnBy.Subject, a.WithdrawalReason)
}

func (s *Announcements) OfAsset(ctx context.Context, product, asset, currentOn string, after *ports.Position, limit int) ([]domain.Announcement, error) {
	at, id := position(after)
	return query(ctx, s.database, "the announcements of an API", scanAnnouncement, selectAnnouncement+`
WHERE a.product_id = $1 AND a.api_asset_id = $2
  AND ($3 = '' OR a.withdrawn_at IS NULL AND (a.current_until IS NULL OR a.current_until >= NULLIF($3, '')::date))
  AND ($4::timestamptz IS NULL OR (a.published_at, a.announcement_id) < ($4, $5::uuid))
ORDER BY a.published_at DESC, a.announcement_id DESC LIMIT $6`, product, asset, currentOn, at, id, limit)
}

func (s *Announcements) Expected(ctx context.Context, asset, consumer string) (bool, error) {
	expected, _, err := one(ctx, s.database, "whether a consumer uses an API", pgx.RowTo[bool], `
SELECT EXISTS (SELECT 1 FROM developeraccess.access_grant
    WHERE api_asset_id = $1 AND consumer_id = $2 AND status = 'APPROVED')`, asset, consumer)
	return expected, err
}

func (s *Announcements) Acknowledge(ctx context.Context, ack domain.Acknowledgement) (domain.Acknowledgement, bool, error) {
	written, err := write(ctx, s.database, "an acknowledgement", `
INSERT INTO developeraccess.acknowledgement (
    announcement_id, consumer_id, acknowledged_at, acknowledged_by_issuer, acknowledged_by_subject
) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (announcement_id, consumer_id) DO NOTHING`,
		ack.AnnouncementID, ack.ConsumerID, ack.At, ack.By.Issuer, ack.By.Subject)
	if err != nil || written == 1 {
		return ack, written == 1, err
	}
	prior, _, err := one(ctx, s.database, "an acknowledgement", func(row pgx.CollectableRow) (domain.Acknowledgement, error) {
		prior := domain.Acknowledgement{AnnouncementID: ack.AnnouncementID, ConsumerID: ack.ConsumerID}
		err := row.Scan(&prior.At, &prior.By.Issuer, &prior.By.Subject)
		prior.At = prior.At.UTC()
		return prior, err
	}, `SELECT acknowledged_at, acknowledged_by_issuer, acknowledged_by_subject FROM developeraccess.acknowledgement
WHERE announcement_id = $1 AND consumer_id = $2`, ack.AnnouncementID, ack.ConsumerID)
	return prior, false, err
}

// concerned are the consumers an announcement, $1, of an asset, $2, concerns,
// with their environments and their acknowledgement.
const concerned = `
FROM developeraccess.consumer_application c
LEFT JOIN developeraccess.acknowledgement k ON k.announcement_id = $1 AND k.consumer_id = c.consumer_id
CROSS JOIN LATERAL (
    SELECT coalesce(array_agg(DISTINCT g.environment ORDER BY g.environment), '{}') AS environments
    FROM developeraccess.access_grant g
    WHERE g.consumer_id = c.consumer_id AND g.api_asset_id = $2 AND g.status = 'APPROVED') used
WHERE c.consumer_id IN (
    SELECT consumer_id FROM developeraccess.access_grant WHERE api_asset_id = $2 AND status = 'APPROVED'
    UNION SELECT consumer_id FROM developeraccess.acknowledgement WHERE announcement_id = $1)`

func (s *Announcements) Recipients(ctx context.Context, a domain.Announcement, after *ports.Position, limit int) ([]ports.Recipient, int, int, error) {
	at, id := position(after)
	items, err := query(ctx, s.database, "the recipients of an announcement", func(row pgx.CollectableRow) (ports.Recipient, error) {
		var (
			r            ports.Recipient
			environments []string
			acknowledged *time.Time
			by           domain.Principal
		)
		err := row.Scan(append(consumerFields(&r.Consumer), &environments, &acknowledged, &by.Issuer, &by.Subject)...)
		r.Consumer.CreatedAt, r.Consumer.UpdatedAt = r.Consumer.CreatedAt.UTC(), r.Consumer.UpdatedAt.UTC()
		for _, environment := range environments {
			r.Environments = append(r.Environments, domain.Environment(environment))
		}
		if acknowledged != nil {
			r.Acknowledged = &domain.Acknowledgement{AnnouncementID: a.ID, ConsumerID: r.Consumer.ID, At: acknowledged.UTC(), By: by}
		}
		return r, err
	}, `SELECT `+consumerColumns+`, used.environments, k.acknowledged_at,
    coalesce(k.acknowledged_by_issuer, ''), coalesce(k.acknowledged_by_subject, '')`+concerned+`
  AND ($3::timestamptz IS NULL OR (c.created_at, c.consumer_id) < ($3, $4::uuid))
ORDER BY c.created_at DESC, c.consumer_id DESC LIMIT $5`, a.ID, a.AssetID, at, id, limit)
	if err != nil {
		return nil, 0, 0, err
	}
	counts, _, err := one(ctx, s.database, "how many an announcement concerns", func(row pgx.CollectableRow) ([2]int, error) {
		var counts [2]int
		return counts, row.Scan(&counts[0], &counts[1])
	}, `SELECT count(*), count(k.consumer_id)`+concerned, a.ID, a.AssetID)
	return items, counts[0], counts[1], err
}

// awaited pairs each announcement with the consumers of the caller, $1 and
// $2, that are still to acknowledge it on the day, $3.
const awaited = `
FROM developeraccess.consumer_application c
JOIN developeraccess.access_grant g ON g.consumer_id = c.consumer_id AND g.status = 'APPROVED'
JOIN developeraccess.announcement a ON a.api_asset_id = g.api_asset_id
WHERE ` + holds + `
  AND a.withdrawn_at IS NULL
  AND (a.current_until IS NULL OR a.current_until >= $3::date OR a.published_at >= g.decided_at)
  AND NOT EXISTS (SELECT 1 FROM developeraccess.acknowledgement k
      WHERE k.announcement_id = a.announcement_id AND k.consumer_id = c.consumer_id)`

func (s *Announcements) Unread(ctx context.Context, holder domain.Principal, day string, after *ports.Position, limit int) ([]ports.Unread, int, error) {
	at, id := position(after)
	found, err := query(ctx, s.database, "unread announcements", scanAnnouncement, selectAnnouncement+`
WHERE a.announcement_id IN (SELECT a.announcement_id`+awaited+`)
  AND ($4::timestamptz IS NULL OR (a.published_at, a.announcement_id) < ($4, $5::uuid))
ORDER BY a.published_at DESC, a.announcement_id DESC LIMIT $6`, holder.Issuer, holder.Subject, day, at, id, limit)
	if err != nil {
		return nil, 0, err
	}
	total, _, err := one(ctx, s.database, "how many announcements are unread", pgx.RowTo[int],
		`SELECT count(DISTINCT a.announcement_id)`+awaited, holder.Issuer, holder.Subject, day)
	if err != nil {
		return nil, 0, err
	}
	ids := make([]string, 0, len(found))
	for _, a := range found {
		ids = append(ids, a.ID)
	}
	consumers, err := s.Awaiting(ctx, holder, day, ids)
	if err != nil {
		return nil, 0, err
	}
	items := make([]ports.Unread, 0, len(found))
	for _, a := range found {
		items = append(items, ports.Unread{Announcement: a, Consumers: consumers[a.ID]})
	}
	return items, total, nil
}

func (s *Announcements) Awaiting(ctx context.Context, holder domain.Principal, day string, announcements []string) (map[string][]ports.ConsumerName, error) {
	awaiting := map[string][]ports.ConsumerName{}
	if len(announcements) == 0 {
		return awaiting, nil
	}
	_, err := query(ctx, s.database, "who is still to acknowledge", func(row pgx.CollectableRow) (struct{}, error) {
		var announcement string
		var consumer ports.ConsumerName
		err := row.Scan(&announcement, &consumer.ID, &consumer.Name)
		awaiting[announcement] = append(awaiting[announcement], consumer)
		return struct{}{}, err
	}, `SELECT DISTINCT a.announcement_id::text, c.consumer_id::text, c.name`+awaited+`
  AND a.announcement_id = ANY($4::text[]::uuid[])
ORDER BY 1, 3, 2`, holder.Issuer, holder.Subject, day, announcements)
	return awaiting, err
}
