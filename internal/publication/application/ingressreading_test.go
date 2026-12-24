package application_test

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/publication/application"
	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

// silentGateway never answers, and recordingStore says what was written.
type silentGateway struct{ asked chan struct{} }

func (g silentGateway) ReadIngressTarget(ctx context.Context, _ string) (domain.IngressReading, error) {
	g.asked <- struct{}{}
	<-ctx.Done()
	return domain.IngressReading{}, ctx.Err()
}

type recordingStore struct{ recorded *int }

func (recordingStore) IngressEndpoints(context.Context) ([]ports.IngressEndpoint, error) {
	return []ports.IngressEndpoint{{TargetID: "one", GatewayKey: "a"}, {TargetID: "two", GatewayKey: "b"}}, nil
}

func (s recordingStore) RecordIngressReading(context.Context, string, domain.IngressReading) (domain.IngressReading, error) {
	*s.recorded++
	return domain.IngressReading{}, nil
}

type inPlace struct{}

func (inPlace) WithinTransaction(ctx context.Context, run func(context.Context) error) error {
	return run(ctx)
}

type wallClock struct{}

func (wallClock) Now() time.Time { return time.Now() }

// Every gateway is asked beside the others, and the end of the process stops
// the reading at once without recording a failure that is none of theirs.
func TestReadingStopsAtOnceAndRecordsNothingOfIt(t *testing.T) {
	gateway, recorded := silentGateway{asked: make(chan struct{})}, 0
	reader, err := application.NewIngressReader(application.IngressReaderDependencies{
		Transactions: inPlace{}, Store: recordingStore{&recorded}, Client: gateway, Clock: wallClock{},
		Log: slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(t.Context())
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		reader.Run(ctx)
	}()
	for range 2 {
		select {
		case <-gateway.asked:
		case <-time.After(5 * time.Second):
			t.Fatal("a gateway was not asked while another did not answer")
		}
	}
	stop()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("the reader did not stop")
	}
	if recorded != 0 {
		t.Fatalf("%d readings recorded", recorded)
	}
}
