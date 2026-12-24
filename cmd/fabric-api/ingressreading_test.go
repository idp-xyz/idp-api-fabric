package main

import (
	"bytes"
	"log/slog"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/platform/db"
	"go.idp.xyz/idp-api-fabric/internal/platform/db/pgtest"
	governancedb "go.idp.xyz/idp-api-fabric/internal/productgovernance/adapters/postgres"
	"go.idp.xyz/idp-api-fabric/internal/publication/adapters/gatewayclient/gatewaytest"
	publicationdb "go.idp.xyz/idp-api-fabric/internal/publication/adapters/postgres"
	publication "go.idp.xyz/idp-api-fabric/internal/publication/application"
)

// reader is the reader of the worker beside the API of the fixture.
func (s *ingressFixture) reader(log *bytes.Buffer) *publication.IngressReader {
	s.t.Helper()
	database, err := db.Open(s.t.Context(), s.database.Application)
	if err != nil {
		s.t.Fatal(err)
	}
	s.t.Cleanup(database.Close)
	reader, err := publication.NewIngressReader(publication.IngressReaderDependencies{
		Transactions: governancedb.NewTransactions(database.WithinTransaction),
		Store:        publicationdb.NewGatewayStore(database.Framework), Client: s.client, Clock: s.clock,
		Log: slog.New(slog.NewTextHandler(log, nil)),
	})
	if err != nil {
		s.t.Fatal(err)
	}
	return reader
}

func TestWhatIsReadOfAPoolIsShownAndChangesNothing(t *testing.T) {
	s := ingressFor(t)
	s.activate("first")
	s.deliver(8)
	var log bytes.Buffer
	reader := s.reader(&log)
	read := func() map[string]any {
		t.Helper()
		s.clock.pass(30 * time.Second)
		if err := reader.Step(t.Context()); err != nil {
			t.Fatal(err)
		}
		return s.pool()
	}
	reading := func(target map[string]any) map[string]any {
		t.Helper()
		got, _ := target["gateway_reading"].(map[string]any)
		if got == nil {
			t.Fatalf("no reading: %v", target)
		}
		return got
	}
	failure := func(target map[string]any) any {
		t.Helper()
		got, _ := reading(target)["failure"].(map[string]any)
		return got["reason"]
	}
	logged := func() int {
		lines := strings.Count(log.String(), "\n")
		log.Reset()
		return lines
	}

	before := s.pool()
	if before["gateway_reading"] != nil {
		t.Fatalf("never asked, yet read: %v", before)
	}
	posts := len(s.gateway.Posts)
	slot := s.read()

	// A gateway that has no excerpt, then one that answers nonsense or
	// nothing: each is logged once and nothing was read.
	for _, c := range []struct {
		answer gatewaytest.Answer
		want   string
	}{
		{gatewaytest.Answer{Status: http.StatusNotFound, Body: map[string]any{"error": "not_found"}}, "UNSUPPORTED"},
		{gatewaytest.Answer{Status: http.StatusOK, Body: map[string]any{"generation": 1}}, "INVALID"},
		{gatewaytest.Answer{Drop: true}, "UNREACHABLE"},
	} {
		s.gateway.AnswerExcerpt(&c.answer)
		first := read()
		again := read()
		if failure(first) != c.want || failure(again) != c.want || len(reading(again)) != 1 {
			t.Fatalf("%s: %v then %v", c.want, first["gateway_reading"], again["gateway_reading"])
		}
		if got := logged(); got != 1 {
			t.Fatalf("%s: logged %d times", c.want, got)
		}
	}

	// The gateway says what was registered.
	s.gateway.AnswerExcerpt(nil)
	target := read()
	got := reading(target)
	if got["failure"] != nil || got["differs"] != false || got["generation"] != float64(1) || got["read_at"] == nil {
		t.Fatalf("read: %v", got)
	}
	description := got["description"].(map[string]any)
	if description["format"] != "idp-ingress-target/v1" || len(description["backends"].([]any)) != 2 || logged() != 1 {
		t.Fatalf("the description: %v", description)
	}
	// Unchanged: only the time moves, and nothing is logged.
	later := reading(read())
	if later["read_at"] == got["read_at"] || !reflect.DeepEqual(later["description"], got["description"]) || logged() != 0 {
		t.Fatalf("read again: %v", later)
	}

	// The gateway closes an application: it is said, and the registration,
	// the binding and what is published stay.
	excerpt := s.gateway.Excerpt()
	pool := excerpt["target"].(map[string]any)
	pool["backends"] = pool["backends"].([]any)[1:]
	s.gateway.AnswerExcerpt(&gatewaytest.Answer{Status: http.StatusOK, Body: excerpt})
	target = read()
	if reading(target)["differs"] != true {
		t.Fatalf("a changed excerpt: %v", target["gateway_reading"])
	}
	for _, member := range []string{"backends", "configuration_version", "known_generation", "updated_at", "paused"} {
		if !reflect.DeepEqual(target[member], before[member]) {
			t.Errorf("%s is %v, was %v", member, target[member], before[member])
		}
	}
	s.deliver(2)
	if len(s.gateway.Posts) != posts || !reflect.DeepEqual(s.read(), slot) {
		t.Errorf("reading published: %v, was %v", s.read(), slot)
	}

	// A later failure is given beside what was read, until a read succeeds.
	s.gateway.AnswerExcerpt(&gatewaytest.Answer{Drop: true})
	target = read()
	if failure(target) != "UNREACHABLE" || reading(target)["description"] == nil {
		t.Fatalf("after a failure: %v", target["gateway_reading"])
	}
	// A paused target is read all the same.
	s.gateway.AnswerExcerpt(nil)
	if _, err := pgtest.Connect(t, s.database.Migrator).Exec(t.Context(),
		`UPDATE publication.gateway_state SET pause = 'IDENTITY_REJECTED'`); err != nil {
		t.Fatal(err)
	}
	if target = read(); target["paused"] == nil || reading(target)["failure"] != nil {
		t.Fatalf("paused: %v", target)
	}

	listed := s.call(http.MethodGet, s.targets, "publisher", "")
	s.require(listed, http.StatusOK, "")
	if listed.body["items"].([]any)[0].(map[string]any)["gateway_reading"] == nil {
		t.Fatalf("the list: %v", listed.body)
	}
}
