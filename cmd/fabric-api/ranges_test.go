package main

import (
	"cmp"
	"fmt"
	"net/http"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

func when(t *testing.T, value any) time.Time {
	t.Helper()
	at, err := time.Parse(time.RFC3339Nano, value.(string))
	if err != nil {
		t.Fatal(err)
	}
	return at
}

// spanned says whether the instant is of since or after and earlier than
// until, a zero one of them bounding nothing.
func spanned(at, since, until time.Time) bool {
	return (since.IsZero() || !at.Before(since)) && (until.IsZero() || at.Before(until))
}

func spanQuery(prefix string, since, until time.Time) url.Values {
	query := url.Values{}
	if !since.IsZero() {
		query.Set(prefix+"_since", since.Format(time.RFC3339Nano))
	}
	if !until.IsZero() {
		query.Set(prefix+"_before", until.Format(time.RFC3339Nano))
	}
	return query
}

// spans are ranges that begin and end at, just beside and between the
// instants of what is listed.
func spans(t *testing.T, instants []time.Time) [][2]time.Time {
	t.Helper()
	slices.SortFunc(instants, time.Time.Compare)
	instants = slices.CompactFunc(instants, time.Time.Equal)
	if len(instants) < 3 {
		t.Fatalf("%d instants bound nothing", len(instants))
	}
	first, middle, end := instants[0], instants[len(instants)/2], instants[len(instants)-1]
	var none time.Time
	return [][2]time.Time{
		{first, none}, {none, first}, {middle, none}, {none, middle}, {end, none}, {none, end},
		{middle, middle.Add(time.Microsecond)}, {first, end}, {first, end.Add(time.Microsecond)},
		// Finer than the store keeps: cut to the microsecond, and written
		// with an offset.
		{middle.Add(500 * time.Nanosecond), none}, {none, middle.Add(500 * time.Nanosecond)},
		{middle.In(time.FixedZone("", 8*3600)), none},
		{end.Add(time.Hour), none}, {none, first.Add(-time.Hour)},
	}
}

// portal is where the portal target of the environment is read.
func (w *workbenchWorld) portal(environment string) string {
	w.t.Helper()
	targets := "/v1/products/" + w.product + "/publication-targets"
	items, _ := w.page(targets+"?page_size=100", "owner")
	for _, item := range items {
		if item["environment"] == environment {
			return targets + "/" + item["publication_target_id"].(string)
		}
	}
	w.t.Fatalf("no portal target of %s", environment)
	return ""
}

// A range of time and a performer keep of the activity exactly the facts that
// match them, whoever reads it and a page at a time: what is listed is what
// the caller reads without them, narrowed.
func TestTheActivityIsNarrowedByTimeAndPerformer(t *testing.T) {
	w := workbenchFor(t)
	// A second performer, of a release and of an operation.
	engineering := w.portal("sandbox")
	w.require(w.change(assetSlot(engineering, w.own), "eng-publisher", "WITHDRAW", 1, "", "second hand", "by-another"), http.StatusOK, "")
	path := "/v1/products/" + w.product + "/activity"
	issuer := w.issuer.URL()

	all := w.walked("owner", "", 100)
	instants := make([]time.Time, len(all))
	for i, fact := range all {
		instants[i] = when(t, fact["occurred_at"])
	}
	ranges := spans(t, instants)
	for _, fact := range all {
		kind := fact["kind"]
		if _, said := fact["performed_by"]; said == (kind == "ROUTE_FAILED") {
			t.Errorf("the %v of %v says who performed it: %v", kind, fact["activity_id"], fact["performed_by"])
		}
	}

	type performer struct{ issuer, subject string }
	performers := []performer{
		{"", "publisher"}, {"", "eng-publisher"}, {"", "author"}, {issuer, ""}, {issuer, "publisher"},
		{"", "nobody"}, {"https://elsewhere.example", "publisher"}, {"https://elsewhere.example", ""},
	}
	matches := func(fact map[string]any, by performer) bool {
		if by == (performer{}) {
			return true
		}
		who, found := fact["performed_by"].(map[string]any)
		return found && (by.issuer == "" || who["issuer"] == by.issuer) && (by.subject == "" || who["subject"] == by.subject)
	}
	type asked struct {
		since, until time.Time
		by           performer
		kind, asset  string
	}
	var questions []asked
	for _, span := range ranges {
		questions = append(questions, asked{since: span[0], until: span[1]})
	}
	for _, by := range performers {
		questions = append(questions, asked{by: by}, asked{since: ranges[2][0], by: by}, asked{until: ranges[3][1], by: by})
	}
	for _, kind := range []string{"REVISION_IMPORTED", "CHECK_COMPLETED", "RELEASE_PREPARED", "PUBLICATION_CHANGED", "ROUTE_FAILED"} {
		questions = append(questions,
			asked{since: ranges[2][0], kind: kind}, asked{by: performer{subject: "publisher"}, kind: kind},
			asked{until: ranges[5][1], kind: kind, asset: last(w.own)})
	}

	listed, narrowed := 0, 0
	for _, subject := range workbenchReaders {
		if w.call(http.MethodGet, path, subject, "").status != http.StatusOK {
			refused := w.call(http.MethodGet, path+"?occurred_since=2026-01-01T00:00:00Z&performed_by_subject=publisher", subject, "")
			plain := w.call(http.MethodGet, path, subject, "")
			if refused.status != plain.status || refused.code() != plain.code() {
				t.Errorf("%s: filtered, the activity answers %d %v, unfiltered %d %v", subject, refused.status, refused.body, plain.status, plain.body)
			}
			continue
		}
		unfiltered := w.walked(subject, "", 100)
		readable := func(asset string) bool {
			return w.call(http.MethodGet, "/v1/products/"+w.product+"/assets/"+asset, subject, "").status == http.StatusOK
		}
		for i, q := range questions {
			if q.asset != "" && !readable(q.asset) {
				continue
			}
			query := spanQuery("occurred", q.since, q.until)
			for member, value := range map[string]string{
				"performed_by_issuer": q.by.issuer, "performed_by_subject": q.by.subject, "kind": q.kind, "api_asset_id": q.asset,
			} {
				if value != "" {
					query.Set(member, value)
				}
			}
			want := []map[string]any(nil)
			for _, fact := range unfiltered {
				if spanned(when(t, fact["occurred_at"]), q.since.Truncate(time.Microsecond), q.until.Truncate(time.Microsecond)) &&
					matches(fact, q.by) && (q.kind == "" || fact["kind"] == q.kind) && (q.asset == "" || fact["api_asset_id"] == q.asset) {
					want = append(want, fact)
				}
			}
			// Pages of one and two, to end pages everywhere.
			got := w.walked(subject, "&"+query.Encode(), 1+i%2)
			if !reflect.DeepEqual(got, want) {
				t.Errorf("%s asks %s and reads %d facts, want %d:\n %v\nwant\n %v", subject, query.Encode(), len(got), len(want), got, want)
			}
			listed += len(got)
			if len(got) > 0 && len(got) < len(unfiltered) {
				narrowed++
			}
		}
	}
	if listed == 0 || narrowed == 0 {
		t.Fatalf("%d facts listed and %d narrowed answers prove nothing", listed, narrowed)
	}

	// The bounds themselves, at a fact of every kind: since is included,
	// before is not.
	bounded := map[any]bool{}
	for _, fact := range all {
		if bounded[fact["kind"]] {
			continue
		}
		bounded[fact["kind"]] = true
		at := when(t, fact["occurred_at"])
		holds := func(since, until time.Time) bool {
			query := spanQuery("occurred", since, until)
			query.Set("kind", fact["kind"].(string))
			return slices.ContainsFunc(w.walked("owner", "&"+query.Encode(), 100),
				func(f map[string]any) bool { return f["activity_id"] == fact["activity_id"] })
		}
		var none time.Time
		if !holds(at, none) || holds(none, at) || holds(at.Add(time.Microsecond), none) || !holds(none, at.Add(time.Microsecond)) {
			t.Errorf("the %v of %s is not included by since and excluded by before", fact["kind"], at)
		}
	}
	if len(bounded) != 5 {
		t.Errorf("the bounds are tried at %v only", bounded)
	}

	for query, want := range map[string]struct {
		status int
		code   string
	}{
		"occurred_since=2026-12-02T00:00:00Z&occurred_before=2026-12-01T00:00:00Z":                 {422, "REQUEST_UNPROCESSABLE"},
		"occurred_since=2026-12-02T00:00:00Z&occurred_before=2026-12-02T00:00:00Z":                 {422, "REQUEST_UNPROCESSABLE"},
		"occurred_since=2026-12-02T00:00:00.0000001Z&occurred_before=2026-12-02T00:00:00.0000009Z": {422, "REQUEST_UNPROCESSABLE"},
		"occurred_since=yesterday":  {400, "REQUEST_INVALID"},
		"performed_by_subject=":     {400, "REQUEST_INVALID"},
		"performed_by_issuer=a%0Ab": {400, "REQUEST_INVALID"},
	} {
		w.require(w.call(http.MethodGet, path+"?"+query, "owner", ""), want.status, want.code)
	}
}

// The blocks of every target of a product are one list, newest first, for
// whoever reads those of one target.
func TestTheAccessBlocksOfAProductAreOneList(t *testing.T) {
	w := workbenchFor(t)
	base := "/v1/products/" + w.product
	path := base + "/access-blocks"
	engineering, production := w.portal("sandbox"), w.portal("production")
	gateway, _, _ := strings.Cut(w.slot, "/assets/")
	gatewayID := last(gateway)
	targets := []string{engineering, production, base + "/publication-targets/" + gatewayID}
	release := w.release
	place := func(target string, body map[string]string) string {
		got := w.call(http.MethodPost, target+"/access-blocks", "security", jsonBody(body))
		w.require(got, http.StatusCreated, "")
		return got.id("access_block_id")
	}
	clear := func(target, block string) {
		w.require(w.call(http.MethodPost, target+"/access-blocks/"+block+"/clearance", "sec-reviewer",
			jsonBody(map[string]string{"reason": "over"})), http.StatusOK, "")
	}
	onAsset := place(production, map[string]string{"api_asset_id": last(w.own), "reason": "asset"})
	place(targets[2], map[string]string{"api_asset_id": last(w.asset), "release_id": release, "reason": "release on the gateway"})
	whole := place(targets[2], map[string]string{"reason": "the whole gateway target"})
	clear(production, onAsset)
	clear(targets[2], whole)
	place(production, map[string]string{"api_asset_id": last(w.own), "reason": "asset again"})
	place(engineering, map[string]string{"reason": "the whole target"})

	// Another product of the same owner, with a block of its own.
	elsewhere := *w.releaseFixture
	review := *w.reviewFixture
	elsewhere.reviewFixture = &review
	elsewhere.product = w.register("platform-admin", "elsewhere", "owner")
	w.require(elsewhere.securityRole("security", "security_admin", "owner"), http.StatusCreated, "")
	foreign, _ := elsewhere.target(internalSandbox, "engineering")
	foreignBlock := place(foreign, map[string]string{"reason": "not of this product"})

	// What the lists of the targets say, newest first.
	var want []map[string]any
	for _, target := range targets {
		got := w.call(http.MethodGet, target+"/access-blocks?page_size=100", "security", "")
		w.require(got, http.StatusOK, "")
		want = append(want, objects(got.body["items"])...)
	}
	newest := func(a, b map[string]any) int {
		return cmp.Or(when(t, b["created_at"]).Compare(when(t, a["created_at"])),
			strings.Compare(b["access_block_id"].(string), a["access_block_id"].(string)))
	}
	slices.SortFunc(want, newest)
	if len(want) != 6 {
		t.Fatalf("%d blocks were placed, want 6", len(want))
	}
	walked := func(subject, query string, size int) []map[string]any {
		t.Helper()
		first := fmt.Sprintf("%s?page_size=%d%s", path, size, query)
		var items []map[string]any
		for target := first; len(items) < 100; {
			page, next := w.page(target, subject)
			items = append(items, page...)
			if next == "" {
				return items
			}
			if len(page) != size {
				t.Fatalf("%s reads a page of %d of %d that is not the last", subject, len(page), size)
			}
			target = first + "&page_token=" + next
		}
		t.Fatalf("%s: the list does not end", subject)
		return nil
	}

	verify := func() {
		t.Helper()
		for _, size := range []int{1, 2, 100} {
			if got := walked("security", "", size); !reflect.DeepEqual(got, want) {
				t.Fatalf("pages of %d:\n %v\nwant\n %v", size, got, want)
			}
		}
		instants := make([]time.Time, len(want))
		for i, block := range want {
			instants[i] = when(t, block["created_at"])
		}
		type filter map[string]string
		filters := []filter{{}, {"status": "BLOCK_ACTIVE"}, {"status": "CLEARED"},
			{"api_asset_id": last(w.own)}, {"api_asset_id": last(w.asset)}, {"release_id": release},
			{"target_id": gatewayID, "status": "BLOCK_ACTIVE"}, {"api_asset_id": last(w.own), "status": "CLEARED"}}
		for _, target := range targets {
			filters = append(filters, filter{"target_id": last(target)})
		}
		var ranges [][2]time.Time
		if slices.ContainsFunc(instants, func(at time.Time) bool { return !at.Equal(instants[0]) }) {
			ranges = spans(t, instants)
		}
		ranges = append(ranges, [2]time.Time{})
		for _, f := range filters {
			for i, span := range ranges {
				query := spanQuery("created", span[0], span[1])
				for member, value := range f {
					query.Set(member, value)
				}
				var kept []map[string]any
				for _, block := range want {
					ok := spanned(when(t, block["created_at"]), span[0].Truncate(time.Microsecond), span[1].Truncate(time.Microsecond))
					for member, value := range f {
						field := map[string]string{"target_id": "publication_target_id"}[member]
						ok = ok && block[cmp.Or(field, member)] == value
					}
					if ok {
						kept = append(kept, block)
					}
				}
				encoded := ""
				if len(query) > 0 {
					encoded = "&" + query.Encode()
				}
				if got := walked("sec-reviewer", encoded, 1+i%2); !reflect.DeepEqual(got, kept) {
					t.Errorf("%s reads %d blocks, want %d:\n %v\nwant\n %v", encoded, len(got), len(kept), got, kept)
				}
			}
		}
	}
	verify()
	for _, nothing := range []string{last(foreign), "00000000-0000-4000-8000-000000000009"} {
		if got := walked("security", "&target_id="+nothing, 10); len(got) != 0 {
			t.Errorf("target %s of no block of this product lists %v", nothing, got)
		}
	}
	if slices.ContainsFunc(want, func(b map[string]any) bool { return b["access_block_id"] == foreignBlock }) {
		t.Error("the block of another product is listed")
	}

	// Who reads and who is refused is what listAccessBlocks says, and a
	// refusal is on record the same way.
	reads := func(record audited) bool { return record.Action == "security.block.read" }
	for _, subject := range workbenchReaders {
		count := func() (total int) {
			for record, n := range w.recorded(reads) {
				if record.Subject == subject {
					if record.Rule != "DENY-03" || record.Outcome != "DENIED" || record.ResourceType != "AccessBlock" {
						t.Errorf("a refused read is recorded as %+v", record)
					}
					total += n
				}
			}
			return total
		}
		before := count()
		single := w.call(http.MethodGet, targets[0]+"/access-blocks", subject, "")
		between := count()
		product := w.call(http.MethodGet, path, subject, "")
		if product.status != single.status || product.code() != single.code() || count()-between != between-before {
			t.Errorf("%s: the product list answers %d %v and records %d, the target list %d %v and %d", subject,
				product.status, product.body, count()-between, single.status, single.body, between-before)
		}
		// A range that is none is told to whoever reads the blocks only.
		ranged := w.call(http.MethodGet, path+"?created_since=2026-12-02T00:00:00Z&created_before=2026-12-02T00:00:00Z", subject, "")
		if single.status == http.StatusOK {
			w.require(ranged, http.StatusUnprocessableEntity, "REQUEST_UNPROCESSABLE")
		} else if ranged.status != single.status {
			t.Errorf("%s: a range that is none answers %d %v", subject, ranged.status, ranged.body)
		}
	}
	if len(w.recorded(reads)) == 0 {
		t.Error("no refused read is on record: the comparison proves nothing of it")
	}
	unknown := "/v1/products/00000000-0000-4000-8000-000000000009"
	missing := w.call(http.MethodGet, unknown+"/access-blocks", "security", "")
	one := w.call(http.MethodGet, unknown+"/publication-targets/"+last(engineering)+"/access-blocks", "security", "")
	if !sameAnswer(missing, one) {
		t.Errorf("no product: %d %v, the target list %d %v", missing.status, missing.body, one.status, one.body)
	}
	for _, query := range []string{"status=ACTIVE", "target_id=x", "created_since=today", "page_size=101"} {
		w.require(w.call(http.MethodGet, path+"?"+query, "security", ""), http.StatusBadRequest, "REQUEST_INVALID")
	}
	_, token := w.page(path+"?page_size=1", "security")
	w.require(w.call(http.MethodGet, base+"/activity?page_token="+token, "owner", ""), http.StatusBadRequest, "PAGE_TOKEN_INVALID")

	// Blocks of one instant are told apart by their identifiers.
	tx, err := w.owner.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{
		`SET LOCAL session_replication_role = replica`,
		`UPDATE publication.access_block SET created_at = '2026-12-01T00:00:00.000001Z'`,
	} {
		if _, err := tx.Exec(t.Context(), statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	for _, block := range want {
		block["created_at"] = "2026-12-01T00:00:00.000001Z"
	}
	slices.SortFunc(want, newest)
	verify()
}
