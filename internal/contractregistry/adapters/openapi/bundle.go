package openapi

import (
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	yaml "github.com/oasdiff/yaml3"

	"go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
)

// The versions of each specification a revision is recorded in. A revision
// records the one its entrypoint declares.
var (
	specVersions      = []string{"3.1.0", "3.1.1", "3.1.2"}
	eventSpecVersions = []string{"3.1.0"}
)

const (
	maxNodes          = 262144
	maxNodeDepth      = 64
	maxReferences     = 16384
	maxReferenceDepth = 16
	maxReferenceBytes = 1024
)

var (
	invalidPointerEscape = regexp.MustCompile(`~([^01]|$)`)
	unescapePointer      = strings.NewReplacer("~1", "/", "~0", "~")
	escapePointer        = strings.NewReplacer("~", "~0", "/", "~1")
	errorLine            = regexp.MustCompile(`line (\d+)`)
)

// Capture checks the envelope of the entrypoint, OpenAPI or AsyncAPI, and
// resolves JSON Pointer references within the uploaded files. No filesystem
// or network loader is involved. Both are read the same way: their
// references are Reference Objects with a relative file path and a pointer.
func Capture(entrypoint string, files []domain.SourceFile) (domain.SourceSnapshot, error) {
	if !domain.ValidSourcePath(entrypoint) || len(files) < 1 || len(files) > domain.MaxSourceFiles {
		if len(files) < 1 || len(files) > domain.MaxSourceFiles {
			return domain.SourceSnapshot{}, fault(domain.FaultInvalidFileCount, "")
		}
		return domain.SourceSnapshot{}, fault(domain.FaultInvalidFilePath, "")
	}
	bundle := &bundle{
		documents: make(map[string]*yaml.Node, len(files)),
		files:     make(map[string]domain.SourceFile, len(files)),
		mapping:   make(map[*yaml.Node]map[string]*yaml.Node),
		active:    make(map[*yaml.Node]bool),
		heights:   make(map[*yaml.Node]int),
		used:      map[string]bool{entrypoint: true},
		queue:     []string{entrypoint},
	}
	var byteCount int
	for _, file := range files {
		byteCount += len(file.Content)
		if byteCount > domain.MaxSourceBytes {
			return domain.SourceSnapshot{}, fault(domain.FaultBundleTooLarge, "")
		}
		if !utf8.ValidString(file.Content) {
			return domain.SourceSnapshot{}, fault(domain.FaultNotUTF8, file.Path)
		}
		if !domain.ValidSourcePath(file.Path) {
			return domain.SourceSnapshot{}, fault(domain.FaultInvalidFilePath, "")
		}
		if bundle.documents[file.Path] != nil {
			return domain.SourceSnapshot{}, fault(domain.FaultDuplicateFilePath, file.Path)
		}
		root, err := readDocument(file)
		if err != nil {
			return domain.SourceSnapshot{}, err
		}
		bundle.indexed, bundle.root = file.Path, root
		if err := bundle.index(root, 0); err != nil {
			return domain.SourceSnapshot{}, err
		}
		bundle.documents[file.Path] = root
		bundle.files[file.Path] = file
	}
	document := bundle.documents[entrypoint]
	if document == nil {
		return domain.SourceSnapshot{}, fault(domain.FaultEntrypointMissing, entrypoint)
	}
	root := bundle.mapping[document]
	specification, supported := domain.OpenAPI, specVersions
	version := root["openapi"]
	if event := root["asyncapi"]; event != nil {
		if version != nil {
			return domain.SourceSnapshot{}, at(domain.FaultBothSpecifications, entrypoint, document, event)
		}
		specification, supported, version = domain.AsyncAPI, eventSpecVersions, event
	}
	if version == nil || version.ShortTag() != "!!str" || version.Kind != yaml.ScalarNode {
		return domain.SourceSnapshot{}, at(domain.FaultSpecVersionMissing, entrypoint, document, version)
	}
	if !slices.Contains(supported, version.Value) {
		return domain.SourceSnapshot{}, domain.ErrUnsupportedSpecVersion
	}
	info := bundle.mapping[root["info"]]
	if !nonemptyString(info["title"]) || !nonemptyString(info["version"]) {
		return domain.SourceSnapshot{}, at(domain.FaultInfoIncomplete, entrypoint, document, root["info"])
	}

	// Include every file named by a reference, checking each captured file
	// in full since later checks receive its original bytes.
	closure := make([]domain.SourceFile, 0, len(files))
	for i := 0; i < len(bundle.queue); i++ {
		name := bundle.queue[i]
		if _, err := bundle.walk(name, bundle.documents[name], 0); err != nil {
			return domain.SourceSnapshot{}, err
		}
		closure = append(closure, bundle.files[name])
	}
	return domain.CaptureSource(entrypoint, specification, version.Value, closure)
}

func readDocument(file domain.SourceFile) (*yaml.Node, error) {
	if path.Ext(file.Path) == ".json" && !json.Valid([]byte(file.Content)) {
		invalid := fault(domain.FaultInvalidJSON, file.Path)
		var syntax *json.SyntaxError
		if errors.As(json.Unmarshal([]byte(file.Content), new(any)), &syntax) {
			invalid.Line = 1 + strings.Count(file.Content[:min(int(syntax.Offset), len(file.Content))], "\n")
		}
		return nil, invalid
	}
	decoder := yaml.NewDecoder(strings.NewReader(file.Content))
	var document, next yaml.Node
	if err := decoder.Decode(&document); err != nil || len(document.Content) != 1 {
		return nil, unreadable(file.Path, err)
	}
	switch err := decoder.Decode(&next); {
	case err == nil:
		second := fault(domain.FaultMultipleDocuments, file.Path)
		second.Line = next.Line
		return nil, second
	case err != io.EOF:
		return nil, unreadable(file.Path, err)
	}
	return document.Content[0], nil
}

// unreadable is a file the YAML reader refused. Of what the reader says, only
// the line is passed on: the rest may quote the file.
func unreadable(file string, err error) error {
	invalid := fault(domain.FaultInvalidYAML, file)
	if err != nil {
		if found := errorLine.FindStringSubmatch(err.Error()); found != nil {
			invalid.Line, _ = strconv.Atoi(found[1])
		}
	}
	return invalid
}

func nonemptyString(node *yaml.Node) bool {
	return node != nil && node.Kind == yaml.ScalarNode && node.ShortTag() == "!!str" && strings.TrimSpace(node.Value) != ""
}

type bundle struct {
	documents map[string]*yaml.Node
	files     map[string]domain.SourceFile
	mapping   map[*yaml.Node]map[string]*yaml.Node
	nodes     int

	active     map[*yaml.Node]bool
	heights    map[*yaml.Node]int
	references int
	used       map[string]bool
	queue      []string

	// indexed is the file index reads and root its document.
	indexed string
	root    *yaml.Node
}

// index bounds the syntax tree and builds unambiguous pointer lookups.
func (b *bundle) index(node *yaml.Node, depth int) error {
	b.nodes++
	broken := func(code domain.SourceFaultCode, where *yaml.Node) error { return at(code, b.indexed, b.root, where) }
	if depth > maxNodeDepth {
		return broken(domain.FaultNestingTooDeep, node)
	}
	if b.nodes > maxNodes {
		return broken(domain.FaultTooManyNodes, node)
	}
	if node.Kind == yaml.AliasNode {
		return broken(domain.FaultYAMLAlias, node)
	}
	switch node.ShortTag() {
	case "!!map", "!!seq", "!!str", "!!bool", "!!null", "!!int", "!!float", "!!timestamp":
	default:
		return broken(domain.FaultUnsupportedYAMLTag, node)
	}
	if node.Kind == yaml.MappingNode {
		keys := make(map[string]*yaml.Node, len(node.Content)/2)
		for i := 0; i < len(node.Content); i += 2 {
			key := node.Content[i]
			if key.Kind != yaml.ScalarNode || key.ShortTag() != "!!str" {
				return broken(domain.FaultNonStringKey, key)
			}
			if keys[key.Value] != nil {
				return broken(domain.FaultDuplicateKey, key)
			}
			switch key.Value {
			case "$id", "$anchor", "$dynamicAnchor", "$dynamicRef", "$recursiveAnchor", "$recursiveRef":
				return broken(domain.FaultReferenceBaseUnsupported, key)
			}
			keys[key.Value] = node.Content[i+1]
		}
		b.mapping[node] = keys
	}
	for _, child := range node.Content {
		if err := b.index(child, depth+1); err != nil {
			return err
		}
	}
	return nil
}

// walk checks the graph without expanding it. Caching the longest ref path
// from each node also enforces the depth limit when that node is shared.
func (b *bundle) walk(file string, node *yaml.Node, hops int) (int, error) {
	broken := func(code domain.SourceFaultCode, where *yaml.Node) (int, error) {
		return 0, at(code, file, b.documents[file], where)
	}
	if b.active[node] {
		return broken(domain.FaultReferenceCycle, node)
	}
	if hops > maxReferenceDepth {
		return broken(domain.FaultReferenceTooDeep, node)
	}
	if height, ok := b.heights[node]; ok {
		if hops+height > maxReferenceDepth {
			return broken(domain.FaultReferenceTooDeep, node)
		}
		return height, nil
	}
	b.active[node] = true
	defer delete(b.active, node)

	var height int
	if reference := b.mapping[node]["$ref"]; reference != nil {
		b.references++
		if b.references > maxReferences {
			return broken(domain.FaultTooManyReferences, reference)
		}
		if !nonemptyString(reference) || len(reference.Value) > maxReferenceBytes {
			return broken(domain.FaultInvalidReference, reference)
		}
		name, target, code := b.target(file, reference.Value)
		if code != "" {
			return broken(code, reference)
		}
		// What the target would be refused for is said of the reference
		// that leads there.
		if b.active[target] {
			return broken(domain.FaultReferenceCycle, reference)
		}
		if hops+1+b.heights[target] > maxReferenceDepth {
			return broken(domain.FaultReferenceTooDeep, reference)
		}
		if !b.used[name] {
			b.used[name] = true
			b.queue = append(b.queue, name)
		}
		targetHeight, err := b.walk(name, target, hops+1)
		if err != nil {
			return 0, err
		}
		height = targetHeight + 1
	}
	for _, child := range node.Content {
		childHeight, err := b.walk(file, child, hops)
		if err != nil {
			return 0, err
		}
		height = max(height, childHeight)
	}
	b.heights[node] = height
	return height, nil
}

// target resolves a reference made in a file, or says by a code why it
// cannot.
func (b *bundle) target(file, value string) (string, *yaml.Node, domain.SourceFaultCode) {
	ref, err := url.Parse(value)
	if err != nil || ref.Scheme != "" || ref.Opaque != "" || ref.Host != "" ||
		ref.User != nil || ref.RawQuery != "" || ref.ForceQuery || path.IsAbs(ref.Path) {
		return "", nil, domain.FaultExternalReference
	}
	name := file
	if ref.Path != "" {
		name = path.Join(path.Dir(file), ref.Path)
	}
	if name == ".." || strings.HasPrefix(name, "../") {
		return "", nil, domain.FaultExternalReference
	}
	target := b.documents[name]
	if !domain.ValidSourcePath(name) || target == nil {
		return "", nil, domain.FaultReferenceFileMissing
	}
	if ref.Fragment == "" {
		return name, target, ""
	}
	pointer, ok := strings.CutPrefix(ref.Fragment, "/")
	if !ok || invalidPointerEscape.MatchString(pointer) {
		return "", nil, domain.FaultInvalidReferencePointer
	}
	for _, segment := range strings.Split(pointer, "/") {
		key := unescapePointer.Replace(segment)
		switch target.Kind {
		case yaml.MappingNode:
			target = b.mapping[target][key]
		case yaml.SequenceNode:
			index, err := strconv.Atoi(key)
			if err != nil || index < 0 || index >= len(target.Content) || strconv.Itoa(index) != key {
				return "", nil, domain.FaultReferenceUnresolved
			}
			target = target.Content[index]
		default:
			return "", nil, domain.FaultReferenceUnresolved
		}
		if target == nil {
			return "", nil, domain.FaultReferenceUnresolved
		}
	}
	return name, target, ""
}

// fault is a refusal of the bundle, of the file if it is a path of one.
func fault(code domain.SourceFaultCode, file string) *domain.SourceFault {
	if !domain.ValidSourcePath(file) {
		file = ""
	}
	return &domain.SourceFault{Code: code, File: file}
}

// at is a refusal of what stands at a node of the document of a file, or of
// the file where there is no node.
func at(code domain.SourceFaultCode, file string, document, node *yaml.Node) error {
	refused := fault(code, file)
	if node != nil {
		refused.Line = node.Line
		if pointer, found := pointerTo(document, node, ""); found && len(pointer) <= domain.MaxFaultPointer {
			refused.Pointer = pointer
		}
	}
	return refused
}

// pointerTo is the JSON Pointer of a node at or below from, which prefix
// points at. A key is pointed at as its member is. It stops at the node, so
// it reads no further into a document than index did.
func pointerTo(from, node *yaml.Node, prefix string) (string, bool) {
	if from == node {
		return prefix, true
	}
	for i, child := range from.Content {
		step := prefix
		switch from.Kind {
		case yaml.MappingNode:
			key := from.Content[i-i%2]
			if key.Kind == yaml.ScalarNode && key.ShortTag() == "!!str" {
				step += "/" + escapePointer.Replace(key.Value)
			}
		case yaml.SequenceNode:
			step += "/" + strconv.Itoa(i)
		}
		if pointer, found := pointerTo(child, node, step); found {
			return pointer, true
		}
	}
	return "", false
}
