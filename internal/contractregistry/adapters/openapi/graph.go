package openapi

import (
	"slices"

	yaml "github.com/oasdiff/yaml3"

	"go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
)

// The graph of a bundle is read without expanding it. Its vertices are the
// mappings and sequences of the files, and its edges what each holds or
// refers to.
type vertex struct {
	file  string
	node  *yaml.Node
	edges []edge
	// defines are the schemas under $defs: they are applied only by a
	// reference, so that holding them is no step of a cycle.
	defines []int
}

type edge struct {
	to   int
	step step
	// reference is the value of the $ref the edge is, and nil for what a
	// vertex holds.
	reference *yaml.Node
}

type step uint8

const (
	// other: the step is not one a schema takes to another.
	other step = iota
	// same: a schema applies another to the same value, as $ref and allOf do.
	same
	// child: a schema applies another to a value inside its value, as items
	// does. A value is finite, so a schema may return to itself this way.
	child
)

// The keywords of a schema by the step they take, and by what they hold: one
// schema, or a list or a mapping of them.
var (
	oneSchema = map[string]step{"additionalProperties": child, "unevaluatedProperties": child, "items": child,
		"contains": child, "unevaluatedItems": child, "propertyNames": child,
		"not": same, "if": same, "then": same, "else": same}
	schemaLists    = map[string]step{"prefixItems": child, "allOf": same, "anyOf": same, "oneOf": same}
	schemaMappings = map[string]step{"properties": child, "patternProperties": child, "dependentSchemas": same}
)

// visit adds a node and all it holds and refers to, and checks every
// reference on the way.
func (b *bundle) visit(file string, node *yaml.Node) (int, error) {
	if id, ok := b.ids[node]; ok {
		return id, nil
	}
	id := len(b.vertices)
	b.ids[node] = id
	b.vertices = append(b.vertices, vertex{file: file, node: node})
	var edges []edge

	if reference := b.mapping[node]["$ref"]; reference != nil {
		broken := func(code domain.SourceFaultCode) (int, error) {
			return 0, at(code, file, b.documents[file], reference)
		}
		b.references++
		if b.references > maxReferences {
			return broken(domain.FaultTooManyReferences)
		}
		if !nonemptyString(reference) || len(reference.Value) > maxReferenceBytes {
			return broken(domain.FaultInvalidReference)
		}
		name, target, code := b.target(file, reference.Value)
		if code != "" {
			return broken(code)
		}
		if !b.used[name] {
			b.used[name] = true
			b.queue = append(b.queue, name)
		}
		to, err := b.visit(name, target)
		if err != nil {
			return 0, err
		}
		edges = append(edges, edge{to: to, step: same, reference: reference})
	}
	for _, held := range node.Content {
		if held.Kind == yaml.MappingNode || held.Kind == yaml.SequenceNode {
			if _, err := b.visit(file, held); err != nil {
				return 0, err
			}
		}
	}

	// What is held has its vertex by now.
	hold := func(held *yaml.Node, taken step) {
		if to, ok := b.ids[held]; ok {
			edges = append(edges, edge{to: to, step: taken})
		}
	}
	var defines []int
	switch node.Kind {
	case yaml.SequenceNode:
		for _, item := range node.Content {
			hold(item, other)
		}
	case yaml.MappingNode:
		for i := 0; i+1 < len(node.Content); i += 2 {
			key, value := node.Content[i].Value, node.Content[i+1]
			switch key {
			case "schema", "payload":
				if to, ok := b.ids[value]; ok {
					b.seeds = append(b.seeds, to)
				}
			case "components":
				for _, schema := range b.mapping[b.mapping[value]["schemas"]] {
					if to, ok := b.ids[schema]; ok {
						b.seeds = append(b.seeds, to)
					}
				}
			}
			// A keyword that holds several has an edge to each of them; a
			// reference written in their place is followed all the same.
			several := func(taken step) {
				if b.mapping[value]["$ref"] != nil {
					hold(value, other)
					return
				}
				for j, member := range value.Content {
					if value.Kind == yaml.SequenceNode || j%2 == 1 {
						hold(member, taken)
					}
				}
			}
			if taken, ok := oneSchema[key]; ok {
				hold(value, taken)
			} else if taken, ok := schemaLists[key]; ok && value.Kind == yaml.SequenceNode {
				several(taken)
			} else if taken, ok := schemaMappings[key]; ok && value.Kind == yaml.MappingNode {
				several(taken)
			} else if (key == "$defs" || key == "definitions") && value.Kind == yaml.MappingNode {
				for j := 1; j < len(value.Content); j += 2 {
					if to, ok := b.ids[value.Content[j]]; ok {
						defines = append(defines, to)
					}
				}
			} else {
				hold(value, other)
			}
		}
	}
	b.vertices[id].edges, b.vertices[id].defines = edges, defines
	return id, nil
}

// judge refuses the cycles that no value ends, and the chains of references
// that are too long.
//
// A schema may return to itself through a value inside its value: a tree
// whose children are trees is finite, as each tree is. Every other cycle is
// refused: one that applies schemas to the same value for ever, and one that
// runs through anything that is not a schema.
//
// The vertices that reach one another are a group. A reference within a
// group adds nothing to the depth of a chain, and one that leads out of it
// adds one. Without a cycle every vertex is a group of its own, so that the
// depth is the number of references of the longest chain. Neither verdict
// depends on where the reading began.
func (b *bundle) judge() error {
	group, groups := b.groups()
	schema := b.schemas()
	for _, members := range groups {
		if err := b.judgeCycles(members, group, schema); err != nil {
			return err
		}
	}
	// The groups a group leads to come before it.
	depth := make([]int, len(groups))
	for i, members := range groups {
		for _, v := range members {
			for _, e := range b.vertices[v].edges {
				if to := group[e.to]; to != i {
					depth[i] = max(depth[i], cost(e)+depth[to])
				}
			}
		}
	}
	for v := range b.vertices {
		if depth[group[v]] > maxReferenceDepth {
			return b.tooDeep(group[v], group, groups, depth)
		}
	}
	return nil
}

func cost(e edge) int {
	if e.reference != nil {
		return 1
	}
	return 0
}

// tooDeep names the first reference past the bound on a longest chain from a
// group that is too deep.
func (b *bundle) tooDeep(from int, group []int, groups [][]int, depth []int) error {
	for hops := 0; ; {
		next := -1
		for _, v := range groups[from] {
			for _, e := range b.vertices[v].edges {
				to := group[e.to]
				if next >= 0 || to == from || hops+cost(e)+depth[to] <= maxReferenceDepth {
					continue
				}
				next, hops = to, hops+cost(e)
				if hops > maxReferenceDepth {
					file := b.vertices[v].file
					return at(domain.FaultReferenceTooDeep, file, b.documents[file], e.reference)
				}
			}
		}
		from = next
	}
}

// judgeCycles refuses a group that has a cycle which is not one of schemas
// that each pass through a child value.
func (b *bundle) judgeCycles(members []int, group []int, schema []bool) error {
	own := group[members[0]]
	refused := func(v int, reference *yaml.Node) error {
		file := b.vertices[v].file
		return at(domain.FaultReferenceCycle, file, b.documents[file], reference)
	}
	cyclic, foreign := len(members) > 1, false
	for _, v := range members {
		for _, e := range b.vertices[v].edges {
			if group[e.to] == own {
				cyclic = true
				foreign = foreign || e.step == other || !schema[v]
			}
		}
	}
	if !cyclic {
		return nil
	}
	if foreign {
		for _, v := range members {
			for _, e := range b.vertices[v].edges {
				if e.reference != nil && group[e.to] == own {
					return refused(v, e.reference)
				}
			}
		}
	}
	// A cycle without a step into a child is one of the other steps alone.
	open, done := map[int]bool{}, map[int]bool{}
	var descend func(v int) error
	descend = func(v int) error {
		open[v] = true
		for _, e := range b.vertices[v].edges {
			if group[e.to] != own || e.step == child || done[e.to] {
				continue
			}
			if open[e.to] {
				if e.reference != nil {
					return refused(v, e.reference)
				}
				return refused(e.to, b.vertices[e.to].node)
			}
			if err := descend(e.to); err != nil {
				return err
			}
		}
		open[v], done[v] = false, true
		return nil
	}
	for _, v := range members {
		if !done[v] {
			if err := descend(v); err != nil {
				return err
			}
		}
	}
	return nil
}

// schemas tells which vertices are read as schemas: those that stand where
// the specification has one, and what a schema leads to as a schema does.
func (b *bundle) schemas() []bool {
	schema := make([]bool, len(b.vertices))
	queue := slices.Clone(b.seeds)
	for len(queue) > 0 {
		v := queue[len(queue)-1]
		queue = queue[:len(queue)-1]
		if schema[v] {
			continue
		}
		schema[v] = true
		queue = append(queue, b.vertices[v].defines...)
		for _, e := range b.vertices[v].edges {
			if e.step != other {
				queue = append(queue, e.to)
			}
		}
	}
	return schema
}

// groups are the strongly connected components of the graph (Tarjan), each
// after those it leads to, with the members in the order they were read, and
// the group of every vertex.
func (b *bundle) groups() (group []int, groups [][]int) {
	group = make([]int, len(b.vertices))
	order, low := make([]int, len(b.vertices)), make([]int, len(b.vertices))
	open := make([]bool, len(b.vertices))
	var stack []int
	count := 0
	var descend func(v int)
	descend = func(v int) {
		count++
		order[v], low[v], open[v] = count, count, true
		stack = append(stack, v)
		for _, e := range b.vertices[v].edges {
			switch {
			case order[e.to] == 0:
				descend(e.to)
				low[v] = min(low[v], low[e.to])
			case open[e.to]:
				low[v] = min(low[v], order[e.to])
			}
		}
		if low[v] != order[v] {
			return
		}
		from := len(stack) - 1
		for stack[from] != v {
			from--
		}
		members := slices.Clone(stack[from:])
		stack = stack[:from]
		slices.Sort(members)
		for _, member := range members {
			group[member], open[member] = len(groups), false
		}
		groups = append(groups, members)
	}
	for v := range b.vertices {
		if order[v] == 0 {
			descend(v)
		}
	}
	return group, groups
}
