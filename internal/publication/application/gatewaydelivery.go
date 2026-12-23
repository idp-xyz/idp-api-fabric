package application

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

// The pace of delivery (ADR-0009 §6, §7). A send that got no answer, or found
// the pool busy, is sent again after 1 second, doubling to 5 minutes, and is
// never given up: from the twelfth attempt on, every attempt is an alert. The
// status of a submitted route is read after 1 second, then at twice the time
// since the last read up to 30 seconds; a route the gateway left to its
// reconciliation is read every minute.
const (
	gatewayLease        = 2 * time.Minute
	gatewayIdle         = time.Second
	gatewayRetryCeiling = 5 * time.Minute
	gatewayReadCeiling  = 30 * time.Second
	gatewayUncertain    = time.Minute
	gatewayAlertAfter   = 12
	// gatewaySteps bounds what one lease does before it is let go, so that
	// a busy target does not keep the others waiting.
	gatewaySteps = 32
)

type GatewayDeliveryDependencies struct {
	Transactions ports.Transactions
	Queue        ports.GatewayQueue
	Client       ports.GatewayClient
	Clock        ports.Clock
	IDs          ports.Identifiers
	Log          *slog.Logger
}

// GatewayDelivery hands the queued routes of gateway route targets to the
// gateway and follows each to its end. A target sends one route at a time, in
// the order its operations queued them and then by line: the gateway takes
// one publication of a pool at a time and moves its generation on ACTIVE
// only.
type GatewayDelivery struct{ deps GatewayDeliveryDependencies }

func NewGatewayDelivery(deps GatewayDeliveryDependencies) (*GatewayDelivery, error) {
	if deps.Transactions == nil || deps.Queue == nil || deps.Client == nil || deps.Clock == nil || deps.IDs == nil || deps.Log == nil {
		return nil, errors.New("gateway delivery needs transactions, a queue, a client, a clock, identifiers and a log")
	}
	return &GatewayDelivery{deps: deps}, nil
}

// Run delivers until the context ends.
func (d *GatewayDelivery) Run(ctx context.Context) {
	for ctx.Err() == nil {
		worked, err := d.Step(ctx)
		if err != nil && ctx.Err() == nil {
			d.deps.Log.Error("gateway delivery failed", "error", err)
		}
		if worked && err == nil {
			continue
		}
		select {
		case <-ctx.Done():
		case <-time.After(gatewayIdle):
		}
	}
}

// Step leases a target with something due, does what is due for it and lets
// it go. It reports whether there was a target to work on.
func (d *GatewayDelivery) Step(ctx context.Context) (bool, error) {
	token := d.deps.IDs.NewID()
	var target string
	var found bool
	err := d.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		var err error
		target, found, err = d.deps.Queue.LeaseTarget(tx, d.now(), gatewayLease, token)
		return err
	})
	if err != nil || !found {
		return false, err
	}
	defer func() {
		// The lease is let go even when the step ends with the context.
		release := context.WithoutCancel(ctx)
		if err := d.deps.Transactions.WithinTransaction(release, func(tx context.Context) error {
			return d.deps.Queue.ReleaseLease(tx, target, token)
		}); err != nil {
			d.deps.Log.Warn("gateway lease not released", "target_id", target, "error", err)
		}
	}()
	for range gatewaySteps {
		var work ports.GatewayWork
		var due bool
		if err := d.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
			var err error
			work, due, err = d.deps.Queue.Work(tx, target, token)
			return err
		}); err != nil {
			return true, err
		}
		now := d.now()
		if !due || work.NextAt.After(now) {
			return true, nil
		}
		switch work.Submission.Status {
		case domain.SubmissionSubmitted:
			err = d.read(ctx, target, token, work, now)
		case domain.SubmissionPending:
			if work.Target.State.Pause != "" {
				return true, nil
			}
			err = d.send(ctx, target, token, work, now)
		default:
			return true, nil
		}
		if err != nil {
			return true, err
		}
	}
	return true, nil
}

// send hands a submission to the gateway. Its body is made once, at the
// generation known when it is first sent, and recorded before it goes out;
// every retry sends the same body under the same key.
func (d *GatewayDelivery) send(ctx context.Context, target, token string, work ports.GatewayWork, now time.Time) error {
	body := work.Body
	if len(body) == 0 {
		work.Generation = work.Target.State.KnownGeneration
		made, err := envelope(work)
		if err != nil {
			return err
		}
		body = made
	}
	if err := d.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		return d.deps.Queue.BeginAttempt(tx, target, token, work, body, gatewayLease, now)
	}); err != nil {
		return err
	}
	attempts := work.Submission.Attempts + 1
	var answer domain.SubmitAnswer
	var err error
	if work.Ingress != nil {
		answer, err = d.deps.Client.SubmitSet(ctx, work.Target.GatewayKey, work.Submission.BackendKey, body)
	} else {
		answer, err = d.deps.Client.Submit(ctx, work.Target.GatewayKey, body)
	}
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		answer = domain.SubmitAnswer{Reason: "no answer: " + err.Error()}
	}
	at := d.now()
	result := ports.SubmitResult{Answer: answer, Outcome: answer.Outcome(), At: at}
	log := d.deps.Log.With("target_id", target, "submission_id", work.Submission.ID, "line", work.Route.Line,
		"idempotency_key", work.Submission.IdempotencyKey, "status", answer.Status, "reason", answer.Reason, "attempts", attempts)
	switch result.Outcome {
	case domain.Taken:
		result.NextAt = at.Add(time.Second)
	case domain.Again:
		result.NextAt = at.Add(retryDelay(attempts))
		if attempts >= gatewayAlertAfter {
			log.Error("gateway submission keeps failing")
		}
	case domain.PauseConflict:
		result.NextAt = at
		log.Error("gateway route target paused: the gateway holds another generation")
	case domain.PauseIdentity:
		result.NextAt = at.Add(retryDelay(attempts))
		log.Error("gateway route target paused: the gateway refused Fabric's identity")
	case domain.Stop:
		log.Error("gateway submission stopped: the gateway says Fabric sent something wrong")
	case domain.Refused:
		log.Warn("gateway refused a route")
	}
	// The owner of an ingress target that counted the generation wrong is
	// told what the pool holds, as far as one read says.
	var reported *int64
	if work.Ingress != nil && result.Outcome == domain.PauseConflict {
		if status, err := d.deps.Client.SetStatus(ctx, work.Target.GatewayKey, work.Submission.BackendKey); err != nil || status.HTTPStatus != 200 {
			d.deps.Log.Warn("gateway generation not read", "target_id", target, "http_status", status.HTTPStatus, "error", err)
		} else {
			reported = &status.Generation
		}
	}
	return d.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		if err := d.deps.Queue.RecordSubmit(tx, target, token, work.Submission, result); err != nil || reported == nil {
			return err
		}
		return d.deps.Queue.RecordReported(tx, target, token, *reported)
	})
}

// envelope is the body of the first send of a submission.
func envelope(work ports.GatewayWork) ([]byte, error) {
	if work.Ingress == nil {
		return domain.Envelope(work.Target, work.Route, work.Submission, work.Generation)
	}
	backend, found := work.Ingress.Backend(work.Submission.BackendKey)
	if !found {
		return nil, domain.ErrBackendNotFound
	}
	return domain.RouteSetEnvelope(*work.Ingress, backend, work.AssetID, work.Submission, work.Generation)
}

// readSet reads what the gateway says of the backend a set went to and
// records it.
func (d *GatewayDelivery) readSet(ctx context.Context, target, token string, work ports.GatewayWork) error {
	status, err := d.deps.Client.SetStatus(ctx, work.Target.GatewayKey, work.Submission.BackendKey)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		d.deps.Log.Warn("gateway status not read", "target_id", target, "submission_id", work.Submission.ID, "error", err)
		status = domain.RouteSetStatus{}
	}
	status.At = d.now()
	next := status.At.Add(readDelay(work.Submission.ReadAt, status.At))
	if latest := status.Latest; latest != nil && latest.IdempotencyKey == work.Submission.IdempotencyKey && domain.Uncertain(latest.State) {
		next = status.At.Add(gatewayUncertain)
		d.deps.Log.Error("gateway set of routes left to reconciliation; the target is paused until it settles",
			"target_id", target, "submission_id", work.Submission.ID, "state", latest.State)
	}
	return d.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		return d.deps.Queue.RecordStatus(tx, target, token, work.Submission, status, next)
	})
}

// read reads the gateway's status of a submitted route and records it.
func (d *GatewayDelivery) read(ctx context.Context, target, token string, work ports.GatewayWork, now time.Time) error {
	if work.Ingress != nil {
		return d.readSet(ctx, target, token, work)
	}
	read, err := d.deps.Client.Status(ctx, work.Target.GatewayKey, work.Route.IntentID)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		d.deps.Log.Warn("gateway status not read", "target_id", target, "submission_id", work.Submission.ID, "error", err)
		read = domain.StatusRead{}
	}
	read.At = d.now()
	next := read.At.Add(readDelay(work.Submission.ReadAt, read.At))
	if domain.Uncertain(read.State) {
		next = read.At.Add(gatewayUncertain)
		d.deps.Log.Error("gateway route left to reconciliation; the target is paused until it settles",
			"target_id", target, "submission_id", work.Submission.ID, "state", read.State)
	}
	return d.deps.Transactions.WithinTransaction(ctx, func(tx context.Context) error {
		return d.deps.Queue.RecordRead(tx, target, token, work.Submission, read, next)
	})
}

func retryDelay(attempts int) time.Duration {
	if attempts < 1 {
		attempts = 1
	}
	delay := time.Second << min(attempts-1, 9)
	return min(delay, gatewayRetryCeiling)
}

func readDelay(last, now time.Time) time.Duration {
	if last.IsZero() {
		return time.Second
	}
	return max(time.Second, min(2*now.Sub(last), gatewayReadCeiling))
}

func (d *GatewayDelivery) now() time.Time { return d.deps.Clock.Now().UTC().Truncate(time.Microsecond) }
