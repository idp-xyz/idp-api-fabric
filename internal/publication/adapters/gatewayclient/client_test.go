package gatewayclient_test

import (
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"

	"go.idp.xyz/idp-api-fabric/internal/publication/adapters/gatewayclient/gatewaytest"
	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
)

const excerpt = `{"generation":6,"target":{"format":"idp-ingress-target/v1","gateway_pool":"ingress-test","gateway_environment":"TEST",
"backends":[{"backend_key":"shop","public_hostname":"api.example.test","backend_service_ref":"service:shop/api",
"path_prefixes":["/api"],"methods":[],"handwritten_routes":[{"path":"/api/orders","methods":["GET"]}]}]}}`

func TestAnExcerptIsReadOnlyWhereItIsWhatARegistrationTakes(t *testing.T) {
	changed := func(old, new string) string { return strings.Replace(excerpt, old, new, 1) }
	for name, c := range map[string]struct {
		status      int
		contentType string
		body        string
		want        error
	}{
		"the excerpt":                {200, "application/json", excerpt, nil},
		"an older gateway":           {404, "application/json", `{"error":"not_found"}`, domain.ErrExcerptUnsupported},
		"a refusal":                  {401, "application/json", `{}`, domain.ErrExcerptInvalid},
		"not JSON by its type":       {200, "text/html", excerpt, domain.ErrExcerptInvalid},
		"cut off":                    {200, "application/json", excerpt[:40], domain.ErrExcerptInvalid},
		"two documents":              {200, "application/json", excerpt + `{}`, domain.ErrExcerptInvalid},
		"over the bound":             {200, "application/json", excerpt + strings.Repeat(" ", 1<<20), domain.ErrExcerptInvalid},
		"no generation":              {200, "application/json", changed(`"generation":6,`, ``), domain.ErrExcerptInvalid},
		"another format":             {200, "application/json", changed("target/v1", "target/v2"), domain.ErrExcerptInvalid},
		"a member nobody knows":      {200, "application/json", changed(`"methods":[],`, `"methods":[],"more":1,`), domain.ErrExcerptInvalid},
		"no hand written list":       {200, "application/json", changed(`,"handwritten_routes":[{"path":"/api/orders","methods":["GET"]}]`, ``), domain.ErrExcerptInvalid},
		"no backend":                 {200, "application/json", excerpt[:strings.Index(excerpt, `[{`)] + `[]}}`, domain.ErrExcerptInvalid},
		"a pool of the other kind":   {200, "application/json", changed("ingress-test", "egress-test"), domain.ErrExcerptInvalid},
		"a prefix said twice":        {200, "application/json", changed(`["/api"]`, `["/api","/api"]`), domain.ErrExcerptInvalid},
		"a route method said twice":  {200, "application/json", changed(`["GET"]`, `["GET","GET"]`), domain.ErrExcerptInvalid},
		"a host that is not one":     {200, "application/json", changed("api.example.test", "localhost"), domain.ErrExcerptInvalid},
		"the gateway fails to serve": {503, "application/json", `{}`, errUnreached},
	} {
		t.Run(name, func(t *testing.T) {
			client := gatewaytest.Serve(t, gatewaytest.Identity, map[string]http.Handler{"pool": http.HandlerFunc(
				func(w http.ResponseWriter, r *http.Request) {
					if r.Method != http.MethodGet || r.URL.Path != "/v1/ingress-target" {
						t.Errorf("asked %s %s", r.Method, r.URL.Path)
					}
					w.Header().Set("Content-Type", c.contentType)
					w.WriteHeader(c.status)
					_, _ = io.WriteString(w, c.body)
				})})
			read, err := client.ReadIngressTarget(t.Context(), "pool")
			switch c.want {
			case nil:
				if err != nil || read.Generation != 6 || read.Excerpt == nil || read.Excerpt.Backends[0].Key != "shop" {
					t.Fatalf("%v, %+v", err, read)
				}
			case errUnreached:
				if err == nil || errors.Is(err, domain.ErrExcerptInvalid) || errors.Is(err, domain.ErrExcerptUnsupported) {
					t.Fatalf("got %v", err)
				}
			default:
				if !errors.Is(err, c.want) || read.Excerpt != nil {
					t.Fatalf("got %v, want %v", err, c.want)
				}
			}
		})
	}
}

var errUnreached = errors.New("not reached")
