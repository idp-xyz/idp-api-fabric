package postgres_test

import (
	"fmt"
	"testing"

	"go.idp.xyz/idp-api-fabric/internal/platform/db/pgtest"
	"go.idp.xyz/idp-api-fabric/internal/platform/ids"
)

// The gateway tables hold what a gateway route target is to every writer. A
// target has no portal and keeps its gateway, pool, provider and asset; its
// configuration moves a version at a time. A route keeps its line, operation,
// method and intent, and is never removed. A resubmission and a redelivery
// keep the release. A submission keeps what it submits, ends once, and is
// followed after it was sent; a readback is written once.
func TestTheGatewayTablesHoldATargetToItsGateway(t *testing.T) {
	database := pgtest.MigratedDatabase(t)
	app := pgtest.Connect(t, database.Application)
	product, target, asset, slot, op, release := ids.NewUUID(), ids.NewUUID(), ids.NewUUID(), ids.NewUUID(), ids.NewUUID(), ids.NewUUID()
	submission := ids.NewUUID()
	gatewayTarget := func(id, key, pool, environment, tls string) string {
		return fmt.Sprintf(`INSERT INTO publication.gateway_target (target_id, product_id, gateway_key, gateway_pool, gateway_environment,
    provider_id, api_asset_id, configuration_version, credential_binding_ref, upstream_hostname, upstream_port, upstream_tls, configured_at)
VALUES ('%s', '%s', '%s', '%s', '%s', 'wanbexpress', '%s', 1, 'gatekeeper:wanbexpress-test', 'api-sbx.wanbexpress.com', 80, '%s', now())`,
			id, product, key, pool, environment, asset, tls)
	}
	for _, statement := range []string{
		fmt.Sprintf(`INSERT INTO publication.target (target_id, product_id, kind, environment, created_at) VALUES ('%s', '%s', 'GATEWAY_ROUTE', 'sandbox', now())`, target, product),
		gatewayTarget(target, "wanb-test", "egress-test", "TEST", "PLAIN_HTTP_SANDBOX_EXCEPTION"),
		fmt.Sprintf(`INSERT INTO publication.gateway_route VALUES ('%s', 1, 'whoami.get', 'GET', 'gwi-wanbexpress-whoami-get', '/providers/wanbexpress/v1/whoami', 'provider-account-allowlist-v1', 'policy:wanbexpress-sandbox-v1')`, target),
		fmt.Sprintf(`INSERT INTO publication.gateway_state (target_id, known_generation, updated_at) VALUES ('%s', 0, now())`, target),
		fmt.Sprintf(`INSERT INTO publication.slot (slot_id, product_id, target_id, api_asset_id, active_release_id, generation) VALUES ('%s', '%s', '%s', '%s', NULL, 0)`, slot, product, target, asset),
		fmt.Sprintf(`UPDATE publication.slot SET generation = 1, active_release_id = '%s' WHERE slot_id = '%s'`, release, slot),
		fmt.Sprintf(`INSERT INTO publication.operation (operation_id, slot_id, generation, key_digest, action, release_id, reason, actor_issuer, actor_subject, occurred_at)
VALUES ('%s', '%s', 1, repeat('a', 64), 'ACTIVATE', '%s', '', 'https://issuer.example', 'publisher', now())`, op, slot, release),
		fmt.Sprintf(`INSERT INTO publication.gateway_submission (submission_id, target_id, slot_id, operation_id, line, release_id, check_run_id,
    idempotency_key, queued_at, status, next_attempt_at)
VALUES ('%s', '%s', '%s', '%s', 1, '%s', gen_random_uuid(), 'fabric-op:%s:1', now(), 'PENDING', now())`, submission, target, slot, op, release, op),
		fmt.Sprintf(`INSERT INTO publication.operation (operation_id, slot_id, generation, key_digest, action, previous_release_id, release_id, reason, actor_issuer, actor_subject, occurred_at)
VALUES (gen_random_uuid(), '%s', 5, repeat('d', 64), 'REDELIVER', '%s', '%s', 'anew', 'https://issuer.example', 'publisher', now())`, slot, release, release),
		fmt.Sprintf(`UPDATE publication.gateway_route SET authz_profile = 'provider-account-allowlist-v2' WHERE target_id = '%s'`, target),
		fmt.Sprintf(`UPDATE publication.gateway_target SET configuration_version = 2, upstream_tls = 'VERIFY_REQUIRED' WHERE target_id = '%s'`, target),
		fmt.Sprintf(`UPDATE publication.gateway_submission SET body = '\x7b7d', body_digest = repeat('b', 64), expected_generation = 0, attempts = 1 WHERE submission_id = '%s'`, submission),
		fmt.Sprintf(`UPDATE publication.gateway_submission SET status = 'SUBMITTED', gateway_state = 'ACTIVE', concluded_at = now() WHERE submission_id = '%s'`, submission),
		fmt.Sprintf(`INSERT INTO publication.gateway_readback VALUES (gen_random_uuid(), '%s', now(), 200, 'ACTIVE', 'fabric-release:x', 'sha256:d', 'sha256:d')`, submission),
	} {
		if _, err := app.Exec(t.Context(), statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	other := ids.NewUUID()
	for name, statement := range map[string]string{
		"a gateway target with a portal": fmt.Sprintf(`INSERT INTO publication.target (target_id, product_id, kind, audience_config_id, portal_key, audience, environment, created_at)
VALUES ('%s', '%s', 'GATEWAY_ROUTE', gen_random_uuid(), 'engineering', 'internal', 'sandbox', now())`, other, product),
		"a portal target without one":        fmt.Sprintf(`INSERT INTO publication.target (target_id, product_id, environment, created_at) VALUES ('%s', '%s', 'sandbox', now())`, other, product),
		"a second target on the endpoint":    gatewayTarget(target, "wanb-test", "egress-test", "TEST", "VERIFY_REQUIRED"),
		"a pool of another environment":      gatewayTarget(other, "wanb-dev", "egress-dev", "TEST", "VERIFY_REQUIRED"),
		"plain HTTP on PROD":                 gatewayTarget(other, "wanb-prod", "egress-prod", "PROD", "PLAIN_HTTP_SANDBOX_EXCEPTION"),
		"a target moving its pool":           fmt.Sprintf(`UPDATE publication.gateway_target SET configuration_version = 3, gateway_pool = 'egress-test-b' WHERE target_id = '%s'`, target),
		"a configuration skipping a version": fmt.Sprintf(`UPDATE publication.gateway_target SET configuration_version = 4 WHERE target_id = '%s'`, target),
		"a route moving to another intent":   fmt.Sprintf(`UPDATE publication.gateway_route SET intent_id = 'gwi-wanbexpress-other' WHERE target_id = '%s'`, target),
		"a route removed":                    fmt.Sprintf(`DELETE FROM publication.gateway_route WHERE target_id = '%s'`, target),
		"a resubmission of another release": fmt.Sprintf(`INSERT INTO publication.operation (operation_id, slot_id, generation, key_digest, action, previous_release_id, release_id, reason, actor_issuer, actor_subject, occurred_at)
VALUES (gen_random_uuid(), '%s', 2, repeat('c', 64), 'RESUBMIT', '%s', gen_random_uuid(), 'again', 'https://issuer.example', 'publisher', now())`, slot, release),
		"a redelivery of another release": fmt.Sprintf(`INSERT INTO publication.operation (operation_id, slot_id, generation, key_digest, action, previous_release_id, release_id, reason, actor_issuer, actor_subject, occurred_at)
VALUES (gen_random_uuid(), '%s', 6, repeat('e', 64), 'REDELIVER', '%s', gen_random_uuid(), 'anew', 'https://issuer.example', 'publisher', now())`, slot, release),
		"a submission that ends twice":   fmt.Sprintf(`UPDATE publication.gateway_submission SET status = 'STOPPED' WHERE submission_id = '%s'`, submission),
		"a submitted route with no body": fmt.Sprintf(`INSERT INTO publication.gateway_submission (submission_id, target_id, slot_id, operation_id, line, release_id, check_run_id, idempotency_key, queued_at, status, next_attempt_at) VALUES (gen_random_uuid(), '%s', '%s', '%s', 1, '%s', gen_random_uuid(), 'fabric-op:other:1', now(), 'SUBMITTED', now())`, target, slot, op, release),
		"a readback rewritten":           fmt.Sprintf(`UPDATE publication.gateway_readback SET gateway_state = 'FAILED' WHERE submission_id = '%s'`, submission),
	} {
		if _, err := app.Exec(t.Context(), statement); err == nil {
			t.Errorf("%s was taken", name)
		}
	}
}
