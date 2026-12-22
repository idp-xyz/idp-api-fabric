package reference

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math"

	"github.com/getkin/kin-openapi/openapi3"
)

const (
	limitRunes = 100 // of a pattern, format or value that is shown
	itemDepth  = 3   // arrays of arrays whose items are described
)

// limits is what a schema asks of a value beyond its type, description and, for
// a field, the sentences of its note. Exclusive bounds are numbers, whether the
// contract wrote them as OpenAPI 3.0 or 3.1 does.
type limits struct {
	Format           string   `json:"format,omitempty"`
	MinLength        *uint64  `json:"min_length,omitempty"`
	MaxLength        *uint64  `json:"max_length,omitempty"`
	Pattern          string   `json:"pattern,omitempty"`
	Minimum          *float64 `json:"minimum,omitempty"`
	Maximum          *float64 `json:"maximum,omitempty"`
	ExclusiveMinimum *float64 `json:"exclusive_minimum,omitempty"`
	ExclusiveMaximum *float64 `json:"exclusive_maximum,omitempty"`
	MultipleOf       *float64 `json:"multiple_of,omitempty"`
	MinItems         *uint64  `json:"min_items,omitempty"`
	MaxItems         *uint64  `json:"max_items,omitempty"`
	UniqueItems      bool     `json:"unique_items,omitempty"`
	Default          *string  `json:"default,omitempty"`
	// Const and Enum are given for the items of an array, which have no row of
	// their own to carry them in a note.
	Const *string  `json:"const,omitempty"`
	Enum  []string `json:"enum,omitempty"`
	Items *limits  `json:"items,omitempty"`
	// Digest is set when something above was cut, and covers it whole.
	Digest string `json:"digest,omitempty"`

	cut []string // the whole of what was cut
}

// fieldLimits are the limits of a field of a body.
func fieldLimits(s *openapi3.Schema) *limits {
	l := valueLimits(s, 0)
	l.Minimum, l.Maximum = finite(s.Min), finite(s.Max)
	if s.ExclusiveMin.IsTrue() {
		l.Minimum = nil
	}
	if s.ExclusiveMax.IsTrue() {
		l.Maximum = nil
	}
	l.Default = l.value(s.Default)
	// The note lists only the first values of a long enumeration.
	if len(s.Enum) > enumValues {
		l.keep(s.Enum)
	}
	return l.sealed()
}

// parameterLimits leaves out the minimum, maximum, default and enumeration,
// which a parameter already states.
func parameterLimits(s *openapi3.Schema) *limits {
	l := valueLimits(s, 0)
	if l.Items != nil {
		l.Items.Enum = nil
	}
	allowed := s.Enum
	if len(allowed) == 0 && s.Items != nil && s.Items.Value != nil {
		allowed = s.Items.Value.Enum
	}
	if len(allowed) > enumValues {
		l.keep(allowed)
	}
	return l.sealed()
}

// valueLimits are the limits of a value wherever it stands. At a depth above
// zero it is an item of an array, and all it asks is here.
func valueLimits(s *openapi3.Schema, depth int) *limits {
	l := &limits{MaxLength: s.MaxLength, MaxItems: s.MaxItems, UniqueItems: s.UniqueItems, MultipleOf: finite(s.MultipleOf)}
	l.Format = l.short(s.Format)
	l.Pattern = l.short(s.Pattern)
	if s.MinLength > 0 {
		l.MinLength = &s.MinLength
	}
	if s.MinItems > 0 {
		l.MinItems = &s.MinItems
	}
	// OpenAPI 3.0 makes minimum exclusive with a boolean, 3.1 states the bound.
	l.ExclusiveMinimum, l.ExclusiveMaximum = finite(s.ExclusiveMin.Value), finite(s.ExclusiveMax.Value)
	if s.ExclusiveMin.IsTrue() {
		l.ExclusiveMinimum = finite(s.Min)
	}
	if s.ExclusiveMax.IsTrue() {
		l.ExclusiveMaximum = finite(s.Max)
	}
	if depth > 0 {
		if !s.ExclusiveMin.IsTrue() {
			l.Minimum = finite(s.Min)
		}
		if !s.ExclusiveMax.IsTrue() {
			l.Maximum = finite(s.Max)
		}
		l.Default = l.value(s.Default)
		l.Const = l.value(s.Const)
		for _, value := range s.Enum[:min(len(s.Enum), enumValues)] {
			if text := l.value(value); text != nil {
				l.Enum = append(l.Enum, *text)
			}
		}
		if len(s.Enum) > enumValues {
			l.keep(s.Enum)
		}
	}
	if depth < itemDepth && s.Items != nil && s.Items.Value != nil {
		if item := valueLimits(s.Items.Value, depth+1).sealed(); item != nil {
			l.Items = item
		}
	}
	return l
}

func finite(n *float64) *float64 {
	if n == nil || math.IsNaN(*n) || math.IsInf(*n, 0) {
		return nil
	}
	return n
}

// short cuts a text that is too long to show and keeps the whole for the digest.
func (l *limits) short(text string) string {
	runes := 0
	for i := range text {
		if runes == limitRunes {
			l.keep(text)
			return text[:i] + "…"
		}
		runes++
	}
	return text
}

// value words a value of the contract: a string as it is, anything else as
// JSON. A value that cannot be written as JSON is left out.
func (l *limits) value(value any) *string {
	if value == nil {
		return nil
	}
	text, ok := value.(string)
	if !ok {
		encoded, err := json.Marshal(value)
		if err != nil {
			return nil
		}
		text = string(encoded)
	}
	text = l.short(text)
	return &text
}

func (l *limits) keep(value any) {
	if encoded, err := json.Marshal(value); err == nil {
		l.cut = append(l.cut, string(encoded))
	}
}

// sealed digests what was cut, and is nil when there is no limit to tell.
func (l *limits) sealed() *limits {
	if len(l.cut) > 0 {
		encoded, _ := json.Marshal(l.cut) // strings always encode
		sum := sha256.Sum256(encoded)
		l.Digest = hex.EncodeToString(sum[:8])
	}
	if encoded, err := json.Marshal(l); err != nil || string(encoded) == "{}" {
		return nil
	}
	return l
}
