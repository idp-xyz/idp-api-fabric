package http

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The operations of largerBodies take their bound from a caller whose token
// verifies, and 64 KiB from anybody else; the contract says so of each of
// them and of no other.
func TestEveryLargerBodyHasItsBoundAndOnlyForAKnownCaller(t *testing.T) {
	const id = "5a0d8c1e-0000-4000-8000-000000000001"
	product := "/v1/products/" + id
	asset := product + "/assets/" + id
	target := product + "/ingress-targets"
	cases := map[string]struct {
		method, path string
		limit        int
	}{
		"POST /v1/products/{product_id}/assets/{api_asset_id}/revisions":                     {http.MethodPost, asset + "/revisions", 1572864},
		"POST /v1/products/{product_id}/ingress-targets":                                     {http.MethodPost, target, 1 << 20},
		"PUT /v1/products/{product_id}/ingress-targets/{ingress_target_id}/configuration":    {http.MethodPut, target + "/" + id + "/configuration", 1 << 20},
		"POST /v1/products/{product_id}/assets/{api_asset_id}/publish":                       {http.MethodPost, asset + "/publish", 256 << 10},
		"POST /v1/products/{product_id}/assets/{api_asset_id}/releases/{release_id}/publish": {http.MethodPost, asset + "/releases/" + id + "/publish", 256 << 10},
		"POST /v1/products/{product_id}/ingress-targets/{ingress_target_id}/assets/{api_asset_id}/operations": {
			http.MethodPost, target + "/" + id + "/assets/" + id + "/operations", 256 << 10},
	}
	if len(cases) != len(largerBodies) {
		t.Errorf("%d operations take a larger body, %d are tried", len(largerBodies), len(cases))
	}

	contract, err := loadContract()
	if err != nil {
		t.Fatal(err)
	}
	for path, item := range contract.Paths.Map() {
		for method, operation := range item.Operations() {
			c, larger := cases[method+" "+path]
			said := strings.Join(strings.Fields(operation.Description), " ")
			switch {
			case larger && !strings.Contains(said, fmt.Sprintf("The request body of this operation may be %d bytes", c.limit)):
				t.Errorf("the contract does not say the bound of %s %s", method, path)
			case !larger && strings.Contains(said, "The request body of this operation may be"):
				t.Errorf("the contract says a larger bound of %s %s, which has none", method, path)
			}
		}
	}

	// A body of the size that no operation takes as it is, so that what is
	// read of it is refused before any use case.
	body := func(size int) string { return `{"unknown":"` + strings.Repeat("x", size-14) + `"}` }
	s := newService(t)
	for pattern, c := range cases {
		t.Run(pattern, func(t *testing.T) {
			if got := largerBodies[pattern]; got != int64(c.limit) {
				t.Fatalf("the bound is %d, want %d", got, c.limit)
			}
			send := func(token string, size int) *httptest.ResponseRecorder {
				return s.do(t, call{Method: c.method, Target: c.path, Token: token, Body: body(size),
					Header: map[string]string{"Idempotency-Key": "bounds"}})
			}
			if got := send(alice.Subject, c.limit); got.Code != http.StatusBadRequest {
				t.Errorf("a body of the bound: %d %.300s", got.Code, got.Body)
			}
			over := send(alice.Subject, c.limit+1)
			if over.Code != http.StatusRequestEntityTooLarge || !strings.Contains(over.Body.String(), fmt.Sprintf("larger than %d bytes", c.limit)) {
				t.Errorf("a body over the bound: %d %.300s", over.Code, over.Body)
			}
			for token, want := range map[string]int{"": http.StatusUnauthorized, "mallory": http.StatusUnauthorized, "down": http.StatusServiceUnavailable} {
				if got := send(token, requestBodyMaxBytes+1); got.Code != want {
					t.Errorf("token %q: %d %.300s, want %d", token, got.Code, got.Body, want)
				}
				// Without a length given ahead the body is read up to the
				// smaller bound and no further.
				request := httptest.NewRequest(c.method, c.path, io.MultiReader(strings.NewReader(body(c.limit))))
				request.Header.Set("Content-Type", "application/json")
				request.Header.Set("Idempotency-Key", "bounds")
				if token != "" {
					request.Header.Set("Authorization", "Bearer "+token)
				}
				recorder := httptest.NewRecorder()
				s.handler.ServeHTTP(recorder, request)
				if recorder.Code == http.StatusBadRequest || recorder.Code < 400 ||
					recorder.Code == http.StatusRequestEntityTooLarge && !strings.Contains(recorder.Body.String(), "larger than 65536 bytes") {
					t.Errorf("token %q without a length: %d %.300s", token, recorder.Code, recorder.Body)
				}
			}
		})
	}
}
