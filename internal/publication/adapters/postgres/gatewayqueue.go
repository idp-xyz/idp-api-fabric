package postgres

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

// The worker's side of the gateway tables. Every write holds the lease row
// of the target first and checks the token on it: whoever lost the lease
// writes nothing.

// LeaseTarget leases a target whose next submission is due: the first of its
// queue that has not ended, the one Work returns, is due now, and either the
// target sends or that submission is one whose status is being read. The
// submissions behind it do not count, for nothing can be done for them yet.
// Of several targets the one that has waited longest goes first. A target
// whose lease has not run out is skipped, and so is one another worker is
// leasing at the same time.
func (s *GatewayStore) LeaseTarget(ctx context.Context, now time.Time, lease time.Duration, token string) (string, bool, error) {
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return "", false, err
	}
	var target string
	err = tx.QueryRow(ctx, `UPDATE publication.gateway_state st SET lease_token = $2, lease_until = $1::timestamptz + $3::interval
WHERE st.target_id = (
    SELECT due.target_id FROM publication.gateway_state due
    CROSS JOIN LATERAL (SELECT sub.status, sub.next_attempt_at FROM publication.gateway_submission sub
                        WHERE sub.target_id = due.target_id AND sub.concluded_at IS NULL
                        ORDER BY sub.queued_at, sub.line, sub.submission_id LIMIT 1) head
    WHERE (due.lease_until IS NULL OR due.lease_until < $1)
      AND head.next_attempt_at <= $1 AND (due.pause IS NULL OR head.status = 'SUBMITTED')
    ORDER BY head.next_attempt_at, due.target_id
    LIMIT 1 FOR UPDATE OF due SKIP LOCKED)
RETURNING st.target_id::text`, now, token, lease).Scan(&target)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	return target, err == nil, err
}

// hold locks the lease row of the target for the transaction, provided the
// token still holds it.
func (s *GatewayStore) hold(ctx context.Context, targetID, token string) (domain.GatewayState, error) {
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return domain.GatewayState{}, err
	}
	var state domain.GatewayState
	err = tx.QueryRow(ctx, `SELECT known_generation, coalesce(pause, ''), updated_at FROM publication.gateway_state
WHERE target_id = $1 AND lease_token = $2 FOR UPDATE`, targetID, token).Scan(&state.KnownGeneration, &state.Pause, &state.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.GatewayState{}, ports.ErrLeaseLost
	}
	return state, err
}

func (s *GatewayStore) Work(ctx context.Context, targetID, token string) (ports.GatewayWork, bool, error) {
	state, err := s.hold(ctx, targetID, token)
	if err != nil {
		return ports.GatewayWork{}, false, err
	}
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return ports.GatewayWork{}, false, err
	}
	var work ports.GatewayWork
	var generation *int64
	var product, asset string
	var kind domain.TargetKind
	var createdAt time.Time
	row := tx.QueryRow(ctx, `SELECT `+submissionColumns+`, s.body, s.expected_generation, s.next_attempt_at,
       t.product_id::text, t.kind, t.environment, t.created_at, slot.api_asset_id::text`+submissionFrom+`
JOIN publication.target t ON t.target_id = s.target_id
JOIN publication.slot slot ON slot.slot_id = s.slot_id
WHERE s.target_id = $1 AND s.concluded_at IS NULL
ORDER BY s.queued_at, s.line, s.submission_id LIMIT 1`, targetID)
	var environment string
	work.Submission, err = scanSubmission(row, &work.Body, &generation, &work.NextAt, &product, &kind, &environment, &createdAt, &asset)
	if errors.Is(err, pgx.ErrNoRows) {
		return ports.GatewayWork{}, false, nil
	}
	if err != nil {
		return ports.GatewayWork{}, false, err
	}
	if generation != nil {
		work.Generation = *generation
	}
	work.NextAt = work.NextAt.UTC()
	missing := errors.New("the target of a queued submission is missing")
	if kind == domain.KindGatewayIngress {
		ingress, found, err := s.IngressTarget(ctx, product, targetID, ports.Unlocked)
		if err != nil || !found {
			return ports.GatewayWork{}, false, errors.Join(err, missing)
		}
		ingress.State = state
		work.Ingress, work.AssetID = &ingress, asset
		work.Target = domain.GatewayTarget{Target: ingress.Target, GatewayKey: ingress.GatewayKey, State: state}
		return work, true, nil
	}
	target, found, err := s.GatewayTarget(ctx, product, targetID, ports.Unlocked)
	if err != nil || !found {
		return ports.GatewayWork{}, false, errors.Join(err, missing)
	}
	target.State = state
	work.Target = target
	for _, route := range target.Configuration.Routes {
		if route.Line == work.Submission.Line {
			work.Route = route
		}
	}
	return work, true, nil
}

func (s *GatewayStore) BeginAttempt(ctx context.Context, targetID, token string, work ports.GatewayWork, body []byte, lease time.Duration, at time.Time) error {
	if _, err := s.hold(ctx, targetID, token); err != nil {
		return err
	}
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return err
	}
	digest := sha256.Sum256(body)
	updated, err := tx.Exec(ctx, `UPDATE publication.gateway_submission SET
    body = coalesce(body, $2), body_digest = coalesce(body_digest, $3), expected_generation = coalesce(expected_generation, $4),
    attempts = attempts + 1
WHERE submission_id = $1 AND status = 'PENDING' AND concluded_at IS NULL`,
		work.Submission.ID, body, hex.EncodeToString(digest[:]), work.Generation)
	if err != nil {
		return fmt.Errorf("record a gateway attempt: %w", err)
	}
	if updated.RowsAffected() != 1 {
		return errors.New("the submission ended before it was sent")
	}
	_, err = tx.Exec(ctx, `UPDATE publication.gateway_state SET lease_until = $2::timestamptz + $3::interval WHERE target_id = $1`,
		targetID, at, lease)
	return err
}

// refusedProblems are the columns that keep what the gateway listed when it
// refused a set, null for anything else.
func refusedProblems(submission domain.Submission, outcome domain.SubmitOutcome, answer domain.SubmitAnswer) (problems, count any, err error) {
	if submission.Line != 0 || outcome != domain.Refused || len(answer.Problems) == 0 {
		return nil, nil, nil
	}
	listed := slices.Clone(answer.Problems[:min(len(answer.Problems), domain.MaxRouteProblems)])
	for i := range listed {
		listed[i] = domain.RouteProblem{Reason: clip(listed[i].Reason), Path: clip(listed[i].Path), Method: clip(listed[i].Method)}
	}
	encoded, err := json.Marshal(listed)
	return encoded, max(answer.ProblemCount, len(listed)), err
}

// clip keeps what is recorded of an answer short and printable.
func clip(text string) string {
	if len(text) <= 200 {
		return text
	}
	for cut := 200; cut > 0; cut-- {
		if utf8.RuneStart(text[cut]) {
			return text[:cut]
		}
	}
	return ""
}

func (s *GatewayStore) RecordSubmit(ctx context.Context, targetID, token string, submission domain.Submission, result ports.SubmitResult) error {
	state, err := s.hold(ctx, targetID, token)
	if err != nil {
		return err
	}
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return err
	}
	answer := result.Answer
	reason := answer.Reason
	if reason == "" && answer.Status != 0 {
		reason = fmt.Sprintf("HTTP %d", answer.Status)
	}
	var statement string
	var arguments []any
	pause := domain.PauseReason("")
	switch result.Outcome {
	case domain.Taken:
		statement = `UPDATE publication.gateway_submission SET status = 'SUBMITTED', gateway_state = NULLIF($2, ''),
    next_attempt_at = $3, last_error = NULL WHERE submission_id = $1`
		arguments = []any{submission.ID, answer.State, result.NextAt}
	case domain.Refused, domain.Stop:
		ended := "REJECTED"
		if result.Outcome == domain.Stop {
			ended = "STOPPED"
		}
		problems, count, err := refusedProblems(submission, result.Outcome, answer)
		if err != nil {
			return err
		}
		statement = `UPDATE publication.gateway_submission SET status = $2, last_error = $3, concluded_at = $4,
    problems = $5, problem_count = $6 WHERE submission_id = $1`
		arguments = []any{submission.ID, ended, clip(reason), result.At, problems, count}
	case domain.PauseConflict:
		// The gateway did not take the key: the body is made again at the
		// generation confirmed when the target is resumed.
		statement = `UPDATE publication.gateway_submission SET body = NULL, body_digest = NULL, expected_generation = NULL,
    next_attempt_at = $2, last_error = $3 WHERE submission_id = $1`
		arguments = []any{submission.ID, result.NextAt, clip(reason)}
		pause = domain.PauseGenerationConflict
	default:
		statement = `UPDATE publication.gateway_submission SET next_attempt_at = $2, last_error = $3 WHERE submission_id = $1`
		arguments = []any{submission.ID, result.NextAt, clip(reason)}
		if result.Outcome == domain.PauseIdentity {
			pause = domain.PauseIdentityRejected
		}
	}
	if _, err := tx.Exec(ctx, statement, arguments...); err != nil {
		return fmt.Errorf("record a gateway answer: %w", err)
	}
	if pause != "" && state.Pause == "" {
		_, err = tx.Exec(ctx, `UPDATE publication.gateway_state SET pause = $2, updated_at = $3 WHERE target_id = $1`, targetID, string(pause), result.At)
	}
	return err
}

func (s *GatewayStore) RecordRead(ctx context.Context, targetID, token string, submission domain.Submission, read domain.StatusRead, nextAt time.Time) error {
	state, err := s.hold(ctx, targetID, token)
	if err != nil {
		return err
	}
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return err
	}
	if read.HTTPStatus == 0 {
		_, err = tx.Exec(ctx, `UPDATE publication.gateway_submission SET next_attempt_at = $2, last_error = 'the status was not read'
WHERE submission_id = $1`, submission.ID, nextAt)
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO publication.gateway_readback
    (readback_id, submission_id, read_at, http_status, gateway_state, release_ref, desired_digest, observed_digest)
VALUES (gen_random_uuid(), $1, $2, $3, NULLIF($4, ''), NULLIF($5, ''), NULLIF($6, ''), NULLIF($7, ''))`,
		submission.ID, read.At, read.HTTPStatus, clip(read.State), clip(read.ReleaseRef), clip(read.DesiredDigest), clip(read.ObservedDigest)); err != nil {
		return fmt.Errorf("record a gateway read: %w", err)
	}
	if read.HTTPStatus != 200 {
		_, err = tx.Exec(ctx, `UPDATE publication.gateway_submission SET next_attempt_at = $2, last_error = $3 WHERE submission_id = $1`,
			submission.ID, nextAt, fmt.Sprintf("the status read answered HTTP %d", read.HTTPStatus))
		return err
	}
	if read.ReleaseRef != domain.ReleaseRef(submission.ReleaseID) {
		// The intent was submitted again after this one: what the gateway
		// says of it is not this submission's any more.
		_, err = tx.Exec(ctx, `UPDATE publication.gateway_submission SET read_at = $2, concluded_at = $2,
    last_error = 'a later submission of the intent was read' WHERE submission_id = $1`, submission.ID, read.At)
		return err
	}
	settled := domain.Settled(read.State)
	if _, err := tx.Exec(ctx, `UPDATE publication.gateway_submission SET gateway_state = $2, read_at = $3, next_attempt_at = $4,
    last_error = NULL, concluded_at = CASE WHEN $5 THEN $3::timestamptz END WHERE submission_id = $1`,
		submission.ID, read.State, read.At, nextAt, settled); err != nil {
		return fmt.Errorf("record a gateway state: %w", err)
	}
	next := state
	switch {
	case settled:
		if read.State == "ACTIVE" {
			next.KnownGeneration++
		}
		if next.Pause == domain.PauseGenerationUncertain {
			next.Pause = ""
		}
	case domain.Uncertain(read.State) && next.Pause == "":
		next.Pause = domain.PauseGenerationUncertain
	}
	if next == state {
		return nil
	}
	_, err = tx.Exec(ctx, `UPDATE publication.gateway_state SET known_generation = $2, pause = NULLIF($3, ''), updated_at = $4
WHERE target_id = $1`, targetID, next.KnownGeneration, string(next.Pause), read.At)
	return err
}

// RecordStatus reads a set as RecordRead reads a route, with two
// differences: a publication is known by the idempotency key it was made
// with, and the gateway says the generation of its pool and what the backend
// serves, which are taken instead of counted.
func (s *GatewayStore) RecordStatus(ctx context.Context, targetID, token string, submission domain.Submission,
	status domain.RouteSetStatus, nextAt time.Time) error {
	state, err := s.hold(ctx, targetID, token)
	if err != nil {
		return err
	}
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return err
	}
	retry := func(cause string) error {
		_, err := tx.Exec(ctx, `UPDATE publication.gateway_submission SET next_attempt_at = $2, last_error = $3
WHERE submission_id = $1`, submission.ID, nextAt, cause)
		return err
	}
	if status.HTTPStatus == 0 {
		return retry("the status was not read")
	}
	latest := domain.GatewayLatest{}
	if status.Latest != nil {
		latest = *status.Latest
	}
	if _, err := tx.Exec(ctx, `INSERT INTO publication.gateway_readback
    (readback_id, submission_id, read_at, http_status, gateway_state, release_ref, desired_digest, observed_digest)
VALUES (gen_random_uuid(), $1, $2, $3, NULLIF($4, ''), NULLIF($5, ''), NULLIF($6, ''), NULLIF($7, ''))`,
		submission.ID, status.At, status.HTTPStatus, clip(latest.State), clip(latest.ReleaseRef),
		clip(latest.DesiredDigest), clip(latest.ObservedDigest)); err != nil {
		return fmt.Errorf("record a gateway read: %w", err)
	}
	switch {
	case status.HTTPStatus != 200:
		return retry(fmt.Sprintf("the status read answered HTTP %d", status.HTTPStatus))
	case status.Latest == nil:
		return retry("the gateway holds no publication of the backend")
	}
	settled := domain.Settled(latest.State)
	if latest.IdempotencyKey != submission.IdempotencyKey {
		if _, err := tx.Exec(ctx, `UPDATE publication.gateway_submission SET read_at = $2, concluded_at = $2,
    last_error = 'a later publication of the backend was read' WHERE submission_id = $1`, submission.ID, status.At); err != nil {
			return err
		}
	} else if _, err := tx.Exec(ctx, `UPDATE publication.gateway_submission SET gateway_state = $2, read_at = $3,
    next_attempt_at = $4, last_error = NULL, concluded_at = CASE WHEN $5 THEN $3::timestamptz END WHERE submission_id = $1`,
		submission.ID, latest.State, status.At, nextAt, settled); err != nil {
		return fmt.Errorf("record a gateway state: %w", err)
	}
	next := state
	switch {
	case settled:
		next.KnownGeneration = status.Generation
		if next.Pause == domain.PauseGenerationUncertain {
			next.Pause = ""
		}
		// Where nothing is served the gateway still names the withdrawal
		// that took it away, which is no release that serves.
		release := ""
		if status.Serving.Source == domain.ServingFabric {
			release = domain.ReleaseOfRef(status.Serving.ReleaseRef)
		}
		if _, err := tx.Exec(ctx, `UPDATE publication.ingress_backend SET serving_source = $3, serving_release_id = NULLIF($4, '')::uuid,
    serving_route_count = $5, serving_read_at = $6 WHERE target_id = $1 AND backend_key = $2`,
			targetID, submission.BackendKey, status.Serving.Source, release,
			status.Serving.RouteCount, status.At); err != nil {
			return fmt.Errorf("record what a backend serves: %w", err)
		}
	case domain.Uncertain(latest.State) && next.Pause == "":
		next.Pause = domain.PauseGenerationUncertain
	}
	if next == state {
		return nil
	}
	_, err = tx.Exec(ctx, `UPDATE publication.gateway_state SET known_generation = $2, pause = NULLIF($3, ''), updated_at = $4
WHERE target_id = $1`, targetID, next.KnownGeneration, string(next.Pause), status.At)
	return err
}

func (s *GatewayStore) RecordReported(ctx context.Context, targetID, token string, generation int64) error {
	if _, err := s.hold(ctx, targetID, token); err != nil {
		return err
	}
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE publication.gateway_state SET reported_generation = $2 WHERE target_id = $1`, targetID, generation)
	return err
}

func (s *GatewayStore) ReleaseLease(ctx context.Context, targetID, token string) error {
	tx, err := s.db.RequireExecutor(ctx)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE publication.gateway_state SET lease_token = NULL, lease_until = NULL
WHERE target_id = $1 AND lease_token = $2`, targetID, token)
	return err
}
