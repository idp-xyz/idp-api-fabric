package application

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

const ingressReadEvery = 30 * time.Second

type IngressReaderDependencies struct {
	Transactions ports.Transactions
	Store        ports.IngressReadings
	Client       ports.IngressTargetReader
	Clock        ports.Clock
	Log          *slog.Logger
}

// IngressReader asks the gateway of every ingress target for the excerpt of its
// pool and records what it answers (ADR-0015 §1). It registers, binds and
// publishes nothing.
type IngressReader struct{ deps IngressReaderDependencies }

func NewIngressReader(deps IngressReaderDependencies) (*IngressReader, error) {
	if deps.Transactions == nil || deps.Store == nil || deps.Client == nil || deps.Clock == nil || deps.Log == nil {
		return nil, errors.New("reading ingress targets needs transactions, a store, a client, a clock and a log")
	}
	return &IngressReader{deps: deps}, nil
}

// Run reads at once and then every 30 seconds until the context ends.
func (r *IngressReader) Run(ctx context.Context) {
	every := time.NewTicker(ingressReadEvery)
	defer every.Stop()
	for ctx.Err() == nil {
		if err := r.Step(ctx); err != nil && ctx.Err() == nil {
			r.deps.Log.Error("reading ingress targets failed", "error", err)
		}
		select {
		case <-ctx.Done():
		case <-every.C:
		}
	}
}

// Step reads every ingress target once, each beside the others, so that a
// gateway that does not answer holds none of them up.
func (r *IngressReader) Step(ctx context.Context) error {
	endpoints, err := r.deps.Store.IngressEndpoints(ctx)
	if err != nil {
		return err
	}
	failed := make([]error, len(endpoints))
	var reading sync.WaitGroup
	for i, endpoint := range endpoints {
		reading.Go(func() { failed[i] = r.read(ctx, endpoint) })
	}
	reading.Wait()
	return errors.Join(failed...)
}

// read records one answer. It logs only when the target starts or stops
// failing, or fails for another reason.
func (r *IngressReader) read(ctx context.Context, endpoint ports.IngressEndpoint) error {
	got, readErr := r.deps.Client.ReadIngressTarget(ctx, endpoint.GatewayKey)
	// A read cut off by the end of the process says nothing of the gateway.
	if ctx.Err() != nil {
		return nil
	}
	now := r.deps.Clock.Now().UTC().Truncate(time.Microsecond)
	switch {
	case readErr == nil:
		got.ReadAt = now
	case errors.Is(readErr, domain.ErrExcerptUnsupported):
		got = domain.IngressReading{Failure: domain.ReadingUnsupported, FailedAt: now}
	case errors.Is(readErr, domain.ErrExcerptInvalid):
		got = domain.IngressReading{Failure: domain.ReadingInvalid, FailedAt: now}
	default:
		got = domain.IngressReading{Failure: domain.ReadingUnreachable, FailedAt: now}
	}
	var before domain.IngressReading
	if err := r.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		var err error
		before, err = r.deps.Store.RecordIngressReading(tx, endpoint.TargetID, got)
		return err
	}); err != nil {
		return err
	}
	first := before.ReadAt.IsZero() && before.FailedAt.IsZero()
	switch {
	case !first && before.Failing() == got.Failure:
	case readErr != nil:
		r.deps.Log.Warn("ingress target not read from its gateway", "target_id", endpoint.TargetID, "reason", got.Failure, "error", readErr)
	default:
		r.deps.Log.Info("ingress target read from its gateway", "target_id", endpoint.TargetID)
	}
	return nil
}
