package reference

import (
	"encoding/json"
	"math"
	"strings"
	"testing"

	"github.com/getkin/kin-openapi/openapi3"
)

func said(t *testing.T, l *limits) string {
	t.Helper()
	data, err := json.Marshal(l)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func schemaOf(t *testing.T, source string) *openapi3.Schema {
	t.Helper()
	s := &openapi3.Schema{}
	if err := s.UnmarshalJSON([]byte(source)); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestFieldLimits(t *testing.T) {
	for _, test := range []struct{ schema, want string }{
		{`{"type":"string"}`, `null`},
		{`{"type":"string","minLength":1,"maxLength":0,"pattern":"^a$","format":"uuid","default":""}`,
			`{"format":"uuid","min_length":1,"max_length":0,"pattern":"^a$","default":""}`},
		// OpenAPI 3.0 and 3.1 state the same exclusive bounds.
		{`{"minimum":1,"exclusiveMinimum":true,"maximum":9,"exclusiveMaximum":true,"multipleOf":2}`,
			`{"exclusive_minimum":1,"exclusive_maximum":9,"multiple_of":2}`},
		{`{"exclusiveMinimum":1,"exclusiveMaximum":9,"multipleOf":2}`, `{"exclusive_minimum":1,"exclusive_maximum":9,"multiple_of":2}`},
		{`{"minimum":0,"maximum":9,"exclusiveMaximum":false,"default":{"a":[1]}}`, `{"minimum":0,"maximum":9,"default":"{\"a\":[1]}"}`},
		{`{"exclusiveMinimum":true}`, `null`},
		{`{"type":"array","minItems":1,"maxItems":5,"uniqueItems":true,"items":{"type":"string","maxLength":3,"enum":["a"]}}`,
			`{"min_items":1,"max_items":5,"unique_items":true,"items":{"max_length":3,"enum":["a"]}}`},
	} {
		if got := said(t, fieldLimits(schemaOf(t, test.schema))); got != test.want {
			t.Errorf("%s: limits %s, want %s", test.schema, got, test.want)
		}
	}
}

func TestLimitsAreBounded(t *testing.T) {
	long := strings.Repeat("字", 300)
	a := fieldLimits(&openapi3.Schema{Pattern: long + "a", Default: long})
	b := fieldLimits(&openapi3.Schema{Pattern: long + "b", Default: long})
	if a.Pattern != strings.Repeat("字", limitRunes)+"…" || *a.Default != a.Pattern || a.Pattern != b.Pattern {
		t.Fatalf("a long value was listed as %q", a.Pattern)
	}
	if a.Digest == "" || a.Digest == b.Digest {
		t.Fatalf("the digests %q and %q do not tell two long patterns apart", a.Digest, b.Digest)
	}
	many := make([]any, 2*enumValues)
	for i := range many {
		many[i] = i
	}
	items := valueLimits(&openapi3.Schema{Items: (&openapi3.Schema{Enum: many}).NewRef()}, 0).Items
	if len(items.Enum) != enumValues || items.Digest == "" || fieldLimits(&openapi3.Schema{Enum: many}).Digest == "" {
		t.Fatalf("a long enumeration was listed as %s", said(t, items))
	}

	// Odd values are left out rather than breaking the reference.
	nan := math.NaN()
	if got := said(t, fieldLimits(&openapi3.Schema{Min: &nan, MultipleOf: &nan, Default: nan})); got != "null" {
		t.Fatalf("values that JSON cannot hold were listed as %s", got)
	}
	cyclic := &openapi3.Schema{MaxItems: new(uint64)}
	cyclic.Items = &openapi3.SchemaRef{Value: cyclic}
	if got := said(t, fieldLimits(cyclic)); strings.Count(got, "max_items") != itemDepth+1 {
		t.Fatalf("an array of itself was listed as %s", got)
	}
}

// The partner portal reads without limits, and its document stays as it was.
func TestLimitsAreAskedFor(t *testing.T) {
	const contract = `openapi: 3.1.2
info: {title: T, version: "1"}
paths:
  /a:
    post:
      parameters: [{name: q, in: query, schema: {type: string, maxLength: 4}}]
      requestBody: {content: {application/json: {schema: {type: string, pattern: x}}}}
      responses: {"200": {description: ok, content: {application/json: {schema: {type: integer, exclusiveMinimum: 0}}}}}
`
	var source Source
	source.Entrypoint = "openapi.yaml"
	data, _ := json.Marshal(map[string]any{"entrypoint": "openapi.yaml",
		"files": []any{map[string]any{"path": "openapi.yaml", "content_base64": []byte(contract)}}})
	if err := json.Unmarshal(data, &source); err != nil {
		t.Fatal(err)
	}
	plain, err := Read(source, "")
	if err != nil {
		t.Fatal(err)
	}
	limited, err := ReadWithLimits(source)
	if err != nil {
		t.Fatal(err)
	}
	without, _ := json.Marshal(plain)
	with, _ := json.Marshal(limited)
	if strings.Contains(string(without), `"limits"`) {
		t.Fatalf("Read gave limits: %s", without)
	}
	for _, want := range []string{`"limits":{"max_length":4}`, `"limits":{"pattern":"x"}`, `"limits":{"exclusive_minimum":0}`} {
		if !strings.Contains(string(with), want) {
			t.Errorf("ReadWithLimits lacks %s: %s", want, with)
		}
	}
}
