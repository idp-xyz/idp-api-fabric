// Command fabric-api serves the IDP API Fabric control plane over HTTP.
//
// It reads a database that fabric-migrate has already migrated and never
// executes DDL: the process refuses to start against a schema it does not
// recognise. It verifies management tokens against the management issuer.
// An optional partner listener verifies tokens against its own issuer.
//
// IDP_FABRIC_POSTGRES_DSN is the connection string of the application role:
// the one fabric-migrate grants to, not the one it migrates as. The process
// refuses to start as a role that could change the schema.
//
// IDP_FABRIC_OIDC_ISSUER, IDP_FABRIC_OIDC_AUDIENCE and IDP_FABRIC_OIDC_JWKS_URL
// bind the identity provider: the issuer whose tokens are accepted, the name
// this deployment is addressed by in them, and where the issuer publishes its
// keys. All three are required. On a development machine fabric-devidp stands
// in for the provider and logs the three values to use.
//
// IDP_FABRIC_PLATFORM_ADMIN_SUBJECTS names who administers the platform: a
// JSON array of subjects of that issuer, as in ["alice","ops-bot"]. Only an
// administrator registers a product. An administrator also names an owner of
// a product afterwards, which is how a product whose owner was mistyped is
// repaired, and appoints and dismisses the auditors of a product it does not
// own: it has no other say inside one, and no administrator audits a
// product. Unset, nobody does any of it.
//
// IDP_FABRIC_HTTP_ADDR sets the listen address. The default is loopback only:
// the control plane is private (F02 §4.1), so reaching it from another host is
// a deployment decision, not a default.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	bentooutbox "go.idp.xyz/idp-bento-go/postgres/outbox"

	catalogoutbox "go.idp.xyz/idp-api-fabric/internal/apicatalog/adapters/outbox"
	catalogdb "go.idp.xyz/idp-api-fabric/internal/apicatalog/adapters/postgres"
	catalog "go.idp.xyz/idp-api-fabric/internal/apicatalog/application"
	registryopenapi "go.idp.xyz/idp-api-fabric/internal/contractregistry/adapters/openapi"
	"go.idp.xyz/idp-api-fabric/internal/contractregistry/adapters/openapi/reference"
	registryoutbox "go.idp.xyz/idp-api-fabric/internal/contractregistry/adapters/outbox"
	registrydb "go.idp.xyz/idp-api-fabric/internal/contractregistry/adapters/postgres"
	registry "go.idp.xyz/idp-api-fabric/internal/contractregistry/application"
	accessoutbox "go.idp.xyz/idp-api-fabric/internal/developeraccess/adapters/outbox"
	accessdb "go.idp.xyz/idp-api-fabric/internal/developeraccess/adapters/postgres"
	access "go.idp.xyz/idp-api-fabric/internal/developeraccess/application"
	"go.idp.xyz/idp-api-fabric/internal/platform/buildinfo"
	"go.idp.xyz/idp-api-fabric/internal/platform/db"
	"go.idp.xyz/idp-api-fabric/internal/platform/identity"
	"go.idp.xyz/idp-api-fabric/internal/platform/ids"
	operationsdb "go.idp.xyz/idp-api-fabric/internal/platformoperations/adapters/postgres"
	operations "go.idp.xyz/idp-api-fabric/internal/platformoperations/application"
	operationsdomain "go.idp.xyz/idp-api-fabric/internal/platformoperations/domain"
	checkopenapi "go.idp.xyz/idp-api-fabric/internal/policyreview/adapters/openapi"
	checkoutbox "go.idp.xyz/idp-api-fabric/internal/policyreview/adapters/outbox"
	checkdb "go.idp.xyz/idp-api-fabric/internal/policyreview/adapters/postgres"
	checks "go.idp.xyz/idp-api-fabric/internal/policyreview/application"
	checkdomain "go.idp.xyz/idp-api-fabric/internal/policyreview/domain"
	checkports "go.idp.xyz/idp-api-fabric/internal/policyreview/ports"
	governanceoutbox "go.idp.xyz/idp-api-fabric/internal/productgovernance/adapters/outbox"
	governancedb "go.idp.xyz/idp-api-fabric/internal/productgovernance/adapters/postgres"
	"go.idp.xyz/idp-api-fabric/internal/productgovernance/adapters/static"
	governance "go.idp.xyz/idp-api-fabric/internal/productgovernance/application"
	governancedomain "go.idp.xyz/idp-api-fabric/internal/productgovernance/domain"
	governanceports "go.idp.xyz/idp-api-fabric/internal/productgovernance/ports"
	publicationoutbox "go.idp.xyz/idp-api-fabric/internal/publication/adapters/outbox"
	publicationdb "go.idp.xyz/idp-api-fabric/internal/publication/adapters/postgres"
	publication "go.idp.xyz/idp-api-fabric/internal/publication/application"
	httptransport "go.idp.xyz/idp-api-fabric/internal/transport/http"
)

const (
	defaultAddress  = "127.0.0.1:8080"
	connectTimeout  = 15 * time.Second
	shutdownTimeout = 10 * time.Second
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if err := run(logger); err != nil {
		logger.Error("fabric-api failed", "error", err)
		os.Exit(1)
	}
	logger.Info("fabric-api stopped")
}

// settings is what the process is configured with.
type settings struct {
	address string
	// dsn carries credentials. It comes from the environment only and is
	// never echoed.
	dsn      string
	identity identity.Config
	partner  *partnerSettings
	// administrators are the principals that administer the platform.
	administrators []governancedomain.Principal
}

// readSettings reads the configuration from the environment and refuses what
// the process cannot run with. Nothing is defaulted that decides whom the
// process trusts.
func readSettings(getenv func(string) string) (settings, error) {
	configured := settings{
		address: getenv("IDP_FABRIC_HTTP_ADDR"),
		dsn:     getenv("IDP_FABRIC_POSTGRES_DSN"),
		partner: readPartnerSettings(getenv),
		identity: identity.Config{
			Issuer:   getenv("IDP_FABRIC_OIDC_ISSUER"),
			Audience: getenv("IDP_FABRIC_OIDC_AUDIENCE"),
			JWKSURL:  getenv("IDP_FABRIC_OIDC_JWKS_URL"),
		},
	}
	if configured.address == "" {
		configured.address = defaultAddress
	}
	// A control plane that cannot reach its database, or cannot tell who is
	// calling it, must fail to start, not answer /healthz with nothing
	// behind it.
	for name, value := range map[string]string{
		"IDP_FABRIC_POSTGRES_DSN":  configured.dsn,
		"IDP_FABRIC_OIDC_ISSUER":   configured.identity.Issuer,
		"IDP_FABRIC_OIDC_AUDIENCE": configured.identity.Audience,
		"IDP_FABRIC_OIDC_JWKS_URL": configured.identity.JWKSURL,
	} {
		if value == "" {
			return settings{}, fmt.Errorf("%s is required", name)
		}
	}

	if listed := getenv("IDP_FABRIC_PLATFORM_ADMIN_SUBJECTS"); listed != "" {
		var subjects []string
		if err := json.Unmarshal([]byte(listed), &subjects); err != nil {
			return settings{}, errors.New(`IDP_FABRIC_PLATFORM_ADMIN_SUBJECTS is not a JSON array of subjects, as in ["alice","ops-bot"]`)
		}
		for _, subject := range subjects {
			// An administrator is a principal of the one issuer the process
			// trusts. Nobody else could authenticate as one.
			configured.administrators = append(configured.administrators,
				governancedomain.Principal{Issuer: configured.identity.Issuer, Subject: subject})
		}
	}
	return configured, nil
}

func run(logger *slog.Logger) error {
	configured, err := readSettings(os.Getenv)
	if err != nil {
		return err
	}
	verifier, err := identity.NewVerifier(configured.identity)
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	connectCtx, cancel := context.WithTimeout(ctx, connectTimeout)
	defer cancel()
	database, err := db.Open(connectCtx, configured.dsn)
	if err != nil {
		return err
	}
	defer database.Close()

	handler, err := compose(database, verifier, configured, logger)
	if err != nil {
		return err
	}
	if len(configured.administrators) == 0 {
		logger.Warn("nobody administers the platform: no product can be registered and no auditor appointed or dismissed; see IDP_FABRIC_PLATFORM_ADMIN_SUBJECTS")
	}

	listener, err := net.Listen("tcp", configured.address)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", configured.address, err)
	}
	logger.Info("fabric-api listening", "address", listener.Addr().String(), "build", buildinfo.Current(),
		"issuer", configured.identity.Issuer, "audience", configured.identity.Audience,
		"platform_administrators", len(configured.administrators))
	if handler.partner == nil {
		return serve(ctx, listener, handler)
	}
	partner, err := net.Listen("tcp", configured.partner.address)
	if err != nil {
		_ = listener.Close()
		return fmt.Errorf("listen for partner references: %w", err)
	}
	logger.Info("CargoPai partner reference origin listening", "address", partner.Addr().String())
	ctx, cancelOrigins := context.WithCancel(ctx)
	defer cancelOrigins()
	results := make(chan error, 2)
	go func() { results <- serve(ctx, listener, handler) }()
	go func() { results <- serve(ctx, partner, handler.partner) }()
	first := <-results
	cancelOrigins()
	return errors.Join(first, <-results)
}

// systemClock is the clock of the machine.
type systemClock struct{}

func (systemClock) Now() time.Time { return time.Now() }

// auditTrail is the audit trail of Platform Operations as Product Governance
// records into it. The two contexts do not know each other: this is where
// the port of one meets the use case of the other (F03 §3.2).
type auditTrail struct {
	record *operations.RecordAudit
}

func (a auditTrail) Record(ctx context.Context, entry governanceports.AuditEntry) error {
	// A publish writes its refusals after its transaction (publish.go).
	if holdRefusal(ctx, entry) {
		return nil
	}
	outcome := operationsdomain.OutcomeDenied
	if entry.Allowed {
		outcome = operationsdomain.OutcomeSucceeded
	}
	return a.record.Record(ctx, operations.AuditEntry{
		Actor:         operationsdomain.Actor{Issuer: entry.Actor.Issuer, Subject: entry.Actor.Subject},
		Action:        entry.Action,
		Outcome:       outcome,
		Rule:          entry.Rule,
		ProductID:     string(entry.ProductID),
		ResourceType:  entry.ResourceType,
		ResourceID:    entry.ResourceID,
		CorrelationID: entry.CorrelationID,
	})
}

type apiHandlers struct {
	management http.Handler
	partner    http.Handler
}

func (h *apiHandlers) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.management.ServeHTTP(w, r)
}

// compose wires the bounded contexts to the database and to each other, and
// puts them behind the transport.
//
// Every write of a use case goes through the one transaction owner of the
// process, so the rows of a context, the audit record of Platform Operations
// and the event in the outbox of the framework commit together (INV-13).
func compose(database *db.Database, verifier httptransport.TokenVerifier, configured settings, logger *slog.Logger) (*apiHandlers, error) {
	clock, identifiers := systemClock{}, ids.UUIDs{}

	recordAudit := operations.NewRecordAudit(database, operationsdb.NewAuditRecords(database.Framework), clock, identifiers)
	audit := auditTrail{record: recordAudit}
	transactions := governancedb.NewTransactions(database.WithinTransaction)

	outbox, err := bentooutbox.NewStore(database.Framework)
	if err != nil {
		return nil, fmt.Errorf("bind the outbox: %w", err)
	}
	events, err := governanceoutbox.NewEvents(outbox, clock, identifiers)
	if err != nil {
		return nil, err
	}
	administrators, err := static.NewAdministrators(configured.administrators)
	if err != nil {
		return nil, fmt.Errorf("IDP_FABRIC_PLATFORM_ADMIN_SUBJECTS: %w", err)
	}
	productGovernance, err := governance.New(governance.Dependencies{
		Transactor:      transactions,
		Products:        governancedb.NewProducts(database.Framework),
		Workspaces:      governancedb.NewWorkspaces(database.Framework),
		Roles:           governancedb.NewRoleAssignments(database.Framework),
		Memberships:     governancedb.NewMemberships(database.Framework),
		AudienceConfigs: governancedb.NewAudienceConfigs(database.Framework),
		Administrators:  administrators,
		Issuers:         static.NewIssuers(configured.identity.Issuer),
		Audit:           audit,
		Events:          events,
		Clock:           clock,
		Identifiers:     identifiers,
	})
	if err != nil {
		return nil, err
	}

	revisionHeads, err := registry.NewHeads(registrydb.NewHeads(database.Framework))
	if err != nil {
		return nil, err
	}
	lastChecks, err := checks.NewLatest(checkdb.NewCheckRuns(database.Framework))
	if err != nil {
		return nil, err
	}
	publicationStore := publicationdb.NewStore(database.Framework)
	servedAssets, err := publication.NewAssetUse(publicationStore)
	if err != nil {
		return nil, err
	}
	accessUse, err := access.NewAssetUse(accessdb.NewAssetUse(database.Framework))
	if err != nil {
		return nil, err
	}
	apiCatalog, err := catalog.New(catalog.Dependencies{
		Transactions: transactions,
		Scopes:       catalogScopes{governance: productGovernance},
		Assets:       catalogdb.NewAssets(database.Framework),
		Audit:        audit.recordCatalog,
		Events:       catalogoutbox.NewEvents(outbox, clock, identifiers),
		Clock:        clock,
		Identifiers:  identifiers,
		Overviews:    assetOverviews{heads: revisionHeads, latest: lastChecks},
		Use:          assetUse{heads: revisionHeads, publications: servedAssets, access: accessUse, clock: clock},
	})
	if err != nil {
		return nil, err
	}
	revisionScope := revisionScopes{catalog: apiCatalog, governance: productGovernance}
	revisions := registrydb.NewRevisions(database.Framework)
	registryEvents := registryoutbox.NewEvents(outbox, identifiers)
	contractSearch, err := registry.NewSearch(registry.SearchDependencies{
		Transactions: transactions, Index: registrydb.NewSearchIndex(database.Framework), Revisions: revisions,
		Describe: reference.Index, Clock: clock,
	})
	if err != nil {
		return nil, err
	}
	contractRegistry, err := registry.New(registry.Dependencies{
		Transactions: transactions,
		Scopes:       revisionScope,
		Capture:      registryopenapi.Capture,
		Revisions:    revisions,
		Audit:        audit.recordRevision,
		Events:       registryEvents,
		Indexed:      contractSearch.Index,
		Clock:        clock,
		Identifiers:  identifiers,
	})
	if err != nil {
		return nil, err
	}
	checkedRevisions := checkRevisions{registry: contractRegistry, scopes: revisionScope, bindings: servedAssets}
	checkRuns := checkdb.NewCheckRuns(database.Framework)
	checkEvents := checkoutbox.NewEvents(outbox, identifiers)
	contractChecks, err := checks.NewChecks(checks.Dependencies{
		Transactions: transactions,
		Revisions:    checkedRevisions,
		Checks:       checkRuns,
		Evaluators: map[checkdomain.Specification]checkports.Evaluator{
			checkdomain.OpenAPI: checkopenapi.Evaluator{}, checkdomain.AsyncAPI: checkopenapi.EventEvaluator{},
		},
		Comparators: map[checkdomain.Specification]checkports.Comparator{
			checkdomain.OpenAPI: checkopenapi.Comparator{}, checkdomain.AsyncAPI: checkopenapi.EventComparator{},
		},
		Audit:       audit.recordCheck,
		Events:      checkEvents,
		Clock:       clock,
		Identifiers: identifiers,
	})
	if err != nil {
		return nil, err
	}
	contractReviews, err := checks.NewReviews(checks.ReviewDependencies{
		Revisions: checkedRevisions,
		Checks:    checkRuns,
		Reviews:   checkdb.NewReviews(database.Framework),
	})
	if err != nil {
		return nil, err
	}
	reviewQueue, err := newReviewQueue(database, productGovernance, audit)
	if err != nil {
		return nil, err
	}
	releaseBlocks, err := publication.NewReleaseBlocks(publicationStore)
	if err != nil {
		return nil, err
	}
	releaseScope := releaseAuthority{revisionScopes: revisionScope, checks: contractChecks, reviews: contractReviews, blocks: releaseBlocks, bindings: servedAssets}
	contractReleases, err := registry.NewReleases(registry.ReleaseDependencies{
		Transactions: transactions, Scopes: releaseScope, Revisions: revisions,
		Releases: registrydb.NewReleases(database.Framework), Audit: audit.recordRevision,
		Events: registryEvents, Clock: clock, Identifiers: identifiers,
	})
	if err != nil {
		return nil, err
	}
	authority := publicationAuthority{releaseAuthority: releaseScope, releases: contractReleases, contracts: contractRegistry}
	partnerAccess, partnerVerifier, err := configured.partner.bind(configured.identity.Issuer, authority)
	if err != nil {
		return nil, err
	}
	publications, err := publication.New(publication.Dependencies{
		Transactions: transactions, Store: publicationStore,
		Gateway: publicationdb.NewGatewayStore(database.Framework), GatewayAuthority: authority,
		Authority: authority, Partner: partnerAccess,
		Audit: audit.recordPublication, Enqueue: publicationoutbox.NewEvents(outbox, identifiers).Enqueue,
		Clock: clock, IDs: identifiers,
	})
	if err != nil {
		return nil, err
	}
	auditReading, err := operations.NewReadAudit(operations.ReadAuditDependencies{
		Transactor: database, Scopes: auditScopes{governance: productGovernance},
		Reader: operationsdb.NewAuditReader(database.Framework), Refusals: recordAudit,
	})
	if err != nil {
		return nil, err
	}
	documents, err := publication.NewDocuments(publicationStore)
	if err != nil {
		return nil, err
	}
	developerAccess, err := access.New(access.Dependencies{
		Transactions: transactions, Scopes: accessScopes{governance: productGovernance},
		Assets: accessAssets{catalog: apiCatalog}, Issuers: trustedIssuer(configured.identity.Issuer),
		Consumers: accessdb.NewConsumers(database.Framework), Grants: accessdb.NewGrants(database.Framework),
		Announcements: accessdb.NewAnnouncements(database.Framework),
		Releases:      &accessReleases{documents: documents, releases: contractReleases, checks: contractChecks},
		Audit:         audit.recordAccess, Events: accessoutbox.NewEvents(outbox, identifiers),
		Clock: clock, Identifiers: identifiers,
	})
	if err != nil {
		return nil, err
	}
	management, err := httptransport.NewHandler(httptransport.Config{
		Logger: logger, Build: buildinfo.Current(), Verifier: verifier, Governance: productGovernance, Catalog: apiCatalog, Registry: contractRegistry,
		PolicyReview: policyReview{Checks: contractChecks, Reviews: contractReviews, ReviewQueue: reviewQueue},
		Releases:     contractReleases, Publication: publications, Audit: auditReading,
		DeveloperAccess: developerAccess,
		Workbench: workbench{
			catalog: apiCatalog, governance: productGovernance, registry: registrydb.NewFacts(database.Framework),
			checks: checkRuns, publications: publications, heads: revisionHeads, search: contractSearch,
		},
		Publishing: contractPublisher{
			transactions: transactions, checks: contractChecks, releases: contractReleases,
			publications: publications, audit: audit, limit: publishTimeLimit,
		},
	})
	if err != nil {
		return nil, err
	}
	handler := &apiHandlers{management: management}
	if partnerAccess != nil {
		handler.partner = httptransport.NewPartnerHandler(partnerVerifier, publications, logger)
	}
	return handler, nil
}

// serve answers on listener until ctx is done, then lets in-flight requests
// finish within shutdownTimeout. It returns nil only for that clean stop.
func serve(ctx context.Context, listener net.Listener, handler http.Handler) error {
	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		// A request of this API is small. A caller that takes longer than
		// this to send one is holding a connection, not making a request.
		ReadTimeout: 30 * time.Second,
		IdleTimeout: 60 * time.Second,
	}

	serveResult := make(chan error, 1)
	go func() { serveResult <- server.Serve(listener) }()

	select {
	case err := <-serveResult:
		return err
	case <-ctx.Done():
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
		return fmt.Errorf("shut down: %w", err)
	}
	if err := <-serveResult; !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
