// Package reference builds a read-only reference from a recorded OpenAPI bundle.
package reference

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/url"
	"slices"
	"strings"

	"github.com/getkin/kin-openapi/openapi3"

	bundle "go.idp.xyz/idp-api-fabric/internal/contractregistry/adapters/openapi"
	registry "go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
)

// Source is the source-file projection shared by revision reads and Release bundles.
type Source struct {
	Entrypoint string `json:"entrypoint"`
	Files      []struct {
		Path    string `json:"path"`
		Content []byte `json:"content_base64"`
	} `json:"files"`
}

type Document struct {
	Title       string      `json:"title"`
	Version     string      `json:"version"`
	OpenAPI     string      `json:"openapi"`
	Description string      `json:"description,omitempty"`
	Query       string      `json:"-"`
	Servers     []server    `json:"servers,omitempty"`
	Operations  []operation `json:"operations"`
}

type server struct {
	URL         string `json:"url"`
	Description string `json:"description,omitempty"`
}

type operation struct {
	Anchor      string       `json:"-"`
	OperationID string       `json:"operation_id,omitempty"`
	Method      string       `json:"method"`
	Path        string       `json:"path"`
	Summary     string       `json:"summary,omitempty"`
	Description string       `json:"description,omitempty"`
	Parameters  []parameter  `json:"parameters,omitempty"`
	RequestBody *requestBody `json:"request_body,omitempty"`
	Responses   []response   `json:"responses,omitempty"`
	Samples     []sample     `json:"samples,omitempty"`
	// Credentials are the headers that carry what the operation's security
	// requirement asks for, as the samples send them. OtherCredentials tells
	// that it asks for more than those headers.
	Credentials      []credentialHeader `json:"credentials,omitempty"`
	OtherCredentials bool               `json:"other_credentials,omitempty"`
}

type credentialHeader struct {
	Header string `json:"header"`
	Prefix string `json:"prefix,omitempty"`
}

type parameter struct {
	Name        string   `json:"name"`
	In          string   `json:"in"`
	Type        string   `json:"type"`
	Description string   `json:"description,omitempty"`
	Required    bool     `json:"required"`
	Minimum     *float64 `json:"minimum,omitempty"`
	Maximum     *float64 `json:"maximum,omitempty"`
	Default     any      `json:"default,omitempty"`
	// Enum lists the values the parameter takes, or each item of an array.
	Enum []string `json:"enum,omitempty"`
	// Limits holds what the members above do not say, and is set only by
	// ReadWithLimits.
	Limits *limits `json:"limits,omitempty"`
}

type requestBody struct {
	Description string    `json:"description,omitempty"`
	Required    bool      `json:"required"`
	Contents    []content `json:"contents,omitempty"`
	// Sample is the body the code samples send, in SampleMediaType.
	SampleMediaType string `json:"sample_media_type,omitempty"`
	Sample          string `json:"sample,omitempty"`
}

type response struct {
	Code        string    `json:"code"`
	Description string    `json:"description,omitempty"`
	Contents    []content `json:"contents,omitempty"`
}

type content struct {
	MediaType string    `json:"media_type"`
	Problem   bool      `json:"problem,omitempty"`
	Fields    []field   `json:"fields,omitempty"`
	Examples  []example `json:"examples,omitempty"`
	// Sample is JSON text built from the schema of a JSON response the contract
	// gives no example of. Only ReadWithLimits sets it.
	Sample string `json:"sample,omitempty"`
}

type example struct {
	Name  string          `json:"name,omitempty"`
	Value json.RawMessage `json:"value"`
}

// Read builds the reference as the partner portal publishes it.
func Read(source Source, query string) (Document, error) {
	return read(source, query, false)
}

// ReadWithLimits is Read with the limits of every parameter and field as data,
// for a reader that shows and compares them, and with a sample of each JSON
// response the contract gives no example of.
func ReadWithLimits(source Source) (Document, error) {
	return read(source, "", true)
}

func read(source Source, query string, limited bool) (Document, error) {
	sources := make([]registry.SourceFile, 0, len(source.Files))
	for _, file := range source.Files {
		sources = append(sources, registry.SourceFile{Path: file.Path, Content: string(file.Content)})
	}
	doc, err := load(source.Entrypoint, sources)
	if err != nil {
		return Document{}, err
	}
	view := Document{Title: doc.Info.Title, Version: doc.Info.Version, OpenAPI: doc.OpenAPI,
		Description: doc.Info.Description, Query: query}
	for _, s := range doc.Servers {
		if s != nil {
			view.Servers = append(view.Servers, server{URL: s.URL, Description: s.Description})
		}
	}
	if doc.Paths == nil {
		return view, nil
	}
	match := strings.ToLower(strings.TrimSpace(query))
	paths := doc.Paths.Map()
	budget := newWalkBudget()
	for _, path := range slices.Sorted(maps.Keys(paths)) {
		item := paths[path]
		if item == nil {
			continue
		}
		operations := item.Operations()
		for _, method := range slices.Sorted(maps.Keys(operations)) {
			op := operations[method]
			if op == nil || !strings.Contains(strings.ToLower(method+" "+path+" "+op.Summary), match) {
				continue
			}
			entry := operation{Anchor: fmt.Sprintf("operation-%d", len(view.Operations)+1),
				OperationID: op.OperationID, Method: method, Path: path, Summary: op.Summary, Description: op.Description}
			parameters := operationParameters(item.Parameters, op.Parameters)
			for _, p := range parameters {
				field := parameter{Name: p.Name, In: p.In, Type: "any", Description: p.Description, Required: p.Required}
				if schema := parameterSchema(p); schema != nil {
					field.Type = schemaType(schema)
					field.Minimum, field.Maximum, field.Default = schema.Min, schema.Max, schema.Default
					field.Enum = enumOf(schema)
					if limited {
						field.Limits = parameterLimits(schema)
					}
				}
				entry.Parameters = append(entry.Parameters, field)
			}
			if op.RequestBody != nil && op.RequestBody.Value != nil {
				body := op.RequestBody.Value
				entry.RequestBody = &requestBody{Description: body.Description, Required: body.Required,
					Contents: contents(body.Content, limited, false, budget)}
			}
			if op.Responses != nil {
				responses := op.Responses.Map()
				for _, code := range slices.Sorted(maps.Keys(responses)) {
					next := response{Code: code}
					if ref := responses[code]; ref != nil && ref.Value != nil {
						if ref.Value.Description != nil {
							next.Description = *ref.Value.Description
						}
						next.Contents = contents(ref.Value.Content, limited, limited, budget)
					}
					entry.Responses = append(entry.Responses, next)
				}
			}
			sent := operationRequest(doc, method, path, parameters, op)
			for _, c := range sent.credentials {
				entry.Credentials = append(entry.Credentials, credentialHeader{Header: c.header, Prefix: c.prefix})
			}
			entry.OtherCredentials = sent.otherAuth
			// A contract of very many operations has no samples for the last
			// of them.
			if budget.samples > 0 {
				if entry.RequestBody != nil {
					entry.RequestBody.SampleMediaType, entry.RequestBody.Sample = sent.contentType, sent.body
					budget.samples -= len(sent.body)
				}
				entry.Samples = codeSamples(sent)
				for _, sample := range entry.Samples {
					budget.samples -= len(sample.Code)
				}
			}
			view.Operations = append(view.Operations, entry)
		}
	}
	return view, nil
}

// load resolves a captured OpenAPI bundle. Nothing outside it is read.
func load(entrypointPath string, sources []registry.SourceFile) (*openapi3.T, error) {
	files := make(map[string][]byte, len(sources))
	for _, file := range sources {
		files["/"+file.Path] = []byte(file.Content)
	}
	snapshot, err := bundle.Capture(entrypointPath, sources)
	if err != nil {
		return nil, err
	}
	if snapshot.Specification != registry.OpenAPI {
		return nil, errors.New("the reference viewer needs an OpenAPI source")
	}
	entrypoint := &url.URL{Scheme: "https", Host: "fabric-bundle.invalid", Path: "/" + entrypointPath}
	loader := openapi3.NewLoader()
	loader.IsExternalRefsAllowed = true
	loader.ReadFromURIFunc = func(_ *openapi3.Loader, location *url.URL) ([]byte, error) {
		if file, ok := files[location.Path]; ok && location.Scheme == entrypoint.Scheme &&
			location.Host == entrypoint.Host && location.RawQuery == "" && location.User == nil {
			return file, nil
		}
		return nil, errors.New("reference outside the captured source bundle")
	}
	return loader.LoadFromURI(entrypoint)
}

// operationParameters lists the path's shared parameters, each replaced by an
// operation parameter with the same name and location.
func operationParameters(shared, own openapi3.Parameters) []*openapi3.Parameter {
	var merged []*openapi3.Parameter
	for _, list := range []openapi3.Parameters{shared, own} {
		for _, ref := range list {
			if ref == nil || ref.Value == nil {
				continue
			}
			p := ref.Value
			if i := slices.IndexFunc(merged, func(m *openapi3.Parameter) bool { return m.Name == p.Name && m.In == p.In }); i >= 0 {
				merged[i] = p
			} else {
				merged = append(merged, p)
			}
		}
	}
	return merged
}

func parameterSchema(p *openapi3.Parameter) *openapi3.Schema {
	if p.Schema != nil && p.Schema.Value != nil {
		return p.Schema.Value
	}
	for _, name := range slices.Sorted(maps.Keys(p.Content)) {
		if media := p.Content[name]; media != nil && media.Schema != nil && media.Schema.Value != nil {
			return media.Schema.Value
		}
	}
	return nil
}

func contents(mediaTypes openapi3.Content, limited, sampled bool, budget *walkBudget) []content {
	var listed []content
	for _, name := range slices.Sorted(maps.Keys(mediaTypes)) {
		media := mediaTypes[name]
		if media == nil {
			continue
		}
		base, _, _ := strings.Cut(name, ";")
		base = strings.ToLower(strings.TrimSpace(base))
		next := content{MediaType: name,
			Problem:  base == "application/problem+json" || base == "application/problem+xml",
			Fields:   schemaFieldsOf(media.Schema, limited, budget),
			Examples: examplesOf(media)}
		// An example kept outside the contract is still one it gives.
		if sampled && isJSON(name) && len(next.Examples) == 0 && len(media.Examples) == 0 {
			if budget.samples > 0 {
				next.Sample = schemaSample(media.Schema, true)
				budget.samples -= len(next.Sample)
			}
		}
		listed = append(listed, next)
	}
	return listed
}

// examplesOf uses inline examples only. The source still carries external example URLs.
func examplesOf(media *openapi3.MediaType) []example {
	var examples []example
	add := func(name string, value any) {
		encoded, err := json.Marshal(value)
		if err == nil {
			examples = append(examples, example{Name: name, Value: encoded})
		}
	}
	if media.Example != nil {
		add("", media.Example)
	}
	for _, name := range slices.Sorted(maps.Keys(media.Examples)) {
		ref := media.Examples[name]
		if ref != nil && ref.Value != nil && ref.Value.Value != nil {
			add(name, ref.Value.Value)
		}
	}
	if len(examples) == 0 && media.Schema != nil && media.Schema.Value != nil {
		schema := media.Schema.Value
		if schema.Example != nil {
			add("", schema.Example)
		} else if len(schema.Examples) > 0 {
			add("", schema.Examples[0])
		}
	}
	return examples
}
