package openapi

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
)

// schemas is a document whose components are the given schemas, each one
// line of YAML.
func schemas(lines ...string) string {
	return header + "components:\n  schemas:\n    " + strings.Join(lines, "\n    ") + "\n"
}

const to = "{$ref: '#/components/schemas/%s'}"

func ref(name string) string { return fmt.Sprintf(to, name) }

func TestCaptureTakesASchemaThatReturnsThroughAChildValue(t *testing.T) {
	array := "{type: array, items: " + ref("Node") + "}"
	for name, body := range map[string]string{
		"array":                  schemas("Node: {type: object, properties: {children: " + array + "}}"),
		"anyOf with null":        schemas("Node: {properties: {parent: {anyOf: [" + ref("Node") + ", {type: 'null'}]}}}"),
		"map":                    schemas("Node: {type: object, additionalProperties: " + ref("Node") + "}"),
		"mutual":                 schemas("Node: {properties: {leaf: "+ref("Leaf")+"}}", "Leaf: {properties: {node: "+ref("Node")+"}}"),
		"allOf with a child":     schemas("Base: {type: object}", "Node: {allOf: ["+ref("Base")+", {properties: {next: "+ref("Node")+"}}]}"),
		"child then allOf":       schemas("Node: {properties: {next: {allOf: [" + ref("Node") + "]}}}"),
		"pattern properties":     schemas("Node: {patternProperties: {'^x': " + ref("Node") + "}}"),
		"prefix items":           schemas("Node: {prefixItems: [" + ref("Node") + "]}"),
		"other child keywords":   schemas("Node: {contains: " + ref("Node") + ", unevaluatedItems: " + ref("Node") + ", unevaluatedProperties: " + ref("Node") + ", propertyNames: " + ref("Node") + "}"),
		"a schema of a body":     header + "paths: {/a: {get: {responses: {'200': {content: {application/json: {schema: " + ref("Node") + "}}}}}}}\ncomponents: {schemas: {Node: {items: " + ref("Node") + "}}}\n",
		"written under $defs":    header + "schema: {properties: {a: {$ref: '#/schema/$defs/N'}}, $defs: {N: {$ref: '#/schema'}}}\n",
		"a property named allOf": schemas("Node: {properties: {allOf: " + ref("Node") + "}}"),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := Capture("openapi.yaml", []domain.SourceFile{{Path: "openapi.yaml", Content: body}}); err != nil {
				t.Fatal(err)
			}
		})
	}
	// A file that is a schema, referred to by one.
	files := []domain.SourceFile{
		{Path: "openapi.yaml", Content: header + "schema: {$ref: 'node.yaml'}\n"},
		{Path: "node.yaml", Content: "type: object\nproperties: {next: {$ref: '#'}}\n"},
	}
	if _, err := Capture("openapi.yaml", files); err != nil {
		t.Fatal(err)
	}
}

func TestCaptureRefusesACycleNoValueEnds(t *testing.T) {
	node := ref("Node")
	for name, body := range map[string]string{
		"onto itself":      schemas("Node: " + node),
		"bare references":  schemas("Node: "+ref("Leaf"), "Leaf: "+node),
		"allOf":            schemas("Node: {allOf: [" + node + "]}"),
		"anyOf":            schemas("Node: {anyOf: [{type: 'null'}, " + node + "]}"),
		"oneOf":            schemas("Node: {oneOf: [" + node + "]}"),
		"not":              schemas("Node: {not: " + node + "}"),
		"conditions":       schemas("Node: {if: " + node + ", then: {type: string}}"),
		"dependentSchemas": schemas("Node: {dependentSchemas: {a: " + node + "}}"),
		// One way round passes a child, the other does not.
		"a second way":                schemas("Node: {properties: {a: " + node + "}, allOf: [" + node + "]}"),
		"sibling keywords":            schemas("Node: {$ref: '#/components/schemas/Node', properties: {a: " + node + "}}"),
		"a path item":                 header + "paths: {/a: {get: {callbacks: {items: {x: {$ref: '#/paths/~1a'}}}}}}\n",
		"parameters":                  header + "components: {parameters: {P: {schema: {type: string}, content: {items: {$ref: '#/components/parameters/P'}}}}}\n",
		"a mapping that is no schema": header + "components: {headers: {items: {$ref: '#/components/headers'}}}\n",
		"the document":                schemas("Node: {properties: {a: {$ref: '#'}}}"),
		"an example":                  schemas("Node: {example: {a: " + node + "}}"),
	} {
		t.Run(name, func(t *testing.T) {
			_, err := Capture("openapi.yaml", []domain.SourceFile{{Path: "openapi.yaml", Content: body}})
			var fault *domain.SourceFault
			if !errors.As(err, &fault) || fault.Code != domain.FaultReferenceCycle || !strings.HasSuffix(fault.Pointer, "$ref") {
				t.Fatalf("got %v %+v, want a reference cycle at a $ref", err, fault)
			}
		})
	}
}

// The depth is of the references that lead on, whichever of two schemas that
// need each other is read first.
func TestTheDepthOfARecursionDoesNotDependOnWhereItIsEntered(t *testing.T) {
	// Node and Leaf need each other, and Leaf leads on through a chain.
	build := func(first, second string, chain int) string {
		lines := []string{"Node: {properties: {leaf: " + ref("Leaf") + "}}",
			"Leaf: {properties: {node: " + ref("Node") + ", tail: " + ref("C0") + "}}"}
		for i := range chain {
			lines = append(lines, fmt.Sprintf("C%d: %s", i, ref(fmt.Sprintf("C%d", i+1))))
		}
		lines = append(lines, fmt.Sprintf("C%d: {type: string}", chain))
		return header + "paths:\n  /a: {get: {responses: {'200': {content: {a/b: {schema: " + ref(first) + "}}}}}}\n" +
			"  /b: {get: {responses: {'200': {content: {a/b: {schema: " + ref(second) + "}}}}}}\n" +
			strings.TrimPrefix(schemas(lines...), header)
	}
	// One reference of the operation, one into the chain and those of the
	// chain.
	for _, chain := range []int{maxReferenceDepth - 2, maxReferenceDepth - 1} {
		for _, order := range [][2]string{{"Node", "Leaf"}, {"Leaf", "Node"}} {
			_, err := Capture("openapi.yaml", []domain.SourceFile{{Path: "openapi.yaml", Content: build(order[0], order[1], chain)}})
			var fault *domain.SourceFault
			if taken := chain == maxReferenceDepth-2; taken && err != nil {
				t.Errorf("chain of %d entered at %s: %v", chain, order[0], err)
			} else if !taken && (!errors.As(err, &fault) || fault.Code != domain.FaultReferenceTooDeep) {
				t.Errorf("chain of %d entered at %s: got %v, want too deep", chain, order[0], err)
			}
		}
	}
}
