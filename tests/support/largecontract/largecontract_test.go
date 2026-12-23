package largecontract_test

import (
	"crypto/sha256"
	"fmt"
	"testing"

	capture "go.idp.xyz/idp-api-fabric/internal/contractregistry/adapters/openapi"
	"go.idp.xyz/idp-api-fabric/internal/contractregistry/adapters/openapi/reference"
	registry "go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
	rules "go.idp.xyz/idp-api-fabric/internal/policyreview/adapters/openapi"
	review "go.idp.xyz/idp-api-fabric/internal/policyreview/domain"
	"go.idp.xyz/idp-api-fabric/tests/support/largecontract"
)

// A contract of the size real applications write is taken, judged without
// refusing its right regular expressions, and searched to its last operation.
func TestAContractOfARealSizeIsTakenCheckedAndSearched(t *testing.T) {
	for _, operations := range []int{160, 450} {
		content := string(largecontract.JSON(largecontract.Options{Operations: operations}))
		files := []registry.SourceFile{{Path: "openapi.json", Content: content}}
		snapshot, err := capture.Capture("openapi.json", files)
		if err != nil {
			t.Fatalf("%d operations: %v", operations, err)
		}
		source := review.Source{Entrypoint: "openapi.json", Files: []review.SourceFile{{Path: "openapi.json", Content: content}},
			Specification: review.Specification(snapshot.Specification),
			Digest:        fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(content)))}
		for _, observation := range (rules.Evaluator{}).Evaluate(source, review.Baseline().Rules()) {
			switch observation.RuleID {
			case "F04-GOV-001", "F04-GOV-009", "F04-GOV-011":
				if observation.Undecided || len(observation.Findings) > 0 {
					t.Errorf("%d operations: %s: undecided %v, %v", operations, observation.RuleID, observation.Undecided, observation.Findings)
				}
			}
		}
		if got := len(reference.Index(snapshot.Specification, "openapi.json", files)); got != operations {
			t.Errorf("the search index holds %d of %d operations", got, operations)
		}
	}
}

// Schemas that all refer to one another end every reading of them.
func TestADenseRecursionIsReadToItsEnd(t *testing.T) {
	const schemas, refs, operations = 750, 16, 450
	content := largecontract.Dense(schemas, refs, operations, "string")
	files := []registry.SourceFile{{Path: "openapi.json", Content: string(content)}}
	snapshot, err := capture.Capture("openapi.json", files)
	if err != nil {
		t.Fatal(err)
	}
	source := func(content []byte) review.Source {
		return review.Source{Specification: review.Specification(snapshot.Specification), Entrypoint: "openapi.json",
			Closure: review.ClosureVerified, Files: []review.SourceFile{{Path: "openapi.json", Content: string(content)}},
			Digest: fmt.Sprintf("sha256:%x", sha256.Sum256(content))}
	}
	(rules.Evaluator{}).Evaluate(source(content), review.Baseline().Rules())
	changed := (rules.Comparator{}).Compare(source(content), source(largecontract.Dense(schemas, refs, operations, "integer")))
	if len(changed.Changes) != 1 || changed.Changes[0].Code != "COMPONENTS_CHANGED" {
		t.Errorf("a change in one schema: %+v", changed)
	}
	view := reference.Source{Entrypoint: "openapi.json"}
	view.Files = append(view.Files, struct {
		Path    string `json:"path"`
		Content []byte `json:"content_base64"`
	}{"openapi.json", content})
	document, err := reference.ReadWithLimits(view)
	if err != nil || len(document.Operations) != operations {
		t.Fatalf("reference: %d operations, %v", len(document.Operations), err)
	}
	if got := len(reference.Index(snapshot.Specification, "openapi.json", files)); got != operations {
		t.Errorf("the search index holds %d of %d operations", got, operations)
	}
}
