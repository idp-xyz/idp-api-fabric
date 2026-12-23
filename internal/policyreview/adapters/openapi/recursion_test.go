package openapi_test

import (
	"fmt"
	"reflect"
	"testing"

	"go.idp.xyz/idp-api-fabric/internal/policyreview/adapters/openapi"
	"go.idp.xyz/idp-api-fabric/internal/policyreview/domain"
)

// Neither the rules nor the comparison follow a schema into itself, and a
// change inside one that returns to itself is told as the same change inside
// one that does not.
func TestARecursiveSchemaIsCheckedAndComparedAsAnyOther(t *testing.T) {
	document := func(next, label string) string {
		return "openapi: 3.1.2\ninfo: {title: Trees, version: '1'}\n" +
			"paths: {/nodes: {get: {operationId: list, security: [{}], responses: {'200': {description: OK, content: {application/json: {schema: {$ref: '#/components/schemas/Node'}}}}," +
			" '400': {$ref: '#/components/responses/Refused'}}}}}\n" +
			"components:\n  responses:\n    Refused: {description: Refused, content: {application/problem+json: {schema: {$ref: '#/components/schemas/Node'}}}}\n" +
			fmt.Sprintf("  schemas:\n    Node: {type: object, properties: {label: {type: %s}, next: %s}}\n", label, next)
	}
	const itself = "{type: array, items: {$ref: '#/components/schemas/Node'}}"
	const plain = "{type: array, items: {type: string}}"

	for _, observation := range (openapi.Evaluator{}).Evaluate(comparisonSource(document(itself, "string")), domain.Baseline().Rules()) {
		switch observation.RuleID {
		case "F04-GOV-007", "F04-GOV-011", "F04-GOV-012":
			if observation.Undecided || len(observation.Findings) > 0 {
				t.Errorf("%s: undecided %v, %v", observation.RuleID, observation.Undecided, observation.Findings)
			}
		}
	}

	compare := func(next string) domain.Comparison {
		return (openapi.Comparator{}).Compare(comparisonSource(document(next, "string")), comparisonSource(document(next, "integer")))
	}
	if got, want := compare(itself), compare(plain); len(want.Changes) != 1 || !reflect.DeepEqual(got, want) {
		t.Errorf("in the recursive schema %+v, in the plain one %+v", got, want)
	}
	if got := (openapi.Comparator{}).Compare(comparisonSource(document(itself, "string")), comparisonSource(document(itself, "string"))); got.Classification != domain.Compatible {
		t.Errorf("unchanged: %+v", got)
	}
}
