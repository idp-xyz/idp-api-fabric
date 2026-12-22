package postgres

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	bentopostgres "go.idp.xyz/idp-bento-go/postgres"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

// GatewayStore keeps gateway route targets in the publication schema, beside
// the targets, slots and operations they share with portal targets.
type GatewayStore struct{ db *bentopostgres.DB }

func NewGatewayStore(db *bentopostgres.DB) *GatewayStore { return &GatewayStore{db: db} }

const gatewayFields = `t.target_id, t.product_id, t.environment, t.block_generation, t.created_at,
       g.gateway_key, g.gateway_pool, g.gateway_environment, g.provider_id, g.api_asset_id,
       g.configuration_version, g.credential_binding_ref, g.upstream_hostname, g.upstream_port, g.upstream_tls,
       st.known_generation, coalesce(st.pause, ''), st.updated_at
FROM publication.target t
JOIN publication.gateway_target g ON g.target_id = t.target_id
JOIN publication.gateway_state st ON st.target_id = t.target_id`

func scanGatewayTarget(row pgx.Row) (domain.GatewayTarget, error) {
	var t domain.GatewayTarget
	c := &t.Configuration
	err := row.Scan(&t.ID, &t.ProductID, &t.Environment, &t.BlockGeneration, &t.CreatedAt,
		&t.GatewayKey, &t.Pool, &t.GatewayEnvironment, &t.ProviderID, &t.AssetID,
		&c.Version, &c.CredentialBindingRef, &c.UpstreamHostname, &c.UpstreamPort, &c.UpstreamTLS,
		&t.State.KnownGeneration, &t.State.Pause, &t.State.UpdatedAt)
	t.Kind = domain.KindGatewayRoute
	t.CreatedAt, t.State.UpdatedAt = t.CreatedAt.UTC(), t.State.UpdatedAt.UTC()
	return t, err
}

// routesOf reads the route tables of the targets, in the order of the lines.
func routesOf(ctx context.Context, read bentopostgres.Querier, targets []domain.GatewayTarget) error {
	if len(targets) == 0 {
		return nil
	}
	ids := make([]string, 0, len(targets))
	at := map[string]int{}
	for i, target := range targets {
		ids = append(ids, target.ID)
		at[target.ID] = i
	}
	rows, err := read.Query(ctx, `SELECT target_id, line, operation_id, method, intent_id, logical_path, authz_profile, policy_bundle_ref
FROM publication.gateway_route WHERE target_id = ANY($1::text[]::uuid[]) ORDER BY target_id, line`, ids)
	if err != nil {
		return fmt.Errorf("read gateway routes: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var target string
		var r domain.GatewayRoute
		if err := rows.Scan(&target, &r.Line, &r.OperationID, &r.Method, &r.IntentID, &r.LogicalPath, &r.AuthzProfile, &r.PolicyBundleRef); err != nil {
			return err
		}
		routes := &targets[at[target]].Configuration.Routes
		*routes = append(*routes, r)
	}
	return rows.Err()
}

// PutGatewayTarget takes a transaction-scoped lock on the gateway key before
// it looks the key up, so that two registrations of one key are serialized:
// the later finds the earlier and adds nothing.
func (s *GatewayStore) PutGatewayTarget(ctx context.Context, t domain.GatewayTarget) (domain.GatewayTarget, bool, error) {
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return domain.GatewayTarget{}, false, err
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('publication.gateway_key:' || $1, 0))`, t.GatewayKey); err != nil {
		return domain.GatewayTarget{}, false, fmt.Errorf("hold the gateway key: %w", err)
	}
	existing, err := scanGatewayTarget(tx.QueryRow(ctx, `SELECT `+gatewayFields+` WHERE g.gateway_key = $1`, t.GatewayKey))
	if err == nil {
		found := []domain.GatewayTarget{existing}
		err = routesOf(ctx, tx, found)
		return found[0], false, err
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return domain.GatewayTarget{}, false, err
	}
	c := t.Configuration
	batch := &statements{}
	batch.Queue(`INSERT INTO publication.target (target_id, product_id, kind, environment, created_at)
VALUES ($1, $2, 'GATEWAY_ROUTE', $3, $4)`, t.ID, t.ProductID, t.Environment, t.CreatedAt)
	batch.Queue(`INSERT INTO publication.gateway_target (target_id, product_id, gateway_key, gateway_pool, gateway_environment,
    provider_id, api_asset_id, configuration_version, credential_binding_ref, upstream_hostname, upstream_port, upstream_tls, configured_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
		t.ID, t.ProductID, t.GatewayKey, t.Pool, t.GatewayEnvironment, t.ProviderID, t.AssetID,
		c.Version, c.CredentialBindingRef, c.UpstreamHostname, c.UpstreamPort, c.UpstreamTLS, t.CreatedAt)
	queueRoutes(batch, t.ID, c.Routes)
	batch.Queue(`INSERT INTO publication.gateway_state (target_id, known_generation, updated_at) VALUES ($1, $2, $3)`,
		t.ID, t.State.KnownGeneration, t.State.UpdatedAt)
	if err := batch.run(ctx, tx); err != nil {
		return domain.GatewayTarget{}, false, fmt.Errorf("record gateway route target: %w", err)
	}
	return t, true, nil
}

// statement is one SQL statement and its arguments, for a sequence of them
// run in one transaction.
type statement struct {
	sql       string
	arguments []any
}

type statements []statement

func (all *statements) Queue(sql string, arguments ...any) {
	*all = append(*all, statement{sql: sql, arguments: arguments})
}

func (all statements) run(ctx context.Context, tx bentopostgres.Executor) error {
	for _, each := range all {
		if _, err := tx.Exec(ctx, each.sql, each.arguments...); err != nil {
			return err
		}
	}
	return nil
}

// queueRoutes writes the routes of a table. A line already in the table keeps
// its operation, method and intent, which the table refuses to change, and
// takes the rest.
func queueRoutes(batch *statements, targetID string, routes []domain.GatewayRoute) {
	for _, r := range routes {
		batch.Queue(`INSERT INTO publication.gateway_route
    (target_id, line, operation_id, method, intent_id, logical_path, authz_profile, policy_bundle_ref)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (target_id, line) DO UPDATE SET
    logical_path = EXCLUDED.logical_path, authz_profile = EXCLUDED.authz_profile, policy_bundle_ref = EXCLUDED.policy_bundle_ref`,
			targetID, r.Line, r.OperationID, r.Method, r.IntentID, r.LogicalPath, r.AuthzProfile, r.PolicyBundleRef)
	}
}

func (s *GatewayStore) GatewayTarget(ctx context.Context, productID, targetID string, lock ports.TargetLock) (domain.GatewayTarget, bool, error) {
	query := `SELECT ` + gatewayFields + ` WHERE t.product_id = $1 AND t.target_id = $2`
	switch lock {
	case ports.HoldTarget:
		query += ` FOR SHARE OF t`
	case ports.EditBlock:
		query += ` FOR UPDATE OF t`
	}
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return domain.GatewayTarget{}, false, err
	}
	target, err := scanGatewayTarget(read.QueryRow(ctx, query, productID, targetID))
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.GatewayTarget{}, false, nil
	}
	if err != nil {
		return domain.GatewayTarget{}, false, err
	}
	found := []domain.GatewayTarget{target}
	err = routesOf(ctx, read, found)
	return found[0], err == nil, err
}

func (s *GatewayStore) GatewayTargets(ctx context.Context, productID string, after *ports.TargetPosition, limit int) ([]domain.GatewayTarget, error) {
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return nil, err
	}
	var at *time.Time
	var id *string
	if after != nil {
		at, id = &after.At, &after.ID
	}
	rows, err := read.Query(ctx, `SELECT `+gatewayFields+`
WHERE t.product_id = $1 AND ($3::timestamptz IS NULL OR (t.created_at, t.target_id) > ($3, $4::uuid))
ORDER BY t.created_at, t.target_id LIMIT $2`, productID, limit, at, id)
	if err != nil {
		return nil, err
	}
	targets, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (domain.GatewayTarget, error) { return scanGatewayTarget(row) })
	if err != nil {
		return nil, err
	}
	return targets, routesOf(ctx, read, targets)
}

func (s *GatewayStore) Reconfigure(ctx context.Context, targetID string, next domain.GatewayConfiguration, at time.Time) error {
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return err
	}
	updated, err := tx.Exec(ctx, `UPDATE publication.gateway_target SET configuration_version = $2,
    credential_binding_ref = $3, upstream_hostname = $4, upstream_port = $5, upstream_tls = $6, configured_at = $7
WHERE target_id = $1 AND configuration_version = $2 - 1`,
		targetID, next.Version, next.CredentialBindingRef, next.UpstreamHostname, next.UpstreamPort, next.UpstreamTLS, at)
	if err != nil {
		return fmt.Errorf("reconfigure gateway route target: %w", err)
	}
	if updated.RowsAffected() != 1 {
		return domain.ErrConfiguration
	}
	batch := &statements{}
	queueRoutes(batch, targetID, next.Routes)
	if err := batch.run(ctx, tx); err != nil {
		return fmt.Errorf("write gateway routes: %w", err)
	}
	return nil
}

func (s *GatewayStore) HoldGatewayState(ctx context.Context, targetID string) (domain.GatewayState, error) {
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return domain.GatewayState{}, err
	}
	var state domain.GatewayState
	err = tx.QueryRow(ctx, `SELECT known_generation, coalesce(pause, ''), updated_at FROM publication.gateway_state
WHERE target_id = $1 FOR UPDATE`, targetID).Scan(&state.KnownGeneration, &state.Pause, &state.UpdatedAt)
	return state, err
}

func (s *GatewayStore) SetGatewayState(ctx context.Context, targetID string, state domain.GatewayState) error {
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE publication.gateway_state SET known_generation = $2, pause = NULLIF($3, ''), updated_at = $4
WHERE target_id = $1`, targetID, state.KnownGeneration, string(state.Pause), state.UpdatedAt)
	return err
}

// activeRoutes are the lines of the slot the gateway was read to hold ACTIVE,
// each with the release of the last such submission.
func (s *GatewayStore) activeRoutes(ctx context.Context, slotID string) (map[int]string, error) {
	active := map[int]string{}
	if slotID == "" {
		return active, nil
	}
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := read.Query(ctx, `SELECT DISTINCT ON (line) line, release_id::text FROM publication.gateway_submission
WHERE slot_id = $1 AND gateway_state = 'ACTIVE' ORDER BY line, queued_at DESC, submission_id DESC`, slotID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var line int
		var release string
		if err := rows.Scan(&line, &release); err != nil {
			return nil, err
		}
		active[line] = release
	}
	return active, rows.Err()
}

// A submission that was never sent is ended unsent. One the worker began to
// send has attempts, written before it went out, and is followed to its end:
// the gateway may have taken it.
func (s *GatewayStore) SupersedeUnsent(ctx context.Context, slotID string, at time.Time) error {
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE publication.gateway_submission SET status = 'UNSENT_SUPERSEDED', concluded_at = $2
WHERE slot_id = $1 AND status = 'PENDING' AND attempts = 0`, slotID, at)
	return err
}

func (s *GatewayStore) CancelBlocked(ctx context.Context, block domain.AccessBlock, at time.Time) error {
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE publication.gateway_submission sub SET status = 'UNSENT_SUPERSEDED', concluded_at = $4
FROM publication.slot slot
WHERE slot.slot_id = sub.slot_id AND sub.target_id = $1 AND sub.status = 'PENDING' AND sub.attempts = 0
  AND ($2 = '' OR slot.api_asset_id = NULLIF($2, '')::uuid)
  AND ($3 = '' OR sub.release_id = NULLIF($3, '')::uuid)`, block.TargetID, block.AssetID, block.ReleaseID, at)
	return err
}

func (s *GatewayStore) Queue(ctx context.Context, submissions []domain.Submission) error {
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return err
	}
	batch := &statements{}
	for _, q := range submissions {
		batch.Queue(`INSERT INTO publication.gateway_submission (submission_id, target_id, slot_id, operation_id, line,
    release_id, check_run_id, idempotency_key, queued_at, status, next_attempt_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING', $9)`,
			q.ID, q.TargetID, q.SlotID, q.OperationID, q.Line, q.ReleaseID, q.CheckRunID, q.IdempotencyKey, q.QueuedAt)
	}
	if err := batch.run(ctx, tx); err != nil {
		return fmt.Errorf("queue gateway submissions: %w", err)
	}
	return nil
}

// submissionColumns and submissionFrom read a submission with the digests of
// its latest read.
const submissionColumns = `s.submission_id, s.target_id, s.slot_id, s.operation_id, s.line, s.release_id, s.check_run_id,
       s.idempotency_key, s.queued_at, s.status, s.attempts, coalesce(s.last_error, ''), coalesce(s.gateway_state, ''),
       coalesce(rb.desired_digest, ''), coalesce(rb.observed_digest, ''), s.read_at, s.concluded_at`

const submissionFrom = `
FROM publication.gateway_submission s
LEFT JOIN LATERAL (SELECT desired_digest, observed_digest FROM publication.gateway_readback r
                   WHERE r.submission_id = s.submission_id ORDER BY r.read_at DESC, r.readback_id DESC LIMIT 1) rb ON true`

const submissionFields = submissionColumns + submissionFrom

func scanSubmission(row pgx.Row) (domain.Submission, error) {
	var q domain.Submission
	var readAt, concludedAt *time.Time
	err := row.Scan(&q.ID, &q.TargetID, &q.SlotID, &q.OperationID, &q.Line, &q.ReleaseID, &q.CheckRunID,
		&q.IdempotencyKey, &q.QueuedAt, &q.Status, &q.Attempts, &q.LastError, &q.GatewayState,
		&q.DesiredDigest, &q.ObservedDigest, &readAt, &concludedAt)
	q.QueuedAt = q.QueuedAt.UTC()
	if readAt != nil {
		q.ReadAt = readAt.UTC()
	}
	if concludedAt != nil {
		q.ConcludedAt = concludedAt.UTC()
	}
	return q, err
}

func (s *GatewayStore) RouteViews(ctx context.Context, target domain.GatewayTarget, slotID string) ([]domain.RouteView, error) {
	views := make([]domain.RouteView, 0, len(target.Configuration.Routes))
	for _, route := range target.Configuration.Routes {
		views = append(views, domain.RouteView{Route: route})
	}
	if slotID == "" {
		return views, nil
	}
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := read.Query(ctx, `SELECT DISTINCT ON (s.line) `+submissionFields+`
WHERE s.slot_id = $1 ORDER BY s.line, s.queued_at DESC, s.submission_id DESC`, slotID)
	if err != nil {
		return nil, err
	}
	latest, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (domain.Submission, error) { return scanSubmission(row) })
	if err != nil {
		return nil, err
	}
	active, err := s.activeRoutes(ctx, slotID)
	if err != nil {
		return nil, err
	}
	for i := range views {
		views[i].ActiveReleaseID = active[views[i].Route.Line]
		for j := range latest {
			if latest[j].Line == views[i].Route.Line {
				views[i].Latest = &latest[j]
			}
		}
	}
	return views, nil
}
