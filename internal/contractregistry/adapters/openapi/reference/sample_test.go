package reference

import (
	"encoding/json"
	"strings"
	"testing"
)

// A response the contract gives no example of is shown a sample of what comes
// back; what Read publishes to partners has none.
func TestResponseSamples(t *testing.T) {
	const contract = `openapi: 3.1.2
info: {title: T, version: "1"}
paths:
  /a:
    post:
      requestBody: {content: {application/json: {schema: {$ref: "#/components/schemas/Order"}}}}
      responses:
        "200":
          description: ok
          content:
            application/json: {schema: {$ref: "#/components/schemas/Order"}}
            text/plain: {schema: {type: string}}
        "201": {description: given, content: {application/json: {example: {a: 1}, schema: {type: object}}}}
        "202": {description: on the schema, content: {application/json: {schema: {type: string, example: e}}}}
        "203": {description: elsewhere, content: {application/json: {examples: {far: {externalValue: "https://a.test/e.json"}}, schema: {type: string}}}}
        "204": {description: nothing}
        "400": {description: bad, content: {application/problem+json: {schema: {type: array, items: {$ref: "#/components/schemas/Order"}}}}}
        "500": {description: shapeless, content: {application/json: {schema: {}}}}
components:
  schemas:
    Secret: {type: string, writeOnly: true}
    Order:
      allOf:
        - type: object
          properties:
            id: {type: string, readOnly: true}
            password: {type: string, writeOnly: true}
      properties:
        note: {type: string, default: "<a&b>"}
        token: {allOf: [{$ref: "#/components/schemas/Secret"}]}
        nested:
          type: object
          properties:
            at: {type: integer, readOnly: true}
            pin: {$ref: "#/components/schemas/Secret"}
`
	var source Source
	data, _ := json.Marshal(map[string]any{"entrypoint": "openapi.yaml",
		"files": []any{map[string]any{"path": "openapi.yaml", "content_base64": []byte(contract)}}})
	if err := json.Unmarshal(data, &source); err != nil {
		t.Fatal(err)
	}
	limited, err := ReadWithLimits(source)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, r := range limited.Operations[0].Responses {
		for _, c := range r.Contents {
			got[r.Code+" "+c.MediaType] = c.Sample
		}
	}
	back := "{\n  \"id\": \"string\",\n  \"nested\": {\n    \"at\": 0\n  },\n  \"note\": \"<a&b>\"\n}"
	for key, want := range map[string]string{
		"200 application/json":         back,
		"200 text/plain":               "",
		"201 application/json":         "",
		"202 application/json":         "",
		"203 application/json":         "",
		"400 application/problem+json": "[\n  " + strings.ReplaceAll(back, "\n", "\n  ") + "\n]",
		"500 application/json":         "",
	} {
		if got[key] != want {
			t.Errorf("%s: sample %q, want %q", key, got[key], want)
		}
	}
	body := limited.Operations[0].RequestBody
	if body.Contents[0].Sample != "" {
		t.Errorf("a request content was given a sample: %q", body.Contents[0].Sample)
	}
	// What a client sends is the other way round.
	for _, want := range []string{`"password"`, `"pin"`} {
		if !strings.Contains(body.Sample, want) {
			t.Errorf("the request body lacks %s: %s", want, body.Sample)
		}
	}
	for _, unwanted := range []string{`"id"`, `"at"`} {
		if strings.Contains(body.Sample, unwanted) {
			t.Errorf("the request body sends %s: %s", unwanted, body.Sample)
		}
	}

	plain, err := Read(source, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range plain.Operations[0].Responses {
		for _, c := range r.Contents {
			if c.Sample != "" {
				t.Errorf("Read gave %s %s a sample", r.Code, c.MediaType)
			}
		}
	}
}
