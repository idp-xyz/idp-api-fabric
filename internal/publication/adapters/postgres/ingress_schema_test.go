package postgres_test

import (
	"fmt"
	"testing"

	"go.idp.xyz/idp-api-fabric/internal/platform/db/pgtest"
	"go.idp.xyz/idp-api-fabric/internal/platform/ids"
)

// ingressRows are a target of an ingress pool with a slot and an operation on
// it, as statements.
type ingressRows struct{ product, target, asset, slot, op, release string }

func newIngressRows() ingressRows {
	return ingressRows{ids.NewUUID(), ids.NewUUID(), ids.NewUUID(), ids.NewUUID(), ids.NewUUID(), ids.NewUUID()}
}

func (r ingressRows) targetRow(id, environment string) string {
	return fmt.Sprintf(`INSERT INTO publication.target (target_id, product_id, kind, environment, created_at) VALUES ('%s', '%s', 'GATEWAY_INGRESS', '%s', now())`,
		id, r.product, environment)
}

func (r ingressRows) gatewayRow(id, key, pool, environment string) string {
	return fmt.Sprintf(`INSERT INTO publication.gateway_target (target_id, product_id, kind, gateway_key, gateway_pool, gateway_environment, configuration_version, configured_at)
VALUES ('%s', '%s', 'GATEWAY_INGRESS', '%s', '%s', '%s', 1, now())`, id, r.product, key, pool, environment)
}

func (r ingressRows) backendRow(target, key, environment, asset string) string {
	return fmt.Sprintf(`INSERT INTO publication.ingress_backend (target_id, environment, backend_key, position, public_hostname, backend_service_ref, path_prefixes, methods, handwritten_routes, api_asset_id)
VALUES ('%s', '%s', '%s', 1, 'api.idp.test', 'service:parcels/api', ARRAY['/api'], ARRAY['GET'], '[]', %s)`, target, environment, key, asset)
}

func (r ingressRows) setRow(target, withdrawal, routes string) string {
	return fmt.Sprintf(`INSERT INTO publication.gateway_submission (submission_id, target_id, slot_id, operation_id, release_id, check_run_id,
    idempotency_key, queued_at, status, next_attempt_at, backend_key, withdrawal, routes, acknowledged_closures)
VALUES (gen_random_uuid(), '%s', '%s', '%s', '%s', gen_random_uuid(), 'fabric-op:%s:1', now(), 'PENDING', now(), 'parcels', %s, '%s', '[]')`,
		target, r.slot, r.op, r.release, ids.NewUUID(), withdrawal, routes)
}

func (r ingressRows) statements() []string {
	const oneRoute = `[{"path":"/api","methods":["GET"]}]`
	return []string{
		r.targetRow(r.target, "sandbox"),
		r.gatewayRow(r.target, "ingress-a", "ingress-test", "TEST"),
		r.backendRow(r.target, "parcels", "sandbox", "'"+r.asset+"'"),
		r.backendRow(r.target, "billing", "sandbox", "NULL"),
		fmt.Sprintf(`INSERT INTO publication.gateway_state (target_id, known_generation, updated_at) VALUES ('%s', 0, now())`, r.target),
		fmt.Sprintf(`INSERT INTO publication.slot (slot_id, product_id, target_id, api_asset_id, active_release_id, generation) VALUES ('%s', '%s', '%s', '%s', NULL, 0)`, r.slot, r.product, r.target, r.asset),
		fmt.Sprintf(`UPDATE publication.slot SET generation = 1, active_release_id = '%s' WHERE slot_id = '%s'`, r.release, r.slot),
		fmt.Sprintf(`INSERT INTO publication.operation (operation_id, slot_id, generation, key_digest, action, release_id, reason, actor_issuer, actor_subject, occurred_at)
VALUES ('%s', '%s', 1, repeat('a', 64), 'ACTIVATE', '%s', '', 'https://issuer.example', 'publisher', now())`, r.op, r.slot, r.release),
		r.setRow(r.target, "false", oneRoute),
	}
}

// The tables hold what an ingress target is: its pool is an ingress one and
// it has nothing of a provider; an asset is bound once per environment and a
// bound backend stays; a submission is a whole set, which keeps its routes,
// and a withdrawal is the empty one.
func TestTheGatewayTablesHoldAnIngressTargetToItsPool(t *testing.T) {
	database := pgtest.MigratedDatabase(t)
	app := pgtest.Connect(t, database.Application)
	r := newIngressRows()
	exec := func(statement string) error {
		_, err := app.Exec(t.Context(), statement)
		return err
	}
	for _, statement := range r.statements() {
		if err := exec(statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	other := ids.NewUUID()
	if err := exec(r.targetRow(other, "sandbox")); err != nil {
		t.Fatal(err)
	}
	for name, statement := range map[string]string{
		"a key of the endpoint twice":      r.gatewayRow(other, "ingress-a", "ingress-test", "TEST"),
		"an egress pool":                   r.gatewayRow(other, "ingress-b", "egress-test", "TEST"),
		"a pool of another environment":    r.gatewayRow(other, "ingress-b", "ingress-dev", "TEST"),
		"a provider of an ingress":         fmt.Sprintf(`UPDATE publication.gateway_target SET configuration_version = 2, provider_id = 'carrier' WHERE target_id = '%s'`, r.target),
		"a public address over HTTP":       fmt.Sprintf(`UPDATE publication.gateway_target SET configuration_version = 2, public_base_url = 'http://api.idp.test' WHERE target_id = '%s'`, r.target),
		"an asset bound twice":             fmt.Sprintf(`UPDATE publication.ingress_backend SET api_asset_id = '%s' WHERE backend_key = 'billing'`, r.asset),
		"a bound backend removed":          `DELETE FROM publication.ingress_backend WHERE backend_key = 'parcels'`,
		"a backend renamed":                `UPDATE publication.ingress_backend SET backend_key = 'other' WHERE backend_key = 'billing'`,
		"a backend of another environment": r.backendRow(r.target, "stock", "production", "NULL"),
		"a serving with no count":          `UPDATE publication.ingress_backend SET serving_source = 'FABRIC' WHERE backend_key = 'parcels'`,
		"a release served by hand":         `UPDATE publication.ingress_backend SET serving_source = 'NONE', serving_route_count = 0, serving_read_at = now(), serving_release_id = gen_random_uuid() WHERE backend_key = 'parcels'`,
		"an empty set not said to be one":  r.setRow(r.target, "false", "[]"),
		"a withdrawal with a route":        r.setRow(r.target, "true", `[{"path":"/api","methods":["GET"]}]`),
		"a set with no routes member":      r.setRow(r.target, "false", "{}"),
		"a second set of an operation":     r.setRow(r.target, "true", "[]"),
		"routes rewritten":                 `UPDATE publication.gateway_submission SET routes = '[{"path":"/other","methods":["GET"]}]'`,
		"a line to an ingress target": fmt.Sprintf(`INSERT INTO publication.gateway_submission (submission_id, target_id, slot_id, operation_id, line, release_id, check_run_id, idempotency_key, queued_at, status, next_attempt_at)
VALUES (gen_random_uuid(), '%s', '%s', '%s', 1, '%s', gen_random_uuid(), 'fabric-op:line:1', now(), 'PENDING', now())`, r.target, r.slot, r.op, r.release),
		"more problems than counted":   `UPDATE publication.gateway_submission SET problems = '[{}]', problem_count = 0`,
		"problems that are not listed": `UPDATE publication.gateway_submission SET problem_count = 1`,
	} {
		if err := exec(statement); err == nil {
			t.Errorf("%s was taken", name)
		}
	}
	for _, statement := range []string{
		`DELETE FROM publication.ingress_backend WHERE backend_key = 'billing'`,
		`UPDATE publication.ingress_backend SET api_asset_id = NULL WHERE backend_key = 'parcels'`,
		`DELETE FROM publication.ingress_backend WHERE backend_key = 'parcels'`,
	} {
		if err := exec(statement); err != nil {
			t.Errorf("%s: %v", statement, err)
		}
	}
}
