package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"html"
	"net/http"
	"net/http/httptest"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// The note example carries shell, Go and JavaScript syntax, which every code
// sample has to keep inside a string literal.
const hostileNote = "It's $(id) `fragile` <script> \"${process.exit()}\""

var shipmentContract = map[string]string{
	"openapi.yaml": `openapi: 3.1.2
info:
  title: Shipping & Tracking
  version: 2.0.0
servers:
  - url: https://sandbox.cargopai.example
    description: Sandbox
security:
  - partnerToken: []
paths:
  /shipments/{shipment_id}:
    parameters:
      - name: shipment_id
        in: path
        required: true
        description: Shipment reference
        schema: {type: string, format: uuid}
    put:
      summary: Replace a shipment
      parameters:
        - name: dry_run
          in: query
          required: true
          schema: {type: boolean}
        - name: X-Request-Id
          in: header
          required: true
          schema: {type: string}
        - name: Accept
          in: header
          required: true
          schema: {type: string}
      requestBody:
        required: true
        content:
          application/json:
            schema: {$ref: './schemas.yaml#/Shipment'}
      responses:
        '200':
          description: Replaced
          content:
            application/json:
              schema: {$ref: './schemas.yaml#/Shipment'}
        '409':
          description: Conflict
          content:
            application/problem+json:
              schema: {$ref: './schemas.yaml#/Problem'}
components:
  securitySchemes:
    partnerToken: {type: http, scheme: bearer}
`,
	"schemas.yaml": `Shipment:
  type: object
  required: [destination, status]
  properties:
    id: {type: string, readOnly: true}
    status:
      type: string
      enum: [draft, dispatched]
    destination:
      type: object
      properties:
        city: {type: string, description: City name}
    parts:
      type: array
      items: {$ref: '#/Part'}
    note:
      type: [string, 'null']
      example: ` + strconv.Quote(hostileNote) + `
Part:
  type: object
  properties:
    label: {type: string}
    weight: {type: number}
Problem:
  type: object
  properties:
    type: {type: string}
    title: {type: string}
    status: {type: integer}
`,
}

func TestReferenceShowsSchemasAndCodeSamples(t *testing.T) {
	payload := bundleArtifact(t, shipmentContract)
	digest := fmt.Sprintf("sha256:%x", sha256.Sum256(payload))
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("X-Artifact-Digest", digest)
		_, _ = w.Write(payload)
	}))
	t.Cleanup(origin.Close)
	portal, err := newPortal(origin.URL, testAsset)
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodGet, "/", nil)
	request.Header.Set("Authorization", "Bearer test-partner")
	recorder := httptest.NewRecorder()
	portal.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("reference returned %d: %s", recorder.Code, recorder.Body)
	}
	// Colouring cuts a sample into elements, so the text is read without them.
	page := text(recorder.Body.String())
	for _, expected := range []string{
		"https://sandbox.cargopai.example", "Sandbox",
		"shipment_id", "string (uuid)", "dry_run", "boolean", "X-Request-Id",
		"destination", "City name", "array of object", "string | null",
		"One of: draft, dispatched.", "Read-only.",
		"application/problem+json", "RFC 9457 problem details",
		`curl --globoff --request PUT "$API_BASE_URL"'/shipments/{shipment_id}?dry_run={dry_run}'`,
		`--header 'Authorization: Bearer '"$API_ACCESS_TOKEN"`,
		`--header 'X-Request-Id: {X-Request-Id}'`,
		`os.Getenv("API_BASE_URL")+"/shipments/{shipment_id}?dry_run={dry_run}"`,
		`process.env.API_BASE_URL + "/shipments/{shipment_id}?dry_run={dry_run}"`,
		`"Authorization": "Bearer " + process.env.API_ACCESS_TOKEN`,
	} {
		if !strings.Contains(page, expected) {
			t.Errorf("reference is missing %q", expected)
		}
	}
	if strings.Contains(page, "Accept: {Accept}") {
		t.Error("a sample sent a header parameter that OpenAPI ignores")
	}

	view, err := readReference(artifact{payload: payload}, "")
	if err != nil {
		t.Fatal(err)
	}
	blocks := preformatted.FindAllStringSubmatch(recorder.Body.String(), -1)
	samples := view.Operations[0].Samples
	if len(blocks) != len(samples) {
		t.Fatalf("page has %d code blocks for %d samples", len(blocks), len(samples))
	}
	for i, sample := range samples {
		if got := text(blocks[i][1]); got != sample.Code {
			t.Errorf("%s block reads %q, want %q", sample.Language, got, sample.Code)
		}
		if !strings.Contains(blocks[i][1], `<span class="tok-`) {
			t.Errorf("%s block has no colour", sample.Language)
		}
	}
	if strings.Contains(recorder.Body.String(), "<script") {
		t.Error("the page has a script element")
	}
	if got, want := recorder.Header().Get("Content-Security-Policy"), "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"; got != want {
		t.Errorf("Content-Security-Policy = %q, want %q", got, want)
	}
}

var (
	preformatted = regexp.MustCompile(`(?s)<pre[^>]*>(.*?)</pre>`)
	element      = regexp.MustCompile(`<[^>]*>`)
)

// text is what a fragment of the page reads as.
func text(fragment string) string {
	return html.UnescapeString(element.ReplaceAllString(fragment, ""))
}

func TestCodeSamplesKeepContractTextInsideLiterals(t *testing.T) {
	view, err := readReference(artifact{payload: bundleArtifact(t, shipmentContract)}, "")
	if err != nil || len(view.Operations) != 1 {
		t.Fatalf("reference = %+v, %v", view, err)
	}
	samples := map[string]string{}
	for _, s := range view.Operations[0].Samples {
		samples[s.Language] = s.Code
	}

	curl := samples["cURL"]
	start := strings.Index(curl, "--data '") + len("--data '")
	if start < len("--data '") || !strings.HasSuffix(curl, "'") {
		t.Fatalf("cURL sample has no single-quoted body:\n%s", curl)
	}
	checkSampleBody(t, "cURL", strings.ReplaceAll(curl[start:len(curl)-1], `'\''`, `'`))

	file, err := parser.ParseFile(token.NewFileSet(), "sample.go", samples["Go"], 0)
	if err != nil {
		t.Fatalf("Go sample does not parse: %v\n%s", err, samples["Go"])
	}
	var body string
	ast.Inspect(file, func(n ast.Node) bool {
		if call, ok := n.(*ast.CallExpr); ok {
			if selector, ok := call.Fun.(*ast.SelectorExpr); ok && selector.Sel.Name == "NewReader" {
				body, err = strconv.Unquote(call.Args[0].(*ast.BasicLit).Value)
			}
		}
		return true
	})
	if err != nil {
		t.Fatal(err)
	}
	checkSampleBody(t, "Go", body)

	typeScript := samples["TypeScript"]
	start = strings.Index(typeScript, "body: JSON.stringify(") + len("body: JSON.stringify(")
	end := strings.LastIndex(typeScript, "),\n});")
	if start < len("body: JSON.stringify(") || end < start {
		t.Fatalf("TypeScript sample has no body:\n%s", typeScript)
	}
	checkSampleBody(t, "TypeScript", typeScript[start:end])
}

func checkSampleBody(t *testing.T, language, text string) {
	t.Helper()
	var body map[string]any
	if err := json.Unmarshal([]byte(text), &body); err != nil {
		t.Fatalf("%s sample body is not the JSON it shows: %v\n%s", language, err, text)
	}
	want := map[string]any{
		"status":      "draft",
		"destination": map[string]any{"city": "string"},
		"parts":       []any{map[string]any{"label": "string", "weight": float64(0)}},
		"note":        hostileNote,
	}
	if !reflect.DeepEqual(body, want) {
		t.Errorf("%s sample body = %v, want %v without the read-only id", language, body, want)
	}
}
