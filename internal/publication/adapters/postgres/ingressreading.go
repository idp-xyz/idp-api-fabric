package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

// readingRow is a row of publication.ingress_reading as it is scanned.
type readingRow struct {
	description      []byte
	generation       int64
	readAt, failedAt *time.Time
	failure          string
}

func (r readingRow) reading() (domain.IngressReading, error) {
	reading := domain.IngressReading{Generation: r.generation, Failure: r.failure}
	if r.readAt != nil {
		reading.ReadAt = r.readAt.UTC()
		if err := json.Unmarshal(r.description, &reading.Excerpt); err != nil {
			return domain.IngressReading{}, fmt.Errorf("read the excerpt read from the gateway: %w", err)
		}
	}
	if r.failedAt != nil {
		reading.FailedAt = r.failedAt.UTC()
	}
	return reading, nil
}

func (s *GatewayStore) IngressEndpoints(ctx context.Context) ([]ports.IngressEndpoint, error) {
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := read.Query(ctx, `SELECT target_id::text, gateway_key FROM publication.gateway_target
WHERE kind = 'GATEWAY_INGRESS' ORDER BY target_id`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[ports.IngressEndpoint])
}

func (s *GatewayStore) RecordIngressReading(ctx context.Context, targetID string, reading domain.IngressReading) (domain.IngressReading, error) {
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return domain.IngressReading{}, err
	}
	read, err := s.db.ReadExecutor(ctx)
	if err != nil {
		return domain.IngressReading{}, err
	}
	var row readingRow
	err = read.QueryRow(ctx, `SELECT description, coalesce(generation, 0), read_at, coalesce(failure, ''), failed_at
FROM publication.ingress_reading WHERE target_id = $1 FOR UPDATE`, targetID).Scan(
		&row.description, &row.generation, &row.readAt, &row.failure, &row.failedAt)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return domain.IngressReading{}, err
	}
	before, err := row.reading()
	if err != nil {
		return domain.IngressReading{}, err
	}
	if reading.Excerpt == nil {
		_, err = tx.Exec(ctx, `INSERT INTO publication.ingress_reading AS r (target_id, failure, failed_at) VALUES ($1, $2, $3)
ON CONFLICT (target_id) DO UPDATE SET failure = EXCLUDED.failure, failed_at = EXCLUDED.failed_at
WHERE r.failed_at IS NULL OR r.failed_at <= EXCLUDED.failed_at`, targetID, reading.Failure, reading.FailedAt)
		return before, err
	}
	description, err := json.Marshal(reading.Excerpt)
	if err != nil {
		return domain.IngressReading{}, err
	}
	// An excerpt that did not change is kept as it is stored: it may be large.
	_, err = tx.Exec(ctx, `INSERT INTO publication.ingress_reading AS r (target_id, description, generation, read_at)
VALUES ($1, $2, $3, $4)
ON CONFLICT (target_id) DO UPDATE SET
    description = CASE WHEN r.description = EXCLUDED.description THEN r.description ELSE EXCLUDED.description END,
    generation = EXCLUDED.generation, read_at = EXCLUDED.read_at
WHERE r.read_at IS NULL OR r.read_at <= EXCLUDED.read_at`, targetID, description, reading.Generation, reading.ReadAt)
	return before, err
}
