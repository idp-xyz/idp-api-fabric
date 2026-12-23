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
