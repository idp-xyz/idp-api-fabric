// Package postgres stores Developer Access.
package postgres

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	bentopostgres "go.idp.xyz/idp-bento-go/postgres"

	"go.idp.xyz/idp-api-fabric/internal/developeraccess/ports"
)

// position is the parameters of the query that says where a page starts.
func position(after *ports.Position) (at, id any) {
	if after == nil {
		return nil, nil
	}
	return after.At, after.ID
}

func lockClause(lock ports.Lock) string {
	switch lock {
	case ports.Share:
		return " FOR SHARE"
	case ports.Update:
		return " FOR UPDATE"
	}
	return ""
}

func query[T any](ctx context.Context, database *bentopostgres.DB, what string, scan pgx.RowToFunc[T], sql string, args ...any) ([]T, error) {
	reader, err := database.ReadExecutor(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := reader.Query(ctx, sql, args...)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", what, err)
	}
	items, err := pgx.CollectRows(rows, scan)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", what, err)
	}
	return items, nil
}

func one[T any](ctx context.Context, database *bentopostgres.DB, what string, scan pgx.RowToFunc[T], sql string, args ...any) (T, bool, error) {
	var none T
	items, err := query(ctx, database, what, scan, sql, args...)
	if err != nil || len(items) == 0 {
		return none, false, err
	}
	return items[0], true, nil
}

// write runs a statement of a transaction and says how many rows it wrote.
func write(ctx context.Context, database *bentopostgres.DB, what, sql string, args ...any) (int64, error) {
	writer, err := database.RequireExecutor(ctx)
	if err != nil {
		return 0, err
	}
	written, err := writer.Exec(ctx, sql, args...)
	if err != nil {
		return 0, fmt.Errorf("store %s: %w", what, err)
	}
	return written.RowsAffected(), nil
}

func writeOne(ctx context.Context, database *bentopostgres.DB, what, sql string, args ...any) error {
	written, err := write(ctx, database, what, sql, args...)
	if err == nil && written != 1 {
		err = errors.New(what + " was not there to change")
	}
	return err
}

// optional is a time that may not have come.
func optional(at time.Time) any {
	if at.IsZero() {
		return nil
	}
	return at
}

func instantOf(at *time.Time) time.Time {
	if at == nil {
		return time.Time{}
	}
	return at.UTC()
}
