// Command fabric-portal serves the Engineering Portal behind the internal
// sign-in proxy. That proxy attaches the caller's Fabric API access token
// server-side. Each API call is authorized by fabric-api as that caller.
package main

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"log/slog"
	"mime"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

//go:embed web
var web embed.FS

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	slog.SetDefault(logger)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, logger); err != nil {
		logger.Error("fabric-portal failed", "error", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, logger *slog.Logger) error {
	address := os.Getenv("IDP_FABRIC_PORTAL_HTTP_ADDR")
	if address == "" {
		address = "127.0.0.1:8081"
	}
	origin := os.Getenv("IDP_FABRIC_PORTAL_API_URL")
	if origin == "" {
		origin = "http://127.0.0.1:8080"
	}
	targets, err := parseDebugTargets(os.Getenv(debugTargetsVariable))
	if err != nil {
		return err
	}
	handler, err := newPortal(origin, targets...)
	if err != nil {
		return err
	}
	links, err := parseConsoleLinks(os.Getenv(consoleLinksVariable))
	if err != nil {
		return err
	}
	handler = serveConsoleLinks(links, handler)
	if len(targets) > 0 {
		logger.Info("fabric-portal sends debug requests", "targets", len(targets))
	}
	server := &http.Server{
		Addr: address, Handler: handler,
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second,
		WriteTimeout: 35 * time.Second, IdleTimeout: 60 * time.Second,
	}
	served := make(chan error, 1)
	go func() {
		logger.Info("fabric-portal listening", "address", address)
		served <- server.ListenAndServe()
	}()
	select {
	case err := <-served:
		return err
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdown); err != nil {
			return err
		}
		if err := <-served; !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}

// newPortal serves the portal in front of the Fabric API at origin. It sends
// debug requests only to targets, and none when there are no targets.
func newPortal(origin string, targets ...debugTarget) (http.Handler, error) {
	upstream, err := url.Parse(origin)
	if err != nil || upstream.Hostname() == "" || upstream.Scheme != "http" && upstream.Scheme != "https" ||
		upstream.User != nil || upstream.RawQuery != "" || upstream.ForceQuery || upstream.Fragment != "" ||
		upstream.Path != "" && upstream.Path != "/" {
		return nil, errors.New("IDP_FABRIC_PORTAL_API_URL must be an HTTP(S) origin")
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", staticFile("index.html"))
	for _, name := range []string{
		"access-block-model.js", "access-blocks.js", "access.js", "activity-model.js", "activity-page.js", "activity.js", "app.css", "app.js", "asset-fields.js", "asset-info.js", "asset-model.js",
		"audit-model.js", "audit.js", "board-actions.js", "board-model.js", "board-panels.js", "board.js", "boot.js", "checks.js",
		"code-editor.js", "code-model.js", "code-view.js", "compare.js", "contract-fields.js", "contract-lists.js", "contract-model.js", "contract-search.js", "contract-side.js",
		"contract-view.js", "contract.css", "console-link.js", "date-model.js", "date-range.js", "drag.js", "evidence.js", "favicon.svg", "filters.js",
		"gateway-responses.js", "gateway.js", "import-drop.js", "imports.js", "management-fields.js", "management-targets.js", "management.js",
		"map-model.js", "map.js", "menu.js", "pager.js", "palette.js", "panel.js", "panels.css", "people-model.js", "people-page.js",
		"people.js", "person-model.js", "person.js", "plan-panel.js", "pool.js", "popover.js", "publication.js", "publish-run.js", "publish.js", "reads.js",
		"reference-debug.js", "releases.js", "role-hint.js", "request-history.js", "route-model.js", "scope.js", "settings-view.js", "store.js",
		"table-model.js", "table.js", "tanstack-table.js", "ui.js", "views.css", "workbench.js",
		"ingress-changes.js", "ingress-model.js", "ingress-settings.js", "ingress-setup.js", "ingress-slot.js",
		"publish-app.js", "publish-app-model.js", "publish-app.css",
		"api-history.js", "api-users.js", "help.css", "help-markdown.js", "help-model.js", "help-start.js", "help-view.js", "usage-model.js", "usage-page.js", "usage-parts.js", "usage.css", "usage.js",
	} {
		mux.HandleFunc("GET /"+name, staticFile(name))
	}
	if err := serveHelp(mux); err != nil {
		return nil, err
	}
	proxy := fabricProxy(upstream, portalJSON, nil)
	artifactProxy := fabricProxy(upstream, portalArtifact, nil)

	const product = "/api/v1/products/{product}"
	const workspace = product + "/workspaces/{workspace}"
	const memberships = workspace + "/memberships"
	const roles = product + "/role-assignments"
	const audiences = product + "/audience-configs"
	const audience = audiences + "/{audience}"
	const asset = product + "/assets/{asset}"
	const revision = asset + "/revisions/{revision}"
	const release = asset + "/releases/{release}"
	const target = product + "/publication-targets/{target}"
	const slot = target + "/assets/{asset}"
	const blocks = target + "/access-blocks"
	const gateway = product + "/gateway-route-targets/{target}"
	const route = gateway + "/assets/{asset}"
	const ingress = product + "/ingress-targets/{target}"
	const application = ingress + "/assets/{asset}"
	const binding = ingress + "/backends/{backend}/binding"
	for _, path := range []string{
		"/api/healthz",
		"/api/version",
		"/api/v1/caller",
		"/api/v1/products",
		product,
		product + "/caller",
		product + "/workspaces",
		workspace,
		workspace + "/reviews",
		memberships,
		memberships + "/{membership}",
		roles,
		roles + "/{assignment}",
		audiences,
		audience,
		product + "/assets",
		asset,
		asset + "/revisions",
		revision,
		revision + "/source",
		revision + "/check-runs",
		revision + "/check-runs/{check}",
		revision + "/compatibility",
		revision + "/reviews",
		revision + "/reviews/{review}",
		asset + "/releases",
		release,
		release + "/provenance",
		asset + "/publications",
		product + "/release-board",
		product + "/contract-search",
		product + "/activity",
		product + "/access-blocks",
		product + "/publication-targets",
		target,
		target + "/assets",
		slot,
		slot + "/operations",
		blocks,
		blocks + "/{block}",
		product + "/audit-records",
		product + "/gateway-route-targets",
		gateway,
		route,
		route + "/operations",
		product + "/ingress-targets",
		ingress,
		application,
		application + "/operations",
	} {
		mux.Handle("GET "+path, proxy)
	}
	// Who uses an API, and how they are told of its changes (ADR-0014 §5).
	const consumer = "/api/v1/consumers/{consumer}"
	const grants = asset + "/access-grants"
	const announcements = asset + "/announcements"
	const acknowledgements = announcements + "/{announcement}/acknowledgements"
	for _, path := range []string{
		"/api/v1/consumers", consumer, "/api/v1/caller/access-grants", "/api/v1/caller/announcements",
		product + "/access-requests", grants, grants + "/{grant}", announcements, acknowledgements, asset + "/changelog",
	} {
		mux.Handle("GET "+path, proxy)
	}
	for _, path := range []string{
		"/api/v1/consumers", grants, grants + "/{grant}/transitions", announcements, announcements + "/{announcement}/withdrawal",
		acknowledgements,
	} {
		mux.Handle("POST "+path, proxy)
	}
	mux.Handle("PUT "+consumer, proxy)
	mux.Handle("GET "+revision+"/reference", fabricProxy(upstream, portalReference, targets))
	if len(targets) > 0 {
		mux.Handle("POST "+revision+"/debug-requests", newDebugger(upstream, targets, debugTimeout))
	}
	mux.Handle("POST /portal/prepare-contract", newPreparer())
	mux.Handle("GET "+release+"/artifact", artifactProxy)
	mux.Handle("GET "+slot+"/artifact", artifactProxy)
	// Published documentation, for those who read no revision (ADR-0014 §1).
	mux.Handle("GET "+slot+"/reference", fabricProxy(upstream, portalSlotReference, targets))
	if len(targets) > 0 {
		mux.Handle("POST "+slot+"/debug-requests", newDebugger(upstream, targets, debugTimeout))
	}
	mux.Handle("POST /api/v1/products", proxy)
	mux.Handle("POST "+product+"/workspaces", proxy)
	mux.Handle("POST "+memberships, proxy)
	mux.Handle("POST "+roles, proxy)
	mux.Handle("POST "+audiences, proxy)
	mux.Handle("POST "+product+"/publication-targets", proxy)
	mux.Handle("PUT "+product+"/brand", proxy)
	mux.Handle("PUT "+audience, proxy)
	mux.Handle("DELETE "+audience, proxy)
	mux.Handle("DELETE "+memberships+"/{membership}", proxy)
	mux.Handle("DELETE "+roles+"/{assignment}", proxy)
	// Reviews are read only: since CR-0001 a release is prepared on a check.
	mux.Handle("POST "+product+"/assets", proxy)
	mux.Handle("PATCH "+asset, proxy)
	mux.Handle("POST "+asset+"/lifecycle", proxy)
	mux.Handle("DELETE "+asset, proxy)
	mux.Handle("POST "+asset+"/revisions", proxy)
	mux.Handle("POST "+revision+"/check-runs", proxy)
	mux.Handle("POST "+asset+"/releases", proxy)
	mux.Handle("POST "+asset+"/publish", proxy)
	mux.Handle("POST "+release+"/publish", proxy)
	mux.Handle("POST "+slot+"/operations", proxy)
	mux.Handle("POST "+blocks, proxy)
	mux.Handle("POST "+blocks+"/{block}/clearance", proxy)
	mux.Handle("POST "+product+"/gateway-route-targets", proxy)
	mux.Handle("PUT "+gateway+"/configuration", proxy)
	mux.Handle("POST "+gateway+"/resumption", proxy)
	mux.Handle("POST "+route+"/operations", proxy)
	mux.Handle("POST "+product+"/ingress-targets", proxy)
	mux.Handle("PUT "+ingress+"/configuration", proxy)
	mux.Handle("POST "+ingress+"/resumption", proxy)
	mux.Handle("PUT "+binding, proxy)
	mux.Handle("DELETE "+binding, proxy)
	mux.Handle("POST "+application+"/preview", proxy)
	mux.Handle("POST "+application+"/operations", proxy)

	protected := http.NewCrossOriginProtection().Handler(mux)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
		protected.ServeHTTP(w, r)
	}), nil
}

func staticFile(name string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		http.ServeFileFS(w, r, web, "web/"+name)
	}
}

type portalRepresentation uint8

const (
	portalJSON portalRepresentation = iota
	portalArtifact
	portalReference
	portalSlotReference
)

// fabricProxy forwards to the Fabric API. A reference also lists those of
// targets that serve its product.
func fabricProxy(upstream *url.URL, representation portalRepresentation, targets []debugTarget) http.Handler {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.ResponseHeaderTimeout = 25 * time.Second
	return &httputil.ReverseProxy{
		Transport: transport,
		Rewrite: func(request *httputil.ProxyRequest) {
			request.SetURL(upstream)
			request.Out.URL.Path = strings.TrimPrefix(request.In.URL.Path, "/api")
			request.Out.URL.RawPath = strings.TrimPrefix(request.In.URL.RawPath, "/api")
			// A reference is read under the permissions of the endpoint that
			// has its bytes: a revision's source, or a slot's artifact.
			from := ""
			switch representation {
			case portalReference:
				from = "/source"
			case portalSlotReference:
				from = "/artifact"
			}
			if from != "" {
				request.Out.Method = http.MethodGet
				request.Out.URL.Path = strings.TrimSuffix(request.Out.URL.Path, "/reference") + from
				if request.Out.URL.RawPath != "" {
					request.Out.URL.RawPath = strings.TrimSuffix(request.Out.URL.RawPath, "/reference") + from
				}
			}
			request.Out.Header = make(http.Header)
			for _, header := range []string{"Authorization", "Content-Type", "Accept", "Idempotency-Key", "If-Match"} {
				if value := request.In.Header.Get(header); value != "" {
					request.Out.Header.Set(header, value)
				}
			}
		},
		ModifyResponse: func(response *http.Response) error {
			mediaType, _, _ := mime.ParseMediaType(response.Header.Get("Content-Type"))
			binary := (representation == portalArtifact || representation == portalSlotReference) &&
				response.StatusCode == http.StatusOK && mediaType == "application/octet-stream"
			json := mediaType == "application/json" || mediaType == "application/problem+json"
			if response.StatusCode >= 300 && response.StatusCode < 400 || !binary && !json && response.StatusCode != http.StatusNoContent {
				return errors.New("unexpected response from Fabric API")
			}
			response.Header.Del("Set-Cookie")
			response.Header.Del("Location")
			response.Header.Del("Cache-Control")
			response.Header.Del("Content-Disposition")
			if binary && representation == portalArtifact {
				response.Header.Set("Content-Disposition", `attachment; filename="fabric-release.json"`)
			}
			switch {
			case response.StatusCode != http.StatusOK:
			case representation == portalReference:
				return renderRevisionReference(response, targets)
			case representation == portalSlotReference:
				return renderSlotReference(response, targets)
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			code := "FABRIC_UNAVAILABLE"
			if representation == portalReference || representation == portalSlotReference {
				code = "CONTRACT_REFERENCE_UNAVAILABLE"
			}
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusBadGateway)
			fmt.Fprintf(w, "{\"status\":502,\"error_code\":%q}\n", code)
		},
	}
}
