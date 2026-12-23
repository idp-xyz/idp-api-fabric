package domain

import (
	"errors"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// The index of the search by operation and field (ADR-0014 §3). It is read
// from the immutable source of a revision alone and is no source of truth.

// SearchOperation is an operation of an HTTP contract, or of an event
// contract an operation on a channel, as the search knows it.
type SearchOperation struct {
	Method      string
	Path        string
	OperationID string
	Summary     string
	Tags        []string
	Fields      []SearchField
}

// The places a field stands in. A response also says its status.
const (
	InPath     = "path"
	InQuery    = "query"
	InHeader   = "header"
	InCookie   = "cookie"
	InBody     = "body"
	InResponse = "response"
	InMessage  = "message"
	// InOperation is a match of the operation itself, not of a field.
	InOperation = "operation"
)

// SearchField is a parameter, a field of a body or a message. Path is where
// it stands, as in receiver.city or items[].sku.
type SearchField struct {
	In          string `json:"in"`
	Status      string `json:"status,omitempty"`
	Path        string `json:"path"`
	Description string `json:"description,omitempty"`
}

// SearchMatch says why an operation matched: a part of the operation itself
// (In is InOperation, Part names it and Text is what it says) or a field.
type SearchMatch struct {
	In          string
	Part        string
	Text        string
	Status      string
	Field       string
	Description string
}

const (
	maxSearchQuery = 120
	// MaxSearchMatches is how many reasons a result gives at most.
	MaxSearchMatches = 3
)

var ErrInvalidSearch = errors.New("a search takes 1 to 120 characters and at least one word")

// SearchWords cuts a query into the words that each have to match one
// operation, and the whole of it as a phrase, both in lower case.
func SearchWords(query string) (words []string, phrase string, err error) {
	if !utf8.ValidString(query) || utf8.RuneCountInString(query) > maxSearchQuery ||
		strings.ContainsFunc(query, func(r rune) bool { return unicode.IsControl(r) && !unicode.IsSpace(r) }) {
		return nil, "", ErrInvalidSearch
	}
	for _, word := range strings.Fields(strings.ToLower(query)) {
		if !slices.Contains(words, word) {
			words = append(words, word)
		}
	}
	if len(words) == 0 {
		return nil, "", ErrInvalidSearch
	}
	return words, strings.Join(strings.Fields(strings.ToLower(query)), " "), nil
}

// Explain gives the reasons an operation matched the words: the operation
// itself first, then fields whose name holds a word, then fields whose
// description does, for the words nothing before explains.
func Explain(operation SearchOperation, words []string) []SearchMatch {
	var matches []SearchMatch
	left := slices.Clone(words)
	explained := func(text string) bool {
		lower := strings.ToLower(text)
		before := len(left)
		left = slices.DeleteFunc(left, func(word string) bool { return strings.Contains(lower, word) })
		return len(left) < before
	}
	add := func(match SearchMatch) {
		if len(matches) < MaxSearchMatches {
			matches = append(matches, match)
		}
	}
	for _, part := range []struct{ name, text string }{
		{"path", operation.Path}, {"summary", operation.Summary}, {"operation_id", operation.OperationID},
		{"tag", strings.Join(operation.Tags, " ")},
	} {
		if explained(part.text) {
			add(SearchMatch{In: InOperation, Part: part.name, Text: part.text})
		}
	}
	if at := slices.Index(left, strings.ToLower(operation.Method)); at >= 0 {
		left = slices.Delete(left, at, at+1)
		add(SearchMatch{In: InOperation, Part: "method", Text: operation.Method})
	}
	for _, say := range []func(SearchField) string{
		func(field SearchField) string { return field.Path },
		func(field SearchField) string { return field.Description },
	} {
		for len(left) > 0 && len(matches) < MaxSearchMatches {
			// The field that explains the most words, the shallowest of those,
			// the first listed of those.
			best, most := -1, 0
			for i, field := range operation.Fields {
				text := strings.ToLower(say(field))
				found := 0
				for _, word := range left {
					if strings.Contains(text, word) {
						found++
					}
				}
				if found > most || found == most && found > 0 && strings.Count(field.Path, ".") < strings.Count(operation.Fields[best].Path, ".") {
					best, most = i, found
				}
			}
			if best < 0 {
				break
			}
			field := operation.Fields[best]
			explained(say(field))
			add(SearchMatch{In: field.In, Status: field.Status, Field: field.Path, Description: field.Description})
		}
	}
	return matches
}
