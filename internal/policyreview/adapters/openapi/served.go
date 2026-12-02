package openapi

import (
	"strings"

	"go.idp.xyz/idp-api-fabric/internal/policyreview/domain"
)

// ServedOperation is an operation an OpenAPI contract says the API serves:
// its operationId, its method in upper case and its path as written.
type ServedOperation struct {
	ID     string
	Method string
	Path   string
}

// ServedOperations lists the operations under the paths of an OpenAPI source,
// following path items that are references as the rules do. Webhooks are
// called by the API, not served by it, and are not listed. Complete is false
// when the source cannot be read in full or something between the entrypoint
// and an operation is not what OpenAPI says it is: an operation may then be
// missing from the list.
func ServedOperations(source domain.Source) (operations []ServedOperation, complete bool) {
	b := read(source)
	if !b.readable() {
		return nil, false
	}
	complete = true
	paths := b.entrypoint().member("paths")
	if paths == nil {
		return nil, true
	}
	if paths.kind != mapping {
		return nil, false
	}
	for _, path := range paths.keys {
		if strings.HasPrefix(path, "x-") {
			continue
		}
		var listed surface
		b.pathItem(paths.members[path], false, 0, &listed)
		complete = complete && !listed.unclear
		for _, operation := range listed.operations {
			id, _ := operation.node.member("operationId").text()
			operations = append(operations, ServedOperation{ID: id, Method: strings.ToUpper(operation.node.token), Path: path})
		}
	}
	return operations, complete
}
