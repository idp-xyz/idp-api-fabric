package application

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
	"go.idp.xyz/idp-api-fabric/internal/contractregistry/ports"
)

const (
	maxSearchResults     = 50
	defaultSearchResults = 20
	// What one search indexes at most of the revisions recorded before there
	// was an index; the next one goes on.
	backfillRevisions = 25
	backfillTime      = 500 * time.Millisecond
)

type SearchDependencies struct {
	Transactions ports.Transactor
	Index        ports.SearchIndex
	Revisions    ports.Revisions
	// Describe reads the operations of a source. A source it cannot read has
	// none.
	Describe func(domain.Specification, string, []domain.SourceFile) []domain.SearchOperation
	Clock    ports.Clock
}

// Search finds operations by what their contracts say (ADR-0014 §3). Like
// Heads it asks nothing of anyone: whoever uses it has decided which
// revisions the caller may read, and nothing else is looked at.
type Search struct{ deps SearchDependencies }

func NewSearch(deps SearchDependencies) (*Search, error) {
	if deps.Transactions == nil || deps.Index == nil || deps.Revisions == nil || deps.Describe == nil || deps.Clock == nil {
		return nil, errors.New("the search needs transactions, its index, revision storage, a reader of sources and a clock")
	}
	return &Search{deps: deps}, nil
}

// Index records the operations of a revision in the transaction of ctx.
func (s *Search) Index(ctx context.Context, revision domain.Revision, files []domain.SourceFile) error {
	operations := s.deps.Describe(revision.Specification, revision.Entrypoint, files)
	return s.deps.Index.Put(ctx, revision.Asset.ProductID, revision.ID, operations, s.deps.Clock.Now())
}

type SearchQuery struct {
	ProductID string
	Text      string
	Limit     int
	Sources   []ports.SearchSource
}

type SearchResult struct {
	Source    ports.SearchSource
	Operation domain.SearchOperation
	Matched   []domain.SearchMatch
}

type SearchPage struct {
	Items []SearchResult
	// Incomplete says that some of the sources have no index yet and were not
	// looked into.
	Incomplete bool
}

func (s *Search) Find(ctx context.Context, query SearchQuery) (SearchPage, error) {
	words, phrase, err := domain.SearchWords(query.Text)
	if err != nil {
		return SearchPage{}, err
	}
	limit := cmp.Or(query.Limit, defaultSearchResults)
	if limit < 1 || limit > maxSearchResults {
		return SearchPage{}, domain.ErrInvalidSearch
	}
	var page SearchPage
	if len(query.Sources) == 0 {
		return page, nil
	}
	if page.Incomplete, err = s.backfill(ctx, query.Sources); err != nil {
		return SearchPage{}, err
	}
	hits, err := s.deps.Index.Match(ctx, query.Sources, words, phrase, limit)
	if err != nil {
		return SearchPage{}, err
	}
	for _, hit := range hits {
		page.Items = append(page.Items, SearchResult{
			Source: hit.Source, Operation: hit.Operation, Matched: domain.Explain(hit.Operation, words),
		})
	}
	return page, nil
}

// backfill indexes sources recorded without an index, those preferred first,
// each in a transaction of its own, so that what is done stays done.
func (s *Search) backfill(ctx context.Context, sources []ports.SearchSource) (incomplete bool, err error) {
	ids := make([]string, 0, len(sources))
	for _, source := range sources {
		ids = append(ids, source.RevisionID)
	}
	missing, err := s.deps.Index.Unindexed(ctx, ids)
	if err != nil || len(missing) == 0 {
		return false, err
	}
	left := slices.DeleteFunc(slices.Clone(sources), func(source ports.SearchSource) bool { return !missing[source.RevisionID] })
	slices.SortStableFunc(left, func(a, b ports.SearchSource) int {
		return cmp.Or(cmp.Compare(a.Priority, b.Priority), cmp.Compare(a.AssetOrder, b.AssetOrder))
	})
	until := s.deps.Clock.Now().Add(backfillTime)
	for i, source := range left {
		if i >= backfillRevisions || i > 0 && !s.deps.Clock.Now().Before(until) {
			return true, nil
		}
		err := s.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
			revision, found, err := s.deps.Revisions.Find(tx, source.Asset, source.RevisionID)
			if err != nil || !found {
				return err
			}
			files, err := s.deps.Revisions.Files(tx, source.Asset, source.RevisionID)
			if err != nil {
				return err
			}
			return s.Index(tx, revision, files)
		})
		if err != nil {
			return false, fmt.Errorf("index revision %s for the search: %w", source.RevisionID, err)
		}
	}
	return false, nil
}
