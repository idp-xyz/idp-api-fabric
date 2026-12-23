package postgres

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	bentopostgres "go.idp.xyz/idp-bento-go/postgres"

	"go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
	"go.idp.xyz/idp-api-fabric/internal/contractregistry/ports"
)

// SearchIndex keeps the operations of revisions for the search.
type SearchIndex struct {
	database *bentopostgres.DB
}

var _ ports.SearchIndex = (*SearchIndex)(nil)

func NewSearchIndex(database *bentopostgres.DB) *SearchIndex {
	return &SearchIndex{database: database}
}

func (s *SearchIndex) Unindexed(ctx context.Context, revisions []string) (map[string]bool, error) {
	reader, err := s.database.ReadExecutor(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := reader.Query(ctx, `
SELECT wanted.id::text
FROM unnest($1::text[]::uuid[]) AS wanted(id)
WHERE NOT EXISTS (SELECT 1 FROM contractregistry.search_revision r WHERE r.revision_id = wanted.id)`, revisions)
	if err != nil {
		return nil, fmt.Errorf("find the revisions without a search index: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, fmt.Errorf("find the revisions without a search index: %w", err)
	}
	missing := make(map[string]bool, len(ids))
	for _, id := range ids {
		missing[id] = true
	}
	return missing, nil
}

func (s *SearchIndex) Put(ctx context.Context, product, revision string, operations []domain.SearchOperation, at time.Time) error {
	writer, err := s.database.RequireExecutor(ctx)
	if err != nil {
		return err
	}
	// Two searches may index the same revision at once: the second waits for
	// the first here and then writes nothing.
	added, err := writer.Exec(ctx, `
INSERT INTO contractregistry.search_revision (revision_id, product_id, built_at) VALUES ($1,$2,$3)
ON CONFLICT (revision_id) DO NOTHING`, revision, product, at.UTC().Truncate(time.Microsecond))
	if err != nil {
		return fmt.Errorf("record the search index of a revision: %w", err)
	}
	if added.RowsAffected() == 0 || len(operations) == 0 {
		return nil
	}
	rows := make([]indexRow, 0, len(operations))
	for i, operation := range operations {
		operation = storable(operation)
		var names, texts []string
		for _, field := range operation.Fields {
			names = append(names, field.Path)
			texts = append(texts, field.Description)
		}
		rows = append(rows, indexRow{
			Ordinal: i, Method: operation.Method, Path: operation.Path, OperationID: operation.OperationID,
			Summary: operation.Summary, Tags: append([]string{}, operation.Tags...),
			Keys:    lines(operation.Path, operation.OperationID, operation.Summary),
			TagText: lines(operation.Tags...), Names: lines(names...), Texts: lines(texts...), Fields: append([]domain.SearchField{}, operation.Fields...),
		})
	}
	encoded, err := json.Marshal(rows)
	if err != nil {
		return fmt.Errorf("encode the search index of a revision: %w", err)
	}
	// One statement, however many operations the contract has.
	_, err = writer.Exec(ctx, `
INSERT INTO contractregistry.search_operation (
    revision_id, ordinal, method, path, operation_id, summary, tags, keys, tag_text, names, texts, fields
)
SELECT $1, o.ordinal, o.method, o.path, o.operation_id, o.summary,
       ARRAY(SELECT jsonb_array_elements_text(o.tags)), o.keys, o.tag_text, o.names, o.texts, o.fields
FROM jsonb_to_recordset($2::jsonb) AS o(
    ordinal int, method text, path text, operation_id text, summary text, tags jsonb,
    keys text, tag_text text, names text, texts text, fields jsonb
)`, revision, string(encoded))
	if err != nil {
		return fmt.Errorf("store the search index of a revision: %w", err)
	}
	return nil
}

type indexRow struct {
	Ordinal     int                  `json:"ordinal"`
	Method      string               `json:"method"`
	Path        string               `json:"path"`
	OperationID string               `json:"operation_id"`
	Summary     string               `json:"summary"`
	Tags        []string             `json:"tags"`
	Keys        string               `json:"keys"`
	TagText     string               `json:"tag_text"`
	Names       string               `json:"names"`
	Texts       string               `json:"texts"`
	Fields      []domain.SearchField `json:"fields"`
}

// storable is the operation without what PostgreSQL cannot keep: a contract
// may write a NUL into any of its texts.
func storable(operation domain.SearchOperation) domain.SearchOperation {
	clean := func(text string) string { return strings.ReplaceAll(strings.ToValidUTF8(text, ""), "\x00", "") }
	operation.Method, operation.Path = clean(operation.Method), clean(operation.Path)
	operation.OperationID, operation.Summary = clean(operation.OperationID), clean(operation.Summary)
	operation.Tags = slices.Clone(operation.Tags)
	for i := range operation.Tags {
		operation.Tags[i] = clean(operation.Tags[i])
	}
	operation.Fields = slices.Clone(operation.Fields)
	for i, field := range operation.Fields {
		operation.Fields[i].Path, operation.Fields[i].Description = clean(field.Path), clean(field.Description)
	}
	return operation
}

// lines is the texts in lower case, each on a line of its own between line
// breaks, so that a whole one and the start of one can be told.
func lines(texts ...string) string {
	var out strings.Builder
	out.WriteByte('\n')
	for _, text := range texts {
		out.WriteString(strings.ReplaceAll(strings.ToLower(text), "\n", " "))
		out.WriteByte('\n')
	}
	return out.String()
}

// The rank of a match: the path, the identifier or the summary is the word
// (0), starts with it (1) or holds it, as a tag does (2); else a name of a
// field holds it (3); else a description does (4). A word that is the method
// ranks nothing. An operation ranks as the worst of its words, unless the
// whole query does better. Words are compared as they are: no character of
// them has a meaning.
const matchOperations = `
WITH source AS (
    SELECT * FROM unnest($1::text[]::uuid[], $2::int[], $3::int[]) AS s(revision_id, asset_order, priority)
), hit AS (
    SELECT s.asset_order, s.priority, o.revision_id, o.ordinal, o.method, o.path,
           least(
               CASE WHEN strpos(o.keys, E'\n' || $5 || E'\n') > 0 THEN 0
                    WHEN strpos(o.keys, E'\n' || $5) > 0 THEN 1
                    WHEN strpos(o.keys, $5) > 0 THEN 2 END,
               (SELECT max(CASE
                        WHEN lower(o.method) = w THEN 0
                        WHEN strpos(o.keys, E'\n' || w || E'\n') > 0 THEN 0
                        WHEN strpos(o.keys, E'\n' || w) > 0 THEN 1
                        WHEN strpos(o.keys, w) > 0 OR strpos(o.tag_text, w) > 0 THEN 2
                        WHEN strpos(o.names, w) > 0 THEN 3
                        ELSE 4 END)
                  FROM unnest($4::text[]) AS w)
           ) AS rank
    FROM source s
    JOIN contractregistry.search_operation o USING (revision_id)
    WHERE NOT EXISTS (
        SELECT 1 FROM unnest($4::text[]) AS w
        WHERE lower(o.method) <> w AND strpos(o.keys, w) = 0 AND strpos(o.tag_text, w) = 0
          AND strpos(o.names, w) = 0 AND strpos(o.texts, w) = 0
    )
), one AS (
    SELECT DISTINCT ON (asset_order, path, method) * FROM hit ORDER BY asset_order, path, method, priority
), best AS (
    SELECT * FROM one ORDER BY rank, asset_order, path COLLATE "C", method LIMIT $6
)
SELECT b.revision_id::text, o.method, o.path, o.operation_id, o.summary, o.tags, o.fields
FROM best b
JOIN contractregistry.search_operation o USING (revision_id, ordinal)
ORDER BY b.rank, b.asset_order, b.path COLLATE "C", b.method`

func (s *SearchIndex) Match(ctx context.Context, sources []ports.SearchSource, words []string, phrase string, limit int) ([]ports.SearchHit, error) {
	reader, err := s.database.ReadExecutor(ctx)
	if err != nil {
		return nil, err
	}
	ids := make([]string, len(sources))
	orders, priorities := make([]int, len(sources)), make([]int, len(sources))
	byRevision := make(map[string]ports.SearchSource, len(sources))
	for i, source := range sources {
		ids[i], orders[i], priorities[i] = source.RevisionID, source.AssetOrder, source.Priority
		byRevision[source.RevisionID] = source
	}
	rows, err := reader.Query(ctx, matchOperations, ids, orders, priorities, words, phrase, limit)
	if err != nil {
		return nil, fmt.Errorf("search the operations: %w", err)
	}
	hits, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (ports.SearchHit, error) {
		var hit ports.SearchHit
		var revision string
		var fields []byte
		o := &hit.Operation
		if err := row.Scan(&revision, &o.Method, &o.Path, &o.OperationID, &o.Summary, &o.Tags, &fields); err != nil {
			return hit, err
		}
		hit.Source = byRevision[revision]
		return hit, json.Unmarshal(fields, &o.Fields)
	})
	if err != nil {
		return nil, fmt.Errorf("search the operations: %w", err)
	}
	return hits, nil
}
