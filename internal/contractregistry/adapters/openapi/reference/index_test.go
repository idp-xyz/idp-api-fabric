package reference

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"

	registry "go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
)

// The portal says where a field stands as the index does.
func TestFieldPaths(t *testing.T) {
	data, err := os.ReadFile("../../../../../cmd/fabric-portal/testdata/field_paths.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name   string   `json:"name"`
		Fields []field  `json:"fields"`
		Paths  []string `json:"paths"`
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		if got := fieldPaths(c.Fields); !reflect.DeepEqual(got, c.Paths) {
			t.Errorf("%s: got %q, want %q", c.Name, got, c.Paths)
		}
	}
}

func index(specification registry.Specification, content string) []registry.SearchOperation {
	return Index(specification, "api.yaml", []registry.SourceFile{{Path: "api.yaml", Content: content}})
}

func TestIndexOfAnHTTPContract(t *testing.T) {
	got := index(registry.OpenAPI, `openapi: 3.1.2
info: {title: T, version: "1"}
paths:
  /orders/{id}:
    parameters:
      - {name: id, in: path, required: true, description: 订单号, schema: {type: string}}
    put:
      operationId: orders.put
      summary: 改订单
      tags: [order]
      requestBody:
        content:
          application/json:
            schema: {type: object, properties: {receiver: {type: object, properties: {name: {type: string, description: 收件人}}}}}
          application/xml:
            schema: {type: object, properties: {receiver: {type: string}}}
      responses:
        "200":
          description: OK
          content:
            application/json:
              schema: {type: array, items: {type: object, properties: {sku: {type: string}}}}
`)
	want := []registry.SearchOperation{{
		Method: "PUT", Path: "/orders/{id}", OperationID: "orders.put", Summary: "改订单", Tags: []string{"order"},
		Fields: []registry.SearchField{
			{In: "path", Path: "id", Description: "订单号"},
			{In: "body", Path: "receiver"},
			{In: "body", Path: "receiver.name", Description: "收件人"},
			{In: "response", Status: "200", Path: "[].sku"},
		},
	}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v", got)
	}
}

func TestIndexOfAnEventContractOfTheSecondVersion(t *testing.T) {
	got := index(registry.AsyncAPI, `asyncapi: 2.6.0
info: {title: T, version: "1"}
channels:
  parcel/moved:
    publish:
      operationId: moved
      message: {oneOf: [{$ref: "#/components/messages/Arrived"}, {name: Left, summary: 离开}]}
  parcel/quiet: {description: 静默}
components:
  messages:
    Arrived: {summary: 到达}
`)
	want := []registry.SearchOperation{
		{Method: "PUBLISH", Path: "parcel/moved", OperationID: "moved", Fields: []registry.SearchField{
			{In: "message", Path: "Arrived", Description: "到达"}, {In: "message", Path: "Left", Description: "离开"},
		}},
		{Method: "CHANNEL", Path: "parcel/quiet", Summary: "静默"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v", got)
	}
}

// A source that cannot be read has no operations, and is no failure.
func TestIndexOfAnUnreadableContract(t *testing.T) {
	for _, content := range []string{"", "{", "openapi: 3.1.2\npaths: {/a: {get: {$ref: nowhere.yaml}}}\n"} {
		if got := index(registry.OpenAPI, content); len(got) != 0 {
			t.Errorf("%q: got %+v", content, got)
		}
		if got := index(registry.AsyncAPI, content); len(got) != 0 {
			t.Errorf("%q as events: got %+v", content, got)
		}
	}
}
