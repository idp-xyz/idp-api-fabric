package prepare

import (
	"errors"
	"slices"
	"strings"
)

// Why an operation is not published.
const (
	OutsidePaths   = "OUTSIDE_PATHS"
	OutsideMethods = "OUTSIDE_METHODS"
	Internal       = "INTERNAL"
	Chosen         = "CHOSEN"
)

// Operation is a method, in capitals, of a path.
type Operation struct {
	Method string `json:"method"`
	Path   string `json:"path"`
}

// Listed is an operation of the document and what becomes of it.
type Listed struct {
	Method    string `json:"method"`
	Path      string `json:"path"`
	Summary   string `json:"summary"`
	Published bool   `json:"published"`
	Why       string `json:"why,omitempty"`
}

// Choice is what an ingress opens and what a person took out or put back.
// LeaveOut takes out any operation; Keep puts back only an internal one, since
// what the ingress does not open cannot be published.
type Choice struct {
	Opens    func(path string) bool
	Methods  []string // empty when all may be opened
	LeaveOut []Operation
	Keep     []Operation
}

// Prepared is the contract of what is published. Content is empty when no
// operation is.
type Prepared struct {
	Content        []byte
	Title, Version string
	Operations     []Listed
	Warnings       []string
}

// Publish prepares a document operation by operation, for the ingress: every
// operation asks for its token.
func Publish(document *Value, choice Choice) (Prepared, error) {
	var result Prepared
	paths := document.Get("paths")
	if paths == nil || paths.members == nil {
		return result, errors.New("the document has no paths object")
	}
	info := document.Get("info")
	result.Title, result.Version = info.Get("title").text(), info.Get("version").text()
	done := Done{Components: map[string]int{}}
	for _, path := range paths.Keys() {
		if strings.HasPrefix(path, "x-") {
			continue
		}
		item := paths.Get(path)
		segments := segmentsOf(path)
		internal := slices.ContainsFunc(segments, func(segment string) bool {
			return segment == "internal" || strings.HasPrefix(segment, "_")
		}) || item.Get("x-internal").is("true")
		opened := choice.Opens(path)
		had, left := 0, 0
		for _, key := range item.Keys() {
			if !slices.Contains(operationMethods, key) {
				continue
			}
			had++
			operation := item.Get(key)
			listed := Listed{Method: strings.ToUpper(key), Path: path, Summary: operation.Get("summary").text()}
			if listed.Summary == "" {
				listed.Summary = operation.Get("operationId").text()
			}
			named := Operation{listed.Method, path}
			switch {
			case !opened:
				listed.Why = OutsidePaths
			// No route is made of TRACE.
			case key == "trace" || len(choice.Methods) > 0 && !slices.Contains(choice.Methods, listed.Method):
				listed.Why = OutsideMethods
			case slices.Contains(choice.LeaveOut, named):
				listed.Why = Chosen
			case (internal || operation.Get("x-internal").is("true")) && !slices.Contains(choice.Keep, named):
				listed.Why = Internal
			default:
				listed.Published = true
				left++
			}
			if !listed.Published {
				item.remove(key)
			}
			result.Operations = append(result.Operations, listed)
		}
		done.Kept += left
		// A path without operations of its own, such as a reference, is kept
		// where it is opened.
		if left == 0 && (had > 0 || !opened) {
			paths.remove(path)
		}
	}
	if done.Kept == 0 {
		return result, nil
	}
	if err := finish(document, true, &done); err != nil {
		return result, err
	}
	result.Content, result.Warnings = document.Write(), done.Warnings
	return result, nil
}

// is says that a value is the scalar JSON writes this way.
func (v *Value) is(scalar string) bool { return v != nil && v.scalar == scalar }
