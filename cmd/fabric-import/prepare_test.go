package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const generated = `{
 "openapi": "3.1.0",
 "info": {"title": "Demo <b>&", "version": "1"},
 "tags": [{"name": "items"}, {"name": "admin"}, {"name": "unused"}],
 "paths": {
  "/api/v1/items": {
   "get": {"tags": ["items"], "security": [], "responses": {"200": {"$ref": "#/components/responses/Page"}}},
   "post": {"tags": ["items"], "security": [{"appKey": []}, {}], "requestBody": {"$ref": "#/components/requestBodies/Item"}, "responses": {}}
  },
  "/api/v1/admin": {"get": {"tags": ["admin"], "responses": {"200": {"$ref": "#/components/responses/Secret"}}}},
  "/api/v1/things/internal/x": {"get": {"responses": {}}},
  "/api/v1/adminish": {"get": {"tags": ["items"], "responses": {}, "x-note": "see http://10.0.0.8:8000/docs"}},
  "/api/v10/items": {"get": {"responses": {}}},
  "/health": {"get": {"responses": {}}}
 },
 "components": {
  "responses": {
   "Page": {"description": "p", "content": {"application/json": {"schema": {"$ref": "#/components/schemas/Page"}}}},
   "Secret": {"description": "s", "content": {"application/json": {"schema": {"$ref": "#/components/schemas/Secret"}}}}
  },
  "requestBodies": {"Item": {"content": {"application/json": {"schema": {"$ref": "#/components/schemas/Animal"}}}}},
  "schemas": {
   "Secret": {"$ref": "#/components/schemas/Deeper"},
   "Deeper": {"type": "string"},
   "Page": {"type": "array", "items": {"$ref": "#/components/schemas/Item"}},
   "Item": {"type": "number", "maximum": 1.50},
   "Animal": {"type": "object", "discriminator": {"propertyName": "kind", "mapping": {"cat": "Cat"}}},
   "Cat": {"type": "object"},
   "Dog": {"allOf": [{"$ref": "#/components/schemas/Animal"}]}
  },
  "securitySchemes": {"appKey": {"type": "apiKey", "in": "header", "name": "X-Key"}, "old": {"type": "http", "scheme": "basic"}}
 }
}`

func TestPrepareKeepsWhatIsPublishedAndWhatItNeeds(t *testing.T) {
	folder := t.TempDir()
	write(t, folder, map[string]string{"app.json": generated})
	out := filepath.Join(folder, "openapi.json")
	var stdout, stderr bytes.Buffer
	err := run(context.Background(), []string{"prepare", "-in", filepath.Join(folder, "app.json"), "-out", out,
		"-include", "/api/v1/", "-exclude", "/api/v1/admin", "-exclude-segment", "internal", "-ingress-token"},
		func(string) string { return "" }, &stdout, &stderr)
	if err != nil {
		t.Fatal(err)
	}
	written, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	document, err := readJSON(written)
	if err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]string{
		"paths": "/api/v1/items /api/v1/adminish", "components": "responses requestBodies schemas securitySchemes",
		"components/responses": "Page", "components/schemas": "Page Item Animal Cat Dog",
		"components/securitySchemes": "appKey ingressToken",
	} {
		at := document
		for _, key := range strings.Split(path, "/") {
			at = at.get(key)
		}
		if got := strings.Join(at.keys(), " "); got != want {
			t.Errorf("%s holds %q, want %q", path, got, want)
		}
	}
	for _, want := range []string{
		"\n \"openapi\": \"3.1.0\",\n \"info\": {\n  \"title\": \"Demo <b>&\"", `"maximum": 1.50`,
		"\"tags\": [\n  {\n   \"name\": \"items\"\n  }\n ]", "\"security\": [\n  {\n   \"ingressToken\": []\n  }\n ]",
	} {
		if !strings.Contains(string(written), want) {
			t.Errorf("the contract lacks %q:\n%s", want, written)
		}
	}
	get := document.get("paths").get("/api/v1/items").get("get")
	post := document.get("paths").get("/api/v1/items").get("post")
	if get.get("security") != nil || len(post.get("security").elements()) != 1 {
		t.Errorf("the security of the operations: %s", written)
	}
	for _, want := range []string{"operations: 3 kept, 4 dropped", "components dropped: 4 (responses 1, schemas 2, securitySchemes 1)",
		"1 operations said they need none and now need it; 1 keep", "size: "} {
		if !strings.Contains(stdout.String(), want) {
			t.Errorf("the summary lacks %q:\n%s", want, stdout.String())
		}
	}
	if want := "warning: /paths/~1api~1v1~1adminish/get/x-note: a loopback or private address, which the check refuses\n"; stderr.String() != want {
		t.Errorf("the warnings are %q, want %q", stderr.String(), want)
	}

	// Preparing what was prepared changes nothing.
	again := filepath.Join(folder, "again.json")
	if err := run(context.Background(), []string{"prepare", "-in", out, "-out", again, "-ingress-token"},
		func(string) string { return "" }, &stdout, &stderr); err != nil {
		t.Fatal(err)
	}
	if second, err := os.ReadFile(again); err != nil || !bytes.Equal(second, written) {
		t.Errorf("a second preparation differs: %v\n%s", err, second)
	}
}

func TestPrepareTakesYAMLAndRefusesWhatLeavesNothing(t *testing.T) {
	folder := t.TempDir()
	write(t, folder, map[string]string{"app.yaml": "openapi: 3.1.0\ninfo: {title: a, version: '1'}\npaths:\n  /b:\n    get: {responses: {'200': {description: ok}}}\n  /a: {get: {responses: {}}}\n"})
	in, out := filepath.Join(folder, "app.yaml"), filepath.Join(folder, "openapi.json")
	none := func(string) string { return "" }
	var stdout bytes.Buffer
	if err := run(context.Background(), []string{"prepare", "-in", in, "-out", out}, none, &stdout, &stdout); err != nil {
		t.Fatal(err)
	}
	written, err := os.ReadFile(out)
	if err != nil || !strings.Contains(string(written), "\"200\": {") || strings.Index(string(written), "/b") > strings.Index(string(written), "/a\"") {
		t.Errorf("the contract of a YAML document: %v\n%s", err, written)
	}
	err = run(context.Background(), []string{"prepare", "-in", in, "-out", out, "-include", "/c"}, none, &stdout, &stdout)
	if err == nil || !strings.Contains(err.Error(), "no operation is left") {
		t.Errorf("an include that matches nothing: %v", err)
	}
}
