package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	bentopostgres "go.idp.xyz/idp-bento-go/postgres"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

const ingressFields = `t.target_id, t.product_id, t.environment, t.block_generation, t.created_at,
       g.gateway_key, g.gateway_pool, g.gateway_environment, g.configuration_version, coalesce(g.public_base_url, ''),
       st.known_generation, st.reported_generation, coalesce(st.pause, ''), greatest(st.updated_at, g.configured_at),
       r.description, coalesce(r.generation, 0), r.read_at, coalesce(r.failure, ''), r.failed_at
FROM publication.target t
JOIN publication.gateway_target g ON g.target_id = t.target_id AND g.kind = 'GATEWAY_INGRESS'
JOIN publication.gateway_state st ON st.target_id = t.target_id
LEFT JOIN publication.ingress_reading r ON r.target_id = t.target_id`

func scanIngressTarget(row pgx.Row) (domain.IngressTarget, error) {
	var t domain.IngressTarget
	var reading readingRow
	err := row.Scan(&t.ID, &t.ProductID, &t.Environment, &t.BlockGeneration, &t.CreatedAt,
		&t.GatewayKey, &t.Pool, &t.GatewayEnvironment, &t.ConfigurationVersion, &t.PublicBaseURL,
		&t.State.KnownGeneration, &t.State.ReportedGeneration, &t.State.Pause, &t.State.UpdatedAt,
		&reading.description, &reading.generation, &reading.readAt, &reading.failure, &reading.failedAt)
	if err != nil {
		return t, err
	}
	if reading.readAt != nil || reading.failedAt != nil {
		recorded, err := reading.reading()
		if err != nil {
			return t, err
		}
		t.Reading = &recorded
	}
	t.Kind = domain.KindGatewayIngress
	t.CreatedAt, t.State.UpdatedAt = t.CreatedAt.UTC(), t.State.UpdatedAt.UTC()
	return t, err
}

// backendsOf reads the backends of the targets, in the order of the excerpt.
func backendsOf(ctx context.Context, read bentopostgres.Querier, targets []domain.IngressTarget) error {
	if len(targets) == 0 {
		return nil
	}
	ids := make([]string, 0, len(targets))
	at := map[string]int{}
	for i, target := range targets {
		ids = append(ids, target.ID)
		at[target.ID] = i
	}
	rows, err := read.Query(ctx, `SELECT target_id, backend_key, public_hostname, backend_service_ref, path_prefixes, methods,
       handwritten_routes, coalesce(api_asset_id::text, ''), coalesce(serving_source, ''),
       coalesce(serving_release_id::text, ''), coalesce(serving_route_count, 0), serving_read_at,
       EXISTS (SELECT 1 FROM publication.gateway_submission s WHERE s.target_id = b.target_id
           AND s.backend_key = b.backend_key AND s.gateway_state IN ('ACTIVE', 'REVOKED')),
       EXISTS (SELECT 1 FROM publication.gateway_submission s WHERE s.target_id = b.target_id
           AND s.backend_key = b.backend_key AND s.gateway_state IN ('UNKNOWN', 'PARTIAL') AND s.concluded_at IS NULL)
FROM publication.ingress_backend b WHERE target_id = ANY($1::text[]::uuid[]) ORDER BY target_id, position`, ids)
	if err != nil {
		return fmt.Errorf("read ingress backends: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var target string
		var b domain.IngressBackend
		var serving domain.IngressServing
		var handwritten []byte
		var readAt *time.Time
		if err := rows.Scan(&target, &b.Key, &b.PublicHostname, &b.ServiceRef, &b.PathPrefixes, &b.Methods, &handwritten,
			&b.AssetID, &serving.Source, &serving.ReleaseID, &serving.RouteCount, &readAt, &b.TookEffect, &b.Uncertain); err != nil {
			return err
		}
		if err := json.Unmarshal(handwritten, &b.Handwritten); err != nil {
			return fmt.Errorf("read the routes written by hand: %w", err)
		}
		if readAt != nil {
			serving.ReadAt = readAt.UTC()
			b.Serving = &serving
		}
		backends := &targets[at[target]].Backends
		*backends = append(*backends, b)
	}
	return rows.Err()
}

// writeBackends replaces the backends of a target by those given. One that
// is bound and not among them is refused by the table.
func writeBackends(ctx context.Context, tx bentopostgres.Executor, t domain.IngressTarget) error {
	keys := make([]string, 0, len(t.Backends))
	for _, b := range t.Backends {
		keys = append(keys, b.Key)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM publication.ingress_backend WHERE target_id = $1 AND NOT (backend_key = ANY($2::text[]))`,
		t.ID, keys); err != nil {
		return err
	}
	for i, b := range t.Backends {
		handwritten, err := json.Marshal(append([]domain.IngressRoute{}, b.Handwritten...))
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO publication.ingress_backend (target_id, environment, backend_key, position,
    public_hostname, backend_service_ref, path_prefixes, methods, handwritten_routes, api_asset_id)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULLIF($10, '')::uuid)
ON CONFLICT (target_id, backend_key) DO UPDATE SET position = EXCLUDED.position, public_hostname = EXCLUDED.public_hostname,
    backend_service_ref = EXCLUDED.backend_service_ref, path_prefixes = EXCLUDED.path_prefixes, methods = EXCLUDED.methods,
    handwritten_routes = EXCLUDED.handwritten_routes, api_asset_id = EXCLUDED.api_asset_id`,
			t.ID, t.Environment, b.Key, i+1, b.PublicHostname, b.ServiceRef, b.PathPrefixes,
			append([]string{}, b.Methods...), handwritten, b.AssetID); err != nil {
			return err
		}
	}
	return nil
}

func assetBound(err error) error {
	var refused *pgconn.PgError
	if errors.As(err, &refused) && refused.ConstraintName == "ingress_backend_of_asset" {
		return ports.ErrAssetBound
	}
	return err
}

// PutIngressTarget serializes registrations of one gateway key as
// PutGatewayTarget does.
func (s *GatewayStore) PutIngressTarget(ctx context.Context, t domain.IngressTarget) (domain.IngressTarget, bool, error) {
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return domain.IngressTarget{}, false, err
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('publication.gateway_key:' || $1, 0))`, t.GatewayKey); err != nil {
		return domain.IngressTarget{}, false, fmt.Errorf("hold the gateway key: %w", err)
	}
	product, id, found, err := keyHolder(ctx, tx, t.GatewayKey, domain.KindGatewayIngress)
	if err != nil {
		return domain.IngressTarget{}, false, err
	}
	if found {
		existing, _, err := s.IngressTarget(ctx, product, id, ports.Unlocked)
		return existing, false, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO publication.target (target_id, product_id, kind, environment, created_at)
VALUES ($1, $2, 'GATEWAY_INGRESS', $3, $4)`, t.ID, t.ProductID, t.Environment, t.CreatedAt); err != nil {
		return domain.IngressTarget{}, false, fmt.Errorf("record ingress target: %w", err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO publication.gateway_target (target_id, product_id, kind, gateway_key, gateway_pool,
    gateway_environment, configuration_version, public_base_url, configured_at)
VALUES ($1, $2, 'GATEWAY_INGRESS', $3, $4, $5, $6, NULLIF($7, ''), $8)`,
		t.ID, t.ProductID, t.GatewayKey, t.Pool, t.GatewayEnvironment, t.ConfigurationVersion, t.PublicBaseURL, t.CreatedAt); err != nil {
		return domain.IngressTarget{}, false, fmt.Errorf("record ingress target: %w", err)
	}
	if err := writeBackends(ctx, tx, t); err != nil {
		return domain.IngressTarget{}, false, fmt.Errorf("record ingress backends: %w", err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO publication.gateway_state (target_id, known_generation, updated_at) VALUES ($1, $2, $3)`,
		t.ID, t.State.KnownGeneration, t.State.UpdatedAt); err != nil {
		return domain.IngressTarget{}, false, fmt.Errorf("record ingress target state: %w", err)
	}
	return t, true, nil
}

func (s *GatewayStore) IngressTarget(ctx context.Context, productID, targetID string, lock ports.TargetLock) (domain.IngressTarget, bool, error) {
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return domain.IngressTarget{}, false, err
	}
	if lock != ports.Unlocked {
		// The lock is taken first and the target read after it: what a
		// change wrote while this waited is then seen, backends included.
		strength := ` FOR SHARE`
		if lock == ports.EditBlock {
			strength = ` FOR UPDATE`
		}
		var held string
		err := read.QueryRow(ctx, `SELECT target_id::text FROM publication.target
WHERE product_id = $1 AND target_id = $2 AND kind = 'GATEWAY_INGRESS'`+strength, productID, targetID).Scan(&held)
		if errors.Is(err, pgx.ErrNoRows) {
			return domain.IngressTarget{}, false, nil
		}
		if err != nil {
			return domain.IngressTarget{}, false, err
		}
	}
	target, err := scanIngressTarget(read.QueryRow(ctx, `SELECT `+ingressFields+` WHERE t.product_id = $1 AND t.target_id = $2`,
		productID, targetID))
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.IngressTarget{}, false, nil
	}
	if err != nil {
		return domain.IngressTarget{}, false, err
	}
	found := []domain.IngressTarget{target}
	err = backendsOf(ctx, read, found)
	return found[0], err == nil, err
}

func (s *GatewayStore) IngressTargets(ctx context.Context, productID string, after *ports.TargetPosition, limit int) ([]domain.IngressTarget, error) {
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return nil, err
	}
	var at *time.Time
	var id *string
	if after != nil {
		at, id = &after.At, &after.ID
	}
	rows, err := read.Query(ctx, `SELECT `+ingressFields+`
WHERE t.product_id = $1 AND ($3::timestamptz IS NULL OR (t.created_at, t.target_id) > ($3, $4::uuid))
ORDER BY t.created_at, t.target_id LIMIT $2`, productID, limit, at, id)
	if err != nil {
		return nil, err
	}
	targets, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (domain.IngressTarget, error) { return scanIngressTarget(row) })
	if err != nil {
		return nil, err
	}
	return targets, backendsOf(ctx, read, targets)
}

func (s *GatewayStore) ConfigureIngress(ctx context.Context, t domain.IngressTarget, at time.Time) error {
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return err
	}
	updated, err := tx.Exec(ctx, `UPDATE publication.gateway_target SET configuration_version = $2,
    public_base_url = NULLIF($3, ''), configured_at = $4 WHERE target_id = $1 AND configuration_version = $2 - 1`,
		t.ID, t.ConfigurationVersion, t.PublicBaseURL, at)
	if err != nil {
		return fmt.Errorf("reconfigure ingress target: %w", err)
	}
	if updated.RowsAffected() != 1 {
		return domain.ErrConfiguration
	}
	if err := writeBackends(ctx, tx, t); err != nil {
		return assetBound(fmt.Errorf("write ingress backends: %w", err))
	}
	return nil
}

func (s *GatewayStore) AssetBinding(ctx context.Context, assetID, environment string) (bool, error) {
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return false, err
	}
	var bound bool
	err = read.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM publication.ingress_backend
WHERE api_asset_id = $1 AND ($2 = '' OR environment = $2))`, assetID, environment).Scan(&bound)
	return bound, err
}

// IngressSlots reads the slots with four statements, however many they are.
func (s *GatewayStore) IngressSlots(ctx context.Context, slotIDs []string) (map[string]ports.IngressSlot, error) {
	result := map[string]ports.IngressSlot{}
	if len(slotIDs) == 0 {
		return result, nil
	}
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return nil, err
	}
	// Each pick is the submission of each slot queued last among those the
	// condition takes.
	pick := func(condition string, take func(*ports.IngressSlot, domain.Submission, domain.Action)) error {
		rows, err := read.Query(ctx, `SELECT DISTINCT ON (s.slot_id) `+submissionColumns+`, o.action`+submissionFrom+`
JOIN publication.operation o ON o.operation_id = s.operation_id
WHERE s.slot_id = ANY($1::text[]::uuid[]) AND s.line IS NULL AND `+condition+`
ORDER BY s.slot_id, s.queued_at DESC, s.submission_id DESC`, slotIDs)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var action domain.Action
			submission, err := scanSubmission(rows, &action)
			if err != nil {
				return err
			}
			slot := result[submission.SlotID]
			take(&slot, submission, action)
			result[submission.SlotID] = slot
		}
		return rows.Err()
	}
	if err := pick(`true`, func(slot *ports.IngressSlot, q domain.Submission, action domain.Action) {
		slot.Latest, slot.Action = &q, action
	}); err != nil {
		return nil, err
	}
	if err := pick(`s.status IN ('PENDING', 'SUBMITTED')
  AND coalesce(s.gateway_state, '') NOT IN ('FAILED', 'REJECTED', 'CANCELED', 'SUPERSEDED')`, func(slot *ports.IngressSlot, q domain.Submission, _ domain.Action) {
		slot.Taken = &q
	}); err != nil {
		return nil, err
	}
	if err := pick(`(s.gateway_state = 'ACTIVE' AND NOT s.withdrawal OR s.gateway_state = 'REVOKED' AND s.withdrawal)`,
		func(slot *ports.IngressSlot, q domain.Submission, _ domain.Action) {
			if !q.Withdrawal {
				slot.InEffect, slot.InEffectReleaseID = &q, q.ReleaseID
			}
		}); err != nil {
		return nil, err
	}
	if err := pick(`s.concluded_at IS NULL`, func(slot *ports.IngressSlot, _ domain.Submission, _ domain.Action) {
		slot.Unsettled = true
	}); err != nil {
		return nil, err
	}
	return result, nil
}

func (s *GatewayStore) SubmissionOf(ctx context.Context, operationID string) (domain.Submission, bool, error) {
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return domain.Submission{}, false, err
	}
	found, err := scanSubmission(read.QueryRow(ctx, `SELECT `+submissionFields+` WHERE s.operation_id = $1 AND s.line IS NULL`, operationID))
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.Submission{}, false, nil
	}
	return found, err == nil, err
}

// queueSet writes a submission of a whole set.
func queueSet(batch *statements, q domain.Submission) error {
	routes, err := json.Marshal(append([]domain.IngressRoute{}, q.Routes...))
	if err != nil {
		return err
	}
	closures, err := json.Marshal(append([]string{}, q.AcknowledgedClosures...))
	if err != nil {
		return err
	}
	batch.Queue(`INSERT INTO publication.gateway_submission (submission_id, target_id, slot_id, operation_id, backend_key,
    withdrawal, routes, acknowledged_closures, release_id, check_run_id, idempotency_key, queued_at, status, next_attempt_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'PENDING', $12)`,
		q.ID, q.TargetID, q.SlotID, q.OperationID, q.BackendKey, q.Withdrawal, routes, closures,
		q.ReleaseID, q.CheckRunID, q.IdempotencyKey, q.QueuedAt)
	return nil
}
