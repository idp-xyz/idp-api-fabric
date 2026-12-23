package application_test

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/contractregistry/application"
	"go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
	"go.idp.xyz/idp-api-fabric/internal/contractregistry/ports"
)

// searchDouble has no index for anything until it is given one, and each
// revision it indexes takes what took says.
type searchDouble struct {
	registryDouble
	indexed []string
	has     map[string]bool
	matched int
	took    time.Duration
	at      time.Time
}

func (d *searchDouble) Now() time.Time { return d.at }

func (d *searchDouble) Unindexed(_ context.Context, ids []string) (map[string]bool, error) {
	missing := map[string]bool{}
	for _, id := range ids {
		if !d.has[id] {
			missing[id] = true
		}
	}
	return missing, nil
}

func (d *searchDouble) Put(_ context.Context, _, revision string, _ []domain.SearchOperation, _ time.Time) error {
	d.has[revision] = true
	d.indexed = append(d.indexed, revision)
	return nil
}

func (d *searchDouble) Match(context.Context, []ports.SearchSource, []string, string, int) ([]ports.SearchHit, error) {
	d.matched++
	return nil, nil
}

func (d *searchDouble) Find(_ context.Context, asset domain.AssetRef, id string) (domain.Revision, bool, error) {
	d.at = d.at.Add(d.took)
	return domain.Revision{ID: id, Asset: asset}, true, nil
}

func newSearch(t *testing.T, double *searchDouble) *application.Search {
	t.Helper()
	search, err := application.NewSearch(application.SearchDependencies{
		Transactions: double, Index: double, Revisions: double, Clock: double,
		Describe: func(domain.Specification, string, []domain.SourceFile) []domain.SearchOperation { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	return search
}

// sources are n revisions, those of the higher numbers preferred.
func sources(n int) []ports.SearchSource {
	listed := make([]ports.SearchSource, n)
	for i := range listed {
		listed[i] = ports.SearchSource{RevisionID: fmt.Sprint(i), Priority: n - i}
	}
	return listed
}

func TestASearchIndexesABoundedNumberOfRevisionsAndGoesOnTheNextTime(t *testing.T) {
	double := &searchDouble{has: map[string]bool{}}
	search := newSearch(t, double)
	query := application.SearchQuery{Text: "a", Sources: sources(60)}
	for round, want := range []struct {
		indexed    int
		incomplete bool
	}{{25, true}, {50, true}, {60, false}, {60, false}} {
		page, err := search.Find(t.Context(), query)
		if err != nil || page.Incomplete != want.incomplete || len(double.indexed) != want.indexed {
			t.Fatalf("round %d: %d indexed, incomplete %v, %v", round, len(double.indexed), page.Incomplete, err)
		}
	}
	if double.indexed[0] != "59" || double.matched != 4 {
		t.Errorf("began with %s and matched %d times", double.indexed[0], double.matched)
	}
}

func TestASearchStopsIndexingWhenItsTimeIsUp(t *testing.T) {
	double := &searchDouble{has: map[string]bool{}, took: 200 * time.Millisecond}
	page, err := newSearch(t, double).Find(t.Context(), application.SearchQuery{Text: "a", Sources: sources(10)})
	if err != nil || !page.Incomplete || len(double.indexed) != 3 {
		t.Fatalf("%d indexed, incomplete %v, %v", len(double.indexed), page.Incomplete, err)
	}
}

func TestASearchOfNothingLooksAtNothingAndRefusesAWrongQuery(t *testing.T) {
	double := &searchDouble{has: map[string]bool{}}
	search := newSearch(t, double)
	if page, err := search.Find(t.Context(), application.SearchQuery{Text: "a"}); err != nil || len(page.Items) != 0 || double.matched != 0 {
		t.Errorf("got %+v, %v", page, err)
	}
	for _, query := range []application.SearchQuery{{Text: " "}, {Text: "a", Limit: 51}, {Text: "a", Limit: -1}} {
		if _, err := search.Find(t.Context(), query); !errors.Is(err, domain.ErrInvalidSearch) {
			t.Errorf("%+v: got %v", query, err)
		}
	}
}
