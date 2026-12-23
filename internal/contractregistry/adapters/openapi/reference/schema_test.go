package reference

import (
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/getkin/kin-openapi/openapi3"
)

func TestSchemaListingIsBounded(t *testing.T) {
	wide := &openapi3.Schema{Type: &openapi3.Types{"object"}, Properties: openapi3.Schemas{}}
	for i := range 2 * schemaFields {
		wide.Properties[fmt.Sprintf("field%03d", i)] = openapi3.NewStringSchema().NewRef()
	}
	rows := schemaFieldsOf(wide.NewRef(), false, newWalkBudget())
	if len(rows) != schemaFields+1 || !strings.Contains(rows[len(rows)-1].Note, "omitted") {
		t.Fatalf("a wide schema listed %d rows, want %d and a closing note", len(rows), schemaFields+1)
	}

	deep := openapi3.NewStringSchema()
	for range 2 * schemaDepth {
		deep = &openapi3.Schema{Type: &openapi3.Types{"object"}, Properties: openapi3.Schemas{"next": deep.NewRef()}}
	}
	rows = schemaFieldsOf(deep.NewRef(), false, newWalkBudget())
	last := rows[len(rows)-1]
	if len(rows) != schemaDepth+1 || last.Depth != schemaDepth || !strings.Contains(last.Note, "omitted") {
		t.Fatalf("a deep schema listed %d rows ending %+v, want %d ending with a note", len(rows), last, schemaDepth+1)
	}

	// Import refuses cyclic references, but the listing does not rely on it.
	cyclic := &openapi3.Schema{Type: &openapi3.Types{"object"}, Properties: openapi3.Schemas{}}
	cyclic.Properties["self"] = &openapi3.SchemaRef{Value: cyclic}
	rows = schemaFieldsOf(cyclic.NewRef(), false, newWalkBudget())
	if len(rows) != 2 || rows[1].Note != "Repeats an enclosing schema." {
		t.Fatalf("a cyclic schema listed %+v", rows)
	}
	budget := schemaFields
	if value := sampleValue(cyclic, false, 0, map[*openapi3.Schema]bool{}, &budget); !reflect.DeepEqual(value, map[string]any{"self": nil}) {
		t.Fatalf("a cyclic schema sampled as %v", value)
	}
}
