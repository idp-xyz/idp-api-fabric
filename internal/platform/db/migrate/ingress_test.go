package migrate_test

import (
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"go.idp.xyz/idp-api-fabric/internal/platform/db/migrate"
	"go.idp.xyz/idp-api-fabric/internal/platform/db/pgtest"
	"go.idp.xyz/idp-api-fabric/internal/platform/ids"
)

// A database of the build before, with a gateway route target that has
// published, is brought up to date with every row as it was; the new columns
// say that it is one.
func TestTheUpgradeForIngressLeavesTheRowsOfEgressAsTheyWere(t *testing.T) {
	database := pgtest.FreshDatabase(t)
	conn := pgtest.Connect(t, database.Migrator)
	plan, err := migrate.Plan()
	if err != nil {
		t.Fatal(err)
	}
	before := slices.DeleteFunc(slices.Clone(plan), func(step migrate.Step) bool {
		return step.ID == "publication/005_gateway_ingress_targets" || step.ID == "publication/006_ingress_reading"
	})
	if len(before) != len(plan)-2 {
		t.Fatal("the plan is missing a migration")
	}
	if err := migrate.Apply(t.Context(), conn, quiet, before); err != nil {
		t.Fatal(err)
	}
	product, target, asset, slot, op, release := ids.NewUUID(), ids.NewUUID(), ids.NewUUID(), ids.NewUUID(), ids.NewUUID(), ids.NewUUID()
	for _, statement := range []string{
		fmt.Sprintf(`INSERT INTO publication.target (target_id, product_id, kind, environment, created_at) VALUES ('%s', '%s', 'GATEWAY_ROUTE', 'sandbox', now())`, target, product),
		fmt.Sprintf(`INSERT INTO publication.gateway_target (target_id, product_id, gateway_key, gateway_pool, gateway_environment,
    provider_id, api_asset_id, configuration_version, credential_binding_ref, upstream_hostname, upstream_port, upstream_tls, configured_at)
VALUES ('%s', '%s', 'carrier-test', 'egress-test', 'TEST', 'carrier', '%s', 1, 'gatekeeper:carrier-test', 'api.carrier.test', 443, 'VERIFY_REQUIRED', now())`, target, product, asset),
		fmt.Sprintf(`INSERT INTO publication.gateway_route VALUES ('%s', 1, 'whoami.get', 'GET', 'gwi-carrier-whoami-get', '/providers/carrier/v1/whoami', 'provider-account-allowlist-v1', 'policy:carrier-sandbox-v1')`, target),
		fmt.Sprintf(`INSERT INTO publication.gateway_state (target_id, known_generation, updated_at) VALUES ('%s', 3, now())`, target),
		fmt.Sprintf(`INSERT INTO publication.slot (slot_id, product_id, target_id, api_asset_id, active_release_id, generation) VALUES ('%s', '%s', '%s', '%s', NULL, 0)`, slot, product, target, asset),
		fmt.Sprintf(`UPDATE publication.slot SET generation = 1, active_release_id = '%s' WHERE slot_id = '%s'`, release, slot),
		fmt.Sprintf(`INSERT INTO publication.operation (operation_id, slot_id, generation, key_digest, action, release_id, reason, actor_issuer, actor_subject, occurred_at)
VALUES ('%s', '%s', 1, repeat('a', 64), 'ACTIVATE', '%s', '', 'https://issuer.example', 'publisher', now())`, op, slot, release),
		fmt.Sprintf(`INSERT INTO publication.gateway_submission (submission_id, target_id, slot_id, operation_id, line, release_id, check_run_id, idempotency_key, queued_at, status, next_attempt_at)
VALUES (gen_random_uuid(), '%s', '%s', '%s', 1, '%s', gen_random_uuid(), 'fabric-op:%s:1', now(), 'PENDING', now())`, target, slot, op, release, op),
	} {
		if _, err := conn.Exec(t.Context(), statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	tables := []string{"target", "gateway_target", "gateway_route", "gateway_state", "slot", "operation", "gateway_submission"}
	rows := func(table string) []map[string]any {
		read, err := conn.Query(t.Context(), "SELECT to_jsonb(r) FROM publication."+table+" r")
		if err != nil {
			t.Fatal(err)
		}
		all, err := pgx.CollectRows(read, pgx.RowTo[map[string]any])
		if err != nil || len(all) != 1 {
			t.Fatalf("%s: %v, %d rows", table, err, len(all))
		}
		return all
	}
	was := map[string][]map[string]any{}
	for _, table := range tables {
		was[table] = rows(table)
	}
	if err := migrate.Run(t.Context(), conn, quiet); err != nil {
		t.Fatalf("upgrade: %v", err)
	}
	for _, table := range tables {
		now := rows(table)[0]
		for column, value := range was[table][0] {
			if fmt.Sprint(now[column]) != fmt.Sprint(value) {
				t.Errorf("%s.%s is %v, was %v", table, column, now[column], value)
			}
		}
		var added []string
		for column, value := range now {
			if _, had := was[table][0][column]; !had && value != nil {
				added = append(added, fmt.Sprintf("%s=%v", column, value))
			}
		}
		want := ""
		if table == "gateway_target" {
			want = "kind=GATEWAY_ROUTE"
		}
		if strings.Join(added, ",") != want {
			t.Errorf("%s gained %v", table, added)
		}
	}
}
