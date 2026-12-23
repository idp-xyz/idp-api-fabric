package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"go.idp.xyz/idp-api-fabric/internal/platform/db"
	"go.idp.xyz/idp-api-fabric/internal/platform/db/pgtest"
	"go.idp.xyz/idp-api-fabric/internal/platform/ids"
	governancedb "go.idp.xyz/idp-api-fabric/internal/productgovernance/adapters/postgres"
	"go.idp.xyz/idp-api-fabric/internal/publication/adapters/gatewayclient"
	publicationdb "go.idp.xyz/idp-api-fabric/internal/publication/adapters/postgres"
	publication "go.idp.xyz/idp-api-fabric/internal/publication/application"
)

const fabricIdentity = "spiffe://idp.test/fabric/publisher"

// pki is a test CA, the server certificate of a gateway-fabric endpoint and
// the workload certificate of Fabric, as files.
type pki struct {
	roots              *x509.CertPool
	caFile             string
	server             tls.Certificate
	clientCert, client string
}

func issue(t *testing.T, ca *x509.Certificate, caKey *ecdsa.PrivateKey, template *x509.Certificate) ([]byte, *ecdsa.PrivateKey) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	parent, signer := ca, caKey
	if ca == nil {
		parent, signer = template, key
	}
	der, err := x509.CreateCertificate(rand.Reader, template, parent, &key.PublicKey, signer)
	if err != nil {
		t.Fatal(err)
	}
	return der, key
}

func newPKI(t *testing.T, identity string) pki {
	t.Helper()
	dir := t.TempDir()
	now := time.Now()
	caTemplate := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test CA"}, NotBefore: now.Add(-time.Hour),
		NotAfter: now.Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	caDER, caKey := issue(t, nil, nil, caTemplate)
	ca, _ := x509.ParseCertificate(caDER)
	serverDER, serverKey := issue(t, ca, caKey, &x509.Certificate{SerialNumber: big.NewInt(2), DNSNames: []string{"gateway-fabric.idp.test"},
		NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour), ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}})
	uri, _ := url.Parse(identity)
	clientDER, clientKey := issue(t, ca, caKey, &x509.Certificate{SerialNumber: big.NewInt(3), URIs: []*url.URL{uri},
		NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour), ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}})
	write := func(name, kind string, der []byte) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: kind, Bytes: der}), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	keyDER := func(key *ecdsa.PrivateKey) []byte {
		der, err := x509.MarshalECPrivateKey(key)
		if err != nil {
			t.Fatal(err)
		}
		return der
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca)
	return pki{
		roots: roots, caFile: write("ca.pem", "CERTIFICATE", caDER),
		server:     tls.Certificate{Certificate: [][]byte{serverDER}, PrivateKey: serverKey},
		clientCert: write("client.pem", "CERTIFICATE", clientDER), client: write("client-key.pem", "EC PRIVATE KEY", keyDER(clientKey)),
	}
}

// fakeGateway answers as gateway-fabric of 2d86c43 does where Fabric can see
// it: the key first, then a publication in progress, then the generation of
// the pool, which moves on ACTIVE only. What it does with a route is
// scripted by operation.
type fakeGateway struct {
	mu         sync.Mutex
	generation int
	keys       map[string]string
	latest     map[string]map[string]string
	outcome    map[string]string
	envelopes  []map[string]any
}

func (g *fakeGateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	answer := func(status int, body any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(body)
	}
	if peer := r.TLS.PeerCertificates; len(peer) == 0 || len(peer[0].URIs) != 1 || peer[0].URIs[0].String() != fabricIdentity {
		answer(http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
		return
	}
	if r.Method == http.MethodGet {
		intent := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/v1/route-intents/"), "/status")
		record, found := g.latest[intent]
		if !found {
			answer(http.StatusNotFound, map[string]string{"error": "not_found"})
			return
		}
		answer(http.StatusOK, record)
		return
	}
	raw, _ := io.ReadAll(r.Body)
	var envelope map[string]any
	if err := json.Unmarshal(raw, &envelope); err != nil {
		answer(http.StatusUnprocessableEntity, map[string]string{"error": "invalid", "reason": "schema"})
		return
	}
	intent := envelope["intent"].(map[string]any)
	key, id := envelope["idempotency_key"].(string), intent["intent_id"].(string)
	if body, taken := g.keys[key]; taken {
		if body != string(raw) {
			answer(http.StatusConflict, map[string]string{"error": "conflict", "reason": "idempotency_key_reused"})
			return
		}
		answer(http.StatusAccepted, map[string]string{"intent_id": id, "release_ref": envelope["release_ref"].(string), "state": "DRAFT"})
		return
	}
	if int(intent["expected_generation"].(float64)) != g.generation {
		answer(http.StatusConflict, map[string]string{"error": "conflict", "reason": "generation_conflict"})
		return
	}
	outcome := g.outcome[intent["operation_id"].(string)]
	if outcome == "refuse" {
		answer(http.StatusUnprocessableEntity, map[string]string{"error": "invalid", "reason": "catalog"})
		return
	}
	g.keys[key] = string(raw)
	g.envelopes = append(g.envelopes, envelope)
	state, digest := "ACTIVE", "sha256:"+key
	if outcome != "" {
		state, digest = outcome, ""
	}
	if state == "ACTIVE" {
		g.generation++
	}
	g.latest[id] = map[string]string{"intent_id": id, "release_ref": envelope["release_ref"].(string), "state": state,
		"desired_digest": digest, "observed_digest": digest}
	answer(http.StatusAccepted, map[string]string{"intent_id": id, "release_ref": envelope["release_ref"].(string), "state": "DRAFT"})
}

// settle is the gateway's reconciliation of a route it left uncertain.
func (g *fakeGateway) settle(intent, state string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.latest[intent]["state"] = state
	if state == "ACTIVE" {
		g.generation++
	}
}

type steppedClock struct {
	mu sync.Mutex
	at time.Time
}

func (c *steppedClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.at
}

func (c *steppedClock) pass(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.at = c.at.Add(d)
}

type deliveryFixture struct {
	t        *testing.T
	owner    *pgx.Conn
	delivery *publication.GatewayDelivery
	clock    *steppedClock
	gateway  *fakeGateway
	target   string
	slot     string
	asset    string
	release  string
	check    string
}

var deliveryRoutes = []struct{ operation, method, intent, path string }{
	{"whoami.get", "GET", "gwi-wanbexpress-whoami-get", "/providers/wanbexpress/v1/whoami"},
	{"parcels.create", "POST", "gwi-wanbexpress-parcels-create", "/providers/wanbexpress/v1/parcels"},
	{"parcels.get", "GET", "gwi-wanbexpress-parcels-get", "/providers/wanbexpress/v1/parcels"},
}

func deliveryFor(t *testing.T, identity string, outcomes map[string]string) *deliveryFixture {
	t.Helper()
	config := pgtest.MigratedDatabase(t)
	database, err := db.Open(t.Context(), config.Application)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(database.Close)
	owner := pgtest.Connect(t, config.Migrator)
	keys := newPKI(t, identity)
	gateway := &fakeGateway{keys: map[string]string{}, latest: map[string]map[string]string{}, outcome: outcomes}
	server := httptest.NewUnstartedServer(gateway)
	server.TLS = &tls.Config{Certificates: []tls.Certificate{keys.server}, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: keys.roots,
		MinVersion: tls.VersionTLS13}
	server.StartTLS()
	t.Cleanup(server.Close)
	client, err := gatewayclient.New(gatewayclient.Config{
		Endpoints: map[string]gatewayclient.Endpoint{"wanb-test": {URL: server.URL, ServerName: "gateway-fabric.idp.test", CAFile: keys.caFile}},
		CertFile:  keys.clientCert, KeyFile: keys.client,
	})
	if err != nil {
		t.Fatal(err)
	}
	clock := &steppedClock{at: time.Now().UTC().Truncate(time.Microsecond)}
	delivery, err := publication.NewGatewayDelivery(publication.GatewayDeliveryDependencies{
		Transactions: governancedb.NewTransactions(database.WithinTransaction), Queue: publicationdb.NewGatewayStore(database.Framework),
		Client: client, Clock: clock, IDs: ids.UUIDs{}, Log: slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatal(err)
	}
	s := &deliveryFixture{t: t, owner: owner, delivery: delivery, clock: clock, gateway: gateway,
		target: ids.NewUUID(), slot: ids.NewUUID(), asset: ids.NewUUID(), release: ids.NewUUID(), check: ids.NewUUID()}
	s.place("wanb-test")
	return s
}

// place registers the target of the fixture at the gateway of the key, with
// its routes and an activated slot.
func (s *deliveryFixture) place(key string) {
	s.t.Helper()
	product := ids.NewUUID()
	s.exec(`INSERT INTO publication.target (target_id, product_id, kind, environment, created_at) VALUES ($1, $2, 'GATEWAY_ROUTE', 'sandbox', now())`, s.target, product)
	s.exec(`INSERT INTO publication.gateway_target (target_id, product_id, gateway_key, gateway_pool, gateway_environment, provider_id,
    api_asset_id, configuration_version, credential_binding_ref, upstream_hostname, upstream_port, upstream_tls, configured_at)
VALUES ($1, $2, $4, 'egress-test', 'TEST', 'wanbexpress', $3, 1, 'gatekeeper:wanbexpress-test', 'api-sbx.wanbexpress.com', 80,
        'PLAIN_HTTP_SANDBOX_EXCEPTION', now())`, s.target, product, s.asset, key)
	for i, route := range deliveryRoutes {
		s.exec(`INSERT INTO publication.gateway_route VALUES ($1, $2, $3, $4, $5, $6, 'provider-account-allowlist-v1', 'policy:wanbexpress-sandbox-v1')`,
			s.target, i+1, route.operation, route.method, route.intent, route.path)
	}
	s.exec(`INSERT INTO publication.gateway_state (target_id, known_generation, updated_at) VALUES ($1, 0, now())`, s.target)
	s.exec(`INSERT INTO publication.slot (slot_id, product_id, target_id, api_asset_id, active_release_id, generation) VALUES ($1, $2, $3, $4, NULL, 0)`,
		s.slot, product, s.target, s.asset)
	s.exec(`UPDATE publication.slot SET generation = 1, active_release_id = $2 WHERE slot_id = $1`, s.slot, s.release)
}

func (s *deliveryFixture) exec(statement string, arguments ...any) {
	s.t.Helper()
	if _, err := s.owner.Exec(s.t.Context(), statement, arguments...); err != nil {
		s.t.Fatalf("%s: %v", statement, err)
	}
}

// queue queues the routes of the activation of the slot, as
// ChangeGatewaySlot does.
func (s *deliveryFixture) queue(lines ...int) string {
	s.t.Helper()
	op := ids.NewUUID()
	s.exec(`INSERT INTO publication.operation (operation_id, slot_id, generation, key_digest, action, release_id,
    reason, actor_issuer, actor_subject, occurred_at)
VALUES ($1, $2, 1, $3, 'ACTIVATE', $4, '', 'https://issuer.example', 'publisher', $5)`,
		op, s.slot, strings.Repeat("a", 64), s.release, s.clock.Now())
	for _, line := range lines {
		s.exec(`INSERT INTO publication.gateway_submission (submission_id, target_id, slot_id, operation_id, line, release_id, check_run_id,
    idempotency_key, queued_at, status, next_attempt_at)
VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, 'PENDING', $8)`,
			s.target, s.slot, op, line, s.release, s.check, fmt.Sprintf("fabric-op:%s:%d", op, line), s.clock.Now())
	}
	return op
}

// run steps the delivery as the worker does, letting time pass between
// steps, until nothing is due.
func (s *deliveryFixture) run(steps int) {
	s.t.Helper()
	for range steps {
		if _, err := s.delivery.Step(context.Background()); err != nil {
			s.t.Fatalf("step: %v", err)
		}
		s.clock.pass(31 * time.Second)
	}
}

type routeState struct {
	line                 int
	status, state, error string
	concluded            bool
}

func (s *deliveryFixture) routes() []routeState {
	s.t.Helper()
	rows, err := s.owner.Query(s.t.Context(), `SELECT line, status, coalesce(gateway_state, ''), coalesce(last_error, ''), concluded_at IS NOT NULL
FROM publication.gateway_submission ORDER BY queued_at, line`)
	if err != nil {
		s.t.Fatal(err)
	}
	return must(pgx.CollectRows(rows, func(row pgx.CollectableRow) (routeState, error) {
		var r routeState
		err := row.Scan(&r.line, &r.status, &r.state, &r.error, &r.concluded)
		return r, err
	}))(s.t)
}

func must[T any](value T, err error) func(*testing.T) T {
	return func(t *testing.T) T {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
}

func (s *deliveryFixture) state() (generation int64, pause string) {
	s.t.Helper()
	if err := s.owner.QueryRow(s.t.Context(), `SELECT known_generation, coalesce(pause, '') FROM publication.gateway_state`).Scan(&generation, &pause); err != nil {
		s.t.Fatal(err)
	}
	return generation, pause
}

// The worker hands the routes of a target over one at a time, in the order
// they were queued and then by line, each at the generation the gateway
// reached with the one before, and follows each to ACTIVE before the next.
// What it sends is the envelope of ADR-0009 §4.
func TestTheWorkerHandsTheRoutesOverOneAtATimeAtTheGenerationOfThePool(t *testing.T) {
	s := deliveryFor(t, fabricIdentity, nil)
	op := s.queue(1, 2, 3)
	s.run(12)
	for _, r := range s.routes() {
		if r.status != "SUBMITTED" || r.state != "ACTIVE" || !r.concluded {
			t.Fatalf("routes %+v", s.routes())
		}
	}
	if generation, pause := s.state(); generation != 3 || pause != "" {
		t.Fatalf("generation %d, pause %q", generation, pause)
	}
	if len(s.gateway.envelopes) != 3 {
		t.Fatalf("the gateway took %d envelopes", len(s.gateway.envelopes))
	}
	first, third := s.gateway.envelopes[0], s.gateway.envelopes[2]
	intent := first["intent"].(map[string]any)
	if first["idempotency_key"] != "fabric-op:"+op+":1" || first["release_ref"] != "fabric-release:"+s.release ||
		first["target_id"] != "fabric-target:"+s.target || intent["approval_ref"] != "fabric-release:"+s.release+"/check-run:"+s.check ||
		intent["contract_ref"] != "fabric-asset:"+s.asset || intent["traffic_class"] != "EGRESS" || intent["environment"] != "TEST" ||
		intent["expected_generation"] != float64(0) || third["intent"].(map[string]any)["expected_generation"] != float64(2) {
		t.Fatalf("envelopes %v … %v", first, third)
	}
	var reads int
	if err := s.owner.QueryRow(t.Context(), `SELECT count(*) FROM publication.gateway_readback WHERE gateway_state = 'ACTIVE' AND desired_digest = observed_digest`).Scan(&reads); err != nil || reads != 3 {
		t.Fatalf("%d ACTIVE reads, %v", reads, err)
	}
}

// A refusal ends its route and the next one goes; a generation the gateway
// does not hold pauses the target until its owner confirms one, and the body
// is made again at it; a route left to reconciliation pauses the target until
// the gateway settles it, and moves the generation only if it settles ACTIVE.
func TestTheWorkerPausesWhereTheGenerationOfThePoolIsNotKnown(t *testing.T) {
	s := deliveryFor(t, fabricIdentity, map[string]string{"parcels.create": "refuse", "parcels.get": "UNKNOWN"})
	s.gateway.generation = 5
	s.queue(1, 2, 3)
	s.run(3)
	if generation, pause := s.state(); generation != 0 || pause != "GENERATION_CONFLICT" {
		t.Fatalf("after a generation conflict: %d %q, routes %+v", generation, pause, s.routes())
	}
	if routes := s.routes(); routes[0].status != "PENDING" || routes[0].error != "generation_conflict" {
		t.Fatalf("routes %+v", routes)
	}
	s.exec(`UPDATE publication.gateway_state SET known_generation = 5, pause = NULL`)
	s.run(12)
	routes := s.routes()
	if routes[0].state != "ACTIVE" || routes[1].status != "REJECTED" || routes[1].error != "catalog" || routes[2].state != "UNKNOWN" || routes[2].concluded {
		t.Fatalf("routes %+v", routes)
	}
	if generation, pause := s.state(); generation != 6 || pause != "GENERATION_UNCERTAIN" {
		t.Fatalf("after an uncertain route: %d %q", generation, pause)
	}
	s.gateway.settle("gwi-wanbexpress-parcels-get", "FAILED")
	s.run(3)
	if routes := s.routes(); routes[2].state != "FAILED" || !routes[2].concluded {
		t.Fatalf("routes %+v", routes)
	}
	if generation, pause := s.state(); generation != 6 || pause != "" {
		t.Fatalf("after reconciliation: %d %q", generation, pause)
	}
}

// A gateway that does not know Fabric's identity takes nothing, and the
// target sends nothing until its owner resumes it.
func TestTheWorkerPausesATargetWhoseIdentityTheGatewayRefuses(t *testing.T) {
	s := deliveryFor(t, "spiffe://idp.test/someone/else", nil)
	s.queue(1, 2)
	s.run(4)
	if generation, pause := s.state(); generation != 0 || pause != "IDENTITY_REJECTED" {
		t.Fatalf("%d %q", generation, pause)
	}
	if routes := s.routes(); routes[0].status != "PENDING" || routes[0].error != "HTTP 401" || len(s.gateway.envelopes) != 0 {
		t.Fatalf("routes %+v", routes)
	}
}

// A target whose next route is not due yet leaves the worker to the others,
// though more of its routes are queued behind that one: a pool whose gateway
// does not answer holds up its own routes only. With nothing due anywhere the
// worker has nothing to do, and Run waits.
func TestATargetThatWaitsDoesNotHoldUpTheOthers(t *testing.T) {
	s := deliveryFor(t, fabricIdentity, nil)
	down := *s
	// The lowest identifier of all, so that it comes first where nothing
	// else decides.
	down.target, down.slot, down.asset = "00000000-0000-4000-8000-000000000001", ids.NewUUID(), ids.NewUUID()
	down.place("down-test")
	down.queue(1, 2, 3)
	s.queue(1, 2, 3)
	attempts := func(target string) (sent, tried int) {
		t.Helper()
		if err := s.owner.QueryRow(t.Context(), `SELECT count(*) FILTER (WHERE status = 'SUBMITTED'), coalesce(sum(attempts), 0)
FROM publication.gateway_submission WHERE target_id = $1`, target).Scan(&sent, &tried); err != nil {
			t.Fatal(err)
		}
		return sent, tried
	}
	step := func() bool {
		t.Helper()
		worked, err := s.delivery.Step(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		return worked
	}
	if !step() || !step() {
		t.Fatal("the worker found nothing to do")
	}
	if sent, tried := attempts(down.target); sent != 0 || tried != 1 {
		t.Fatalf("the target whose gateway does not answer: %d sent, %d attempts", sent, tried)
	}
	if sent, _ := attempts(s.target); sent != 1 {
		t.Fatalf("the other target sent %d routes", sent)
	}
	if step() {
		t.Fatal("the worker went on though nothing was due")
	}
	for range 40 {
		step()
		s.clock.pass(time.Second)
	}
	var active int
	if err := s.owner.QueryRow(t.Context(), `SELECT count(*) FROM publication.gateway_submission WHERE target_id = $1 AND gateway_state = 'ACTIVE'`,
		s.target).Scan(&active); err != nil || active != 3 {
		t.Fatalf("%d routes of the other target are ACTIVE, %v", active, err)
	}
	if sent, _ := attempts(down.target); sent != 0 {
		t.Fatalf("%d routes sent to a gateway that does not answer", sent)
	}
}
