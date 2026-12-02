package openapi

import (
	"slices"
	"testing"

	"go.idp.xyz/idp-api-fabric/internal/policyreview/domain"
)

func TestServedOperationsAreThePathsOperationsWithTheirMethods(t *testing.T) {
	source := domain.Source{Specification: domain.OpenAPI, Entrypoint: "openapi.yaml", Files: []domain.SourceFile{
		{Path: "openapi.yaml", Content: `openapi: 3.1.2
info: {title: WanB, version: "1"}
paths:
  /providers/wanbexpress/v1/parcels:
    post: {operationId: parcels.create, responses: {"201": {description: created}}}
  /providers/wanbexpress/v1/parcels/{parcel_id}:
    $ref: 'items.yaml#/parcel'
  x-internal: {}
webhooks:
  tracked:
    post: {operationId: tracking.notify, responses: {"200": {description: ok}}}
`},
		{Path: "items.yaml", Content: `parcel:
  get: {operationId: parcels.get, responses: {"200": {description: ok}}}
  delete: {operationId: parcels.delete, responses: {"204": {description: gone}}}
`},
	}}
	served, complete := ServedOperations(source)
	want := []ServedOperation{
		{"parcels.create", "POST", "/providers/wanbexpress/v1/parcels"},
		{"parcels.get", "GET", "/providers/wanbexpress/v1/parcels/{parcel_id}"},
		{"parcels.delete", "DELETE", "/providers/wanbexpress/v1/parcels/{parcel_id}"},
	}
	if !complete || !slices.Equal(served, want) {
		t.Fatalf("served %v (complete %t), want %v", served, complete, want)
	}
	source.Files[1].Content = "parcel: [not, a, path, item]\n"
	if _, complete := ServedOperations(source); complete {
		t.Fatal("a path item that is not one left the list complete")
	}
}
