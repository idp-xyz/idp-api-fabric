package reference

import (
	"cmp"
	"maps"
	"math"
	"slices"
	"strings"

	yaml "github.com/oasdiff/yaml3"

	registry "go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
)

// What the index keeps of one contract at most. An operation past it is
// found by itself and no longer by its fields.
const indexedFields = 100_000

// Index reads the operations of a recorded source for the search, with the
// fields the reference lists and to the same bounds. A source that cannot be
// read has none.
func Index(specification registry.Specification, entrypoint string, files []registry.SourceFile) (operations []registry.SearchOperation) {
	defer func() {
		// A contract is untrusted input: one that breaks the loader is one
		// that cannot be read.
		if recover() != nil {
			operations = nil
		}
	}()
	if specification == registry.AsyncAPI {
		return indexEvents(entrypoint, files)
	}
	doc, err := load(entrypoint, files)
	if err != nil || doc.Paths == nil {
		return nil
	}
	total := 0
	budget := newWalkBudget()
	// The index has a bound of its own on the fields.
	budget.fields = math.MaxInt
	paths := doc.Paths.Map()
	for _, path := range slices.Sorted(maps.Keys(paths)) {
		item := paths[path]
		if item == nil {
			continue
		}
		byMethod := item.Operations()
		for _, method := range slices.Sorted(maps.Keys(byMethod)) {
			op := byMethod[method]
			if op == nil {
				continue
			}
			found := indexed{seen: map[[3]string]bool{}}
			for _, p := range operationParameters(item.Parameters, op.Parameters) {
				found.add(p.In, "", p.Name, p.Description)
			}
			// Past the bound the fields of an operation are dropped, so those
			// of the bodies of the rest of the document are not walked.
			full := total > indexedFields
			if !full && op.RequestBody != nil && op.RequestBody.Value != nil {
				for _, body := range contents(op.RequestBody.Value.Content, false, false, budget) {
					found.schema(registry.InBody, "", body.Fields)
				}
			}
			if !full && op.Responses != nil {
				responses := op.Responses.Map()
				for _, code := range slices.Sorted(maps.Keys(responses)) {
					if ref := responses[code]; ref != nil && ref.Value != nil {
						for _, body := range contents(ref.Value.Content, false, false, budget) {
							found.schema(registry.InResponse, code, body.Fields)
						}
					}
				}
			}
			if total += len(found.fields); total > indexedFields {
				found.fields = nil
			}
			operations = append(operations, registry.SearchOperation{
				Method: method, Path: path, OperationID: op.OperationID, Summary: op.Summary, Tags: op.Tags, Fields: found.fields,
			})
		}
	}
	return operations
}

type indexed struct {
	fields []registry.SearchField
	seen   map[[3]string]bool
}

// add keeps the first field of a place: the media types of a body and the
// choices of a schema repeat them.
func (i *indexed) add(in, status, path, description string) {
	key := [3]string{in, status, path}
	if i.seen[key] || path == "" && description == "" {
		return
	}
	i.seen[key] = true
	i.fields = append(i.fields, registry.SearchField{In: in, Status: status, Path: path, Description: description})
}

func (i *indexed) schema(in, status string, fields []field) {
	for n, path := range fieldPaths(fields) {
		// A row without a type is the note that closes a list that was cut.
		if fields[n].Type != "" {
			i.add(in, status, path, fields[n].Description)
		}
	}
}

// fieldPaths is where each row of a schema stands, as in receiver.city or
// items[].sku. The portal does the same (contract-model.js), and
// cmd/fabric-portal/testdata/field_paths.json holds both to it.
func fieldPaths(fields []field) []string {
	paths := make([]string, len(fields))
	var stack []string // what the fields one level down start with
	for n, f := range fields {
		depth := min(f.Depth, len(stack))
		base := ""
		if depth > 0 {
			base = stack[depth-1]
		}
		path := base
		// "one of #1" names a choice, not a field.
		if f.Name != "" && !strings.Contains(f.Name, " of #") {
			if path != "" && !strings.HasSuffix(path, ".") {
				path += "."
			}
			path += f.Name
		}
		paths[n] = path
		if strings.HasPrefix(f.Type, "array of ") {
			path += "[]"
		}
		stack = append(stack[:depth], path)
	}
	return paths
}

// indexEvents reads the channels, operations and message names of an
// AsyncAPI contract, 2 or 3, from its entrypoint. What it takes from another
// file it names by the reference alone.
func indexEvents(entrypoint string, files []registry.SourceFile) []registry.SearchOperation {
	var root map[string]any
	for _, file := range files {
		if file.Path == entrypoint && yaml.Unmarshal([]byte(file.Content), &root) != nil {
			return nil
		}
	}
	// resolve follows references within the document; name is what the last
	// reference it met calls its target.
	resolve := func(value any) (object map[string]any, name string) {
		object, _ = value.(map[string]any)
		for range 8 {
			ref, ok := object["$ref"].(string)
			if !ok {
				break
			}
			parts := strings.Split(ref, "/")
			name = strings.ReplaceAll(strings.ReplaceAll(parts[len(parts)-1], "~1", "/"), "~0", "~")
			target := any(root)
			if !strings.HasPrefix(ref, "#/") {
				target = nil
			}
			for _, part := range parts[1:] {
				next, _ := target.(map[string]any)
				target = next[strings.ReplaceAll(strings.ReplaceAll(part, "~1", "/"), "~0", "~")]
			}
			object, _ = target.(map[string]any)
		}
		return object, name
	}
	text := func(object map[string]any, names ...string) string {
		for _, name := range names {
			if value, ok := object[name].(string); ok && value != "" {
				return value
			}
		}
		return ""
	}
	tagsOf := func(object map[string]any) []string {
		var tags []string
		list, _ := object["tags"].([]any)
		for _, value := range list {
			tag, _ := resolve(value)
			if name := text(tag, "name"); name != "" {
				tags = append(tags, name)
			}
		}
		return tags
	}
	message := func(found *indexed, key string, value any) {
		object, ref := resolve(value)
		if choices, ok := object["oneOf"].([]any); ok {
			for _, choice := range choices {
				inner, name := resolve(choice)
				found.add(registry.InMessage, "", cmp.Or(text(inner, "name"), name), text(inner, "summary", "title", "description"))
			}
			return
		}
		found.add(registry.InMessage, "", cmp.Or(text(object, "name"), key, ref), text(object, "summary", "title", "description"))
	}
	channels, _ := root["channels"].(map[string]any)
	var operations []registry.SearchOperation

	if version, _ := root["asyncapi"].(string); strings.HasPrefix(version, "2.") {
		for _, address := range slices.Sorted(maps.Keys(channels)) {
			channel, _ := resolve(channels[address])
			count := len(operations)
			for _, action := range []string{"publish", "subscribe"} {
				op, ok := channel[action].(map[string]any)
				if !ok {
					continue
				}
				found := indexed{seen: map[[3]string]bool{}}
				if value, ok := op["message"]; ok {
					message(&found, "", value)
				}
				operations = append(operations, registry.SearchOperation{
					Method: strings.ToUpper(action), Path: address, OperationID: text(op, "operationId"),
					Summary: text(op, "summary", "title"), Tags: tagsOf(op), Fields: found.fields,
				})
			}
			if count == len(operations) {
				operations = append(operations, registry.SearchOperation{
					Method: "CHANNEL", Path: address, Summary: text(channel, "summary", "description"),
				})
			}
		}
		return operations
	}

	addressOf := func(id string) string {
		channel, _ := resolve(channels[id])
		return cmp.Or(text(channel, "address"), id)
	}
	used := map[string]bool{}
	byID, _ := root["operations"].(map[string]any)
	for _, id := range slices.Sorted(maps.Keys(byID)) {
		op, _ := resolve(byID[id])
		ref, _ := op["channel"].(map[string]any)
		_, channelID := resolve(ref)
		used[channelID] = true
		channel, _ := resolve(channels[channelID])
		found := indexed{seen: map[[3]string]bool{}}
		listed, _ := op["messages"].([]any)
		if len(listed) == 0 {
			named, _ := channel["messages"].(map[string]any)
			for _, key := range slices.Sorted(maps.Keys(named)) {
				message(&found, key, named[key])
			}
		}
		for _, value := range listed {
			message(&found, "", value)
		}
		operations = append(operations, registry.SearchOperation{
			Method: strings.ToUpper(text(op, "action")), Path: addressOf(channelID), OperationID: id,
			Summary: text(op, "summary", "title"), Tags: tagsOf(op), Fields: found.fields,
		})
	}
	for _, id := range slices.Sorted(maps.Keys(channels)) {
		if used[id] {
			continue
		}
		channel, _ := resolve(channels[id])
		found := indexed{seen: map[[3]string]bool{}}
		named, _ := channel["messages"].(map[string]any)
		for _, key := range slices.Sorted(maps.Keys(named)) {
			message(&found, key, named[key])
		}
		operations = append(operations, registry.SearchOperation{
			Method: "CHANNEL", Path: addressOf(id), OperationID: id, Summary: text(channel, "summary", "title"), Fields: found.fields,
		})
	}
	return operations
}
