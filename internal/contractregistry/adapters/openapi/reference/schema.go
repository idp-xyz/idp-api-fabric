package reference

import (
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/getkin/kin-openapi/openapi3"
)

// A contract is untrusted input, so a schema is listed only to a bounded depth
// and length; the source bundle download keeps the whole of it.
// documentFields bounds the whole reference: a contract of 1 MiB can name one
// wide schema in thousands of operations. documentSteps bounds the schemas
// that are walked for it, also those that add no field, which allOf can
// multiply without end.
const (
	schemaDepth    = 6
	schemaFields   = 200
	enumValues     = 20
	documentFields = 50_000
	documentSteps  = 500_000
	documentSample = 4 << 20 // bytes of sample bodies and code
)

// A schema that returns to itself, as a tree does, is listed once: the row
// that would list it again says so instead. The portal words these notes in
// Chinese (contract-model.js).
const (
	repeatsNote       = "Repeats an enclosing schema."
	repeatsValuesNote = "Its values repeat an enclosing schema."
)

// walkBudget is what is left of the bounds of one reference.
type walkBudget struct{ fields, steps, samples int }

func newWalkBudget() *walkBudget {
	return &walkBudget{fields: documentFields, steps: documentSteps, samples: documentSample}
}

type field struct {
	Depth       int    `json:"depth"`
	Name        string `json:"name,omitempty"`
	Type        string `json:"type,omitempty"`
	Description string `json:"description,omitempty"`
	Note        string `json:"note,omitempty"`
	Required    bool   `json:"required,omitempty"`
	// Limits is set only by ReadWithLimits.
	Limits *limits `json:"limits,omitempty"`
}

type schemaWalk struct {
	rows      []field
	open      map[*openapi3.Schema]bool
	truncated bool
	limited   bool // rows carry their limits
	budget    *walkBudget
}

func schemaFieldsOf(ref *openapi3.SchemaRef, limited bool, budget *walkBudget) []field {
	if ref == nil || ref.Value == nil {
		return nil
	}
	walk := schemaWalk{open: map[*openapi3.Schema]bool{}, limited: limited, budget: budget}
	walk.field(ref.Value, "", false, 0)
	if walk.truncated {
		walk.rows = append(walk.rows, field{Note: "Further fields are omitted; see the source bundle."})
	}
	return walk.rows
}

func (w *schemaWalk) field(s *openapi3.Schema, name string, required bool, depth int) {
	if len(w.rows) >= schemaFields || w.budget.fields <= 0 {
		w.truncated = true
		return
	}
	w.budget.fields--
	row := field{Depth: depth, Name: name, Type: schemaType(s), Description: s.Description, Required: required, Note: schemaNote(s)}
	if w.limited {
		row.Limits = fieldLimits(s)
	}
	if w.open[s] {
		row.Note = repeatsNote
		w.rows = append(w.rows, row)
		return
	}
	w.rows = append(w.rows, row)
	w.children(s, depth+1, len(w.rows)-1)
}

// children lists what a schema holds under the row owner.
func (w *schemaWalk) children(s *openapi3.Schema, depth, owner int) {
	if w.open[s] {
		w.rows[owner].Note = repeatsNote
		return
	}
	if w.budget.steps <= 0 {
		w.truncated = true
		return
	}
	w.budget.steps--
	if depth > schemaDepth {
		if len(s.Properties) > 0 || len(s.AllOf)+len(s.OneOf)+len(s.AnyOf) > 0 || s.Items != nil {
			w.rows[owner].Note = "Nested fields are omitted; see the source bundle."
		}
		return
	}
	w.open[s] = true
	defer delete(w.open, s)
	for _, member := range s.AllOf {
		if member != nil && member.Value != nil {
			w.children(member.Value, depth, owner)
		}
	}
	// The values of a map are not listed; that they are of the same shape
	// again is said all the same.
	if values := s.AdditionalProperties.Schema; values != nil && w.returns(values.Value) {
		w.rows[owner].Note = repeatsValuesNote
	}
	required := map[string]bool{}
	for _, name := range s.Required {
		required[name] = true
	}
	for _, name := range slices.Sorted(maps.Keys(s.Properties)) {
		if property := s.Properties[name]; property != nil && property.Value != nil {
			w.field(property.Value, name, required[name], depth)
		}
	}
	if s.Items != nil && s.Items.Value != nil {
		w.children(s.Items.Value, depth, owner)
	}
	for _, choice := range []struct {
		label   string
		members openapi3.SchemaRefs
	}{{"one of", s.OneOf}, {"any of", s.AnyOf}} {
		for i, member := range choice.members {
			if member != nil && member.Value != nil {
				w.field(member.Value, fmt.Sprintf("%s #%d", choice.label, i+1), false, depth)
			}
		}
	}
}

// returns tells whether a schema, or the items of it, is one that is being
// listed.
func (w *schemaWalk) returns(s *openapi3.Schema) bool {
	for range schemaDepth {
		if s == nil {
			return false
		}
		if w.open[s] {
			return true
		}
		if s.Items == nil {
			return false
		}
		s = s.Items.Value
	}
	return false
}

func schemaType(s *openapi3.Schema) string {
	kinds := schemaKinds(s)
	for i, kind := range kinds {
		if kind == "array" && s.Items != nil && s.Items.Value != nil {
			kinds[i] = "array of " + strings.Join(schemaKinds(s.Items.Value), " | ")
		}
	}
	kind := strings.Join(kinds, " | ")
	if s.Format != "" {
		kind += " (" + s.Format + ")"
	}
	return kind
}

func schemaKinds(s *openapi3.Schema) []string {
	var kinds []string
	if s.Type != nil {
		kinds = slices.Clone(s.Type.Slice())
	}
	if len(kinds) == 0 {
		switch {
		case len(s.OneOf) > 0:
			kinds = []string{"one of"}
		case len(s.AnyOf) > 0:
			kinds = []string{"any of"}
		case len(s.Properties) > 0 || len(s.AllOf) > 0:
			kinds = []string{"object"}
		default:
			kinds = []string{"any"}
		}
	}
	if s.Nullable && !slices.Contains(kinds, "null") {
		kinds = append(kinds, "null")
	}
	return kinds
}

func schemaNote(s *openapi3.Schema) string {
	var notes []string
	if s.Const != nil {
		notes = append(notes, fmt.Sprintf("Always %v.", s.Const))
	}
	if len(s.Enum) > 0 {
		values := make([]string, 0, min(len(s.Enum), enumValues))
		for _, value := range s.Enum[:min(len(s.Enum), enumValues)] {
			values = append(values, fmt.Sprint(value))
		}
		more := ""
		if len(s.Enum) > enumValues {
			more = ", …"
		}
		notes = append(notes, "One of: "+strings.Join(values, ", ")+more+".")
	}
	if s.ReadOnly {
		notes = append(notes, "Read-only.")
	}
	if s.WriteOnly {
		notes = append(notes, "Write-only.")
	}
	if s.Deprecated {
		notes = append(notes, "Deprecated.")
	}
	return strings.Join(notes, " ")
}

// enumOf lists the values a schema allows, or those of its items when it is
// an array, to the bound of a note.
func enumOf(s *openapi3.Schema) []string {
	allowed := s.Enum
	if len(allowed) == 0 && s.Items != nil && s.Items.Value != nil {
		allowed = s.Items.Value.Enum
	}
	if len(allowed) == 0 {
		return nil
	}
	values := make([]string, 0, min(len(allowed), enumValues))
	for _, value := range allowed[:min(len(allowed), enumValues)] {
		values = append(values, fmt.Sprint(value))
	}
	return values
}

// sampleValue is the value of a sample when the contract gives no example: the
// schema's own example, else the simplest value of its type. A request leaves
// out read-only properties and a response write-only ones.
func sampleValue(s *openapi3.Schema, response bool, depth int, open map[*openapi3.Schema]bool, budget *int) any {
	switch {
	case s.Example != nil:
		return s.Example
	case len(s.Examples) > 0:
		return s.Examples[0]
	case s.Const != nil:
		return s.Const
	case len(s.Enum) > 0:
		return s.Enum[0]
	case s.Default != nil:
		return s.Default
	}
	if open[s] || depth > schemaDepth || *budget <= 0 {
		return nil
	}
	*budget--
	open[s] = true
	defer delete(open, s)
	for _, members := range []openapi3.SchemaRefs{s.OneOf, s.AnyOf} {
		if len(members) > 0 && members[0] != nil && members[0].Value != nil {
			return sampleValue(members[0].Value, response, depth+1, open, budget)
		}
	}
	kinds := schemaKinds(s)
	switch {
	case slices.Contains(kinds, "object"):
		object := map[string]any{}
		for _, member := range s.AllOf {
			if member == nil || member.Value == nil {
				continue
			}
			value := sampleValue(member.Value, response, depth+1, open, budget)
			if part, ok := value.(map[string]any); ok {
				maps.Copy(object, part)
			} else if len(s.AllOf) == 1 && len(s.Properties) == 0 {
				return value
			}
		}
		for _, name := range slices.Sorted(maps.Keys(s.Properties)) {
			property := s.Properties[name]
			if property == nil || property.Value == nil || omitted(property.Value, response) {
				continue
			}
			if *budget <= 0 {
				break
			}
			*budget--
			object[name] = sampleValue(property.Value, response, depth+1, open, budget)
		}
		return object
	case slices.Contains(kinds, "array"):
		if s.Items == nil || s.Items.Value == nil {
			return []any{}
		}
		item := sampleValue(s.Items.Value, response, depth+1, open, budget)
		if item == nil {
			return []any{}
		}
		return []any{item}
	case slices.Contains(kinds, "string"):
		return "string"
	case slices.Contains(kinds, "integer"), slices.Contains(kinds, "number"):
		return 0
	case slices.Contains(kinds, "boolean"):
		return false
	}
	return nil
}

func omitted(s *openapi3.Schema, response bool) bool {
	if !response {
		return s.ReadOnly
	}
	// allOf around a single reference is how OpenAPI 3.0 adds to a shared schema.
	return s.WriteOnly || slices.ContainsFunc(s.AllOf, func(member *openapi3.SchemaRef) bool {
		return member != nil && member.Value != nil && member.Value.WriteOnly
	})
}
