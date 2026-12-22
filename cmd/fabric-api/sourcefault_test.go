package main

import (
	"net/http"
	"reflect"
	"testing"

	"go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
	httptransport "go.idp.xyz/idp-api-fabric/internal/transport/http"
)

// An author is told which requirement a bundle breaks and where, beside the
// refusal as it was; whoever may not import is told nothing of the bundle.
func TestARefusedImportSaysWhichRequirementOnlyToAnImporter(t *testing.T) {
	s := publishFor(t)
	body := uploadRevision("openapi.yaml", wanbSource+"x-a:\n  $ref: ./missing.yaml\n")
	got := s.call(http.MethodPost, s.revisions, "author", body)
	s.require(got, http.StatusUnprocessableEntity, "CONTRACT_SOURCE_INVALID")
	fault, _ := got.body["source_fault"].(map[string]any)
	want := map[string]any{"code": "reference_file_missing", "file": "openapi.yaml", "line": fault["line"], "pointer": "/x-a/$ref"}
	if !reflect.DeepEqual(fault, want) || fault["line"].(float64) < 2 || got.body["detail"] != "The source bundle violates the import requirements." {
		t.Fatalf("the refusal: %v", got.body)
	}
	s.join(s.product, s.workspace, "owner", "only-publisher", "internal_publisher")
	for _, caller := range []string{"only-publisher", "owner", "stranger"} {
		refused := s.call(http.MethodPost, s.revisions, caller, body)
		if refused.status != http.StatusForbidden && refused.status != http.StatusNotFound || refused.body["source_fault"] != nil {
			t.Fatalf("%s: %d %v", caller, refused.status, refused.body)
		}
	}
}

// The contract lists every code the importer gives.
func TestTheContractListsTheCodesOfASourceFault(t *testing.T) {
	for _, code := range []domain.SourceFaultCode{
		domain.FaultEntrypointMissing, domain.FaultInvalidFilePath, domain.FaultInvalidFileCount, domain.FaultDuplicateFilePath,
		domain.FaultBundleTooLarge, domain.FaultNotUTF8, domain.FaultInvalidJSON, domain.FaultInvalidYAML,
		domain.FaultMultipleDocuments, domain.FaultNestingTooDeep, domain.FaultTooManyNodes, domain.FaultYAMLAlias,
		domain.FaultUnsupportedYAMLTag, domain.FaultNonStringKey, domain.FaultDuplicateKey, domain.FaultReferenceBaseUnsupported,
		domain.FaultBothSpecifications, domain.FaultSpecVersionMissing, domain.FaultInfoIncomplete, domain.FaultInvalidReference,
		domain.FaultTooManyReferences, domain.FaultExternalReference, domain.FaultReferenceFileMissing,
		domain.FaultInvalidReferencePointer, domain.FaultReferenceUnresolved, domain.FaultReferenceCycle, domain.FaultReferenceTooDeep,
	} {
		if !httptransport.SourceFaultCode(code).Valid() {
			t.Errorf("the contract has no %q", code)
		}
	}
}
