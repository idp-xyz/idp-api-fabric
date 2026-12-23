package reference

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	registry "go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
)

// A schema that returns to itself is listed once, the row that would list it
// again says so, and its sample ends there.
func TestASchemaThatReturnsToItselfIsListedOnce(t *testing.T) {
	ref := func(name string) string { return "{$ref: '#/components/schemas/" + name + "'}" }
	list := func(name string) string { return "{type: array, items: " + ref(name) + "}" }
	for name, test := range map[string]struct {
		schemas []string
		rows    []string
		sample  string
	}{
		"array": {[]string{"Node: {type: object, properties: {name: {type: string}, children: " + list("Node") + "}}"},
			[]string{":object", "children:array of object " + repeatsNote, "name:string"},
			`{"children":[],"name":"string"}`},
		"anyOf with null": {[]string{"Node: {type: object, properties: {parent: {anyOf: [" + ref("Node") + ", {type: 'null'}]}}}"},
			[]string{":object", "parent:any of", "any of #1:object " + repeatsNote, "any of #2:null"},
			`{"parent":null}`},
		"map": {[]string{"Node: {type: object, properties: {index: {type: object, additionalProperties: " + ref("Node") + "}}}"},
			[]string{":object", "index:object " + repeatsValuesNote},
			`{"index":{}}`},
		"mutual": {[]string{"Node: {type: object, properties: {leaf: " + ref("Leaf") + "}}", "Leaf: {type: object, properties: {nodes: " + list("Node") + "}}"},
			[]string{":object", "leaf:object", "nodes:array of object " + repeatsNote},
			`{"leaf":{"nodes":[]}}`},
		"inside allOf": {[]string{"Node: {type: object, properties: {next: {allOf: [" + ref("Node") + "]}}}"},
			[]string{":object", "next:object " + repeatsNote},
			`{"next":null}`},
		"items of itself": {[]string{"Node: " + list("Node")},
			[]string{":array of array " + repeatsNote},
			`[]`},
	} {
		body := "openapi: 3.1.0\ninfo: {title: a, version: '1'}\npaths:\n  /a:\n    post:\n" +
			"      requestBody: {content: {application/json: {schema: " + ref("Node") + "}}}\n" +
			"      responses: {'200': {description: ok, content: {application/json: {schema: " + ref("Node") + "}}}}\n" +
			"components:\n  schemas:\n    " + strings.Join(test.schemas, "\n    ") + "\n"
		source := Source{Entrypoint: "openapi.yaml"}
		source.Files = append(source.Files, struct {
			Path    string `json:"path"`
			Content []byte `json:"content_base64"`
		}{"openapi.yaml", []byte(body)})
		view, err := ReadWithLimits(source)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		operation := view.Operations[0]
		var rows []string
		for _, row := range operation.RequestBody.Contents[0].Fields {
			rows = append(rows, strings.TrimSpace(fmt.Sprintf("%s:%s %s", row.Name, row.Type, row.Note)))
		}
		if got, want := strings.Join(rows, "; "), strings.Join(test.rows, "; "); got != want {
			t.Errorf("%s: rows\n %s\nwant\n %s", name, got, want)
		}
		var sample any
		if err := json.Unmarshal([]byte(operation.RequestBody.Sample), &sample); err != nil {
			t.Fatalf("%s: sample: %v", name, err)
		}
		if got, _ := json.Marshal(sample); string(got) != test.sample {
			t.Errorf("%s: sample %s, want %s", name, got, test.sample)
		}
		indexed := Index(registry.OpenAPI, "openapi.yaml", []registry.SourceFile{{Path: "openapi.yaml", Content: body}})
		if len(indexed) != 1 {
			t.Errorf("%s: the index holds %d operations", name, len(indexed))
		}
	}
}
