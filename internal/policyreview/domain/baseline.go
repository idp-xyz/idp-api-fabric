package domain

import (
	"fmt"
	"slices"
)

// BaselineSetID names the global rule set of the rule registry (F04 §7.1,
// governance/policies/F04_Rules_Registry.json).
const BaselineSetID = "fabric-global-contract-governance"

// The roles that own the rules of the baseline, as the registry names them.
const (
	architectureOwner = "PlatformArchitectureOwner"
	governanceOwner   = "ContractGovernanceOwner"
	securityOwner     = "SecurityOwner"
)

// How the registry says a rule is verified. A rule of the automated subset
// has an evaluator built into a check. A rule enforced outside the check is
// one of a release, a publication or a portal, which a draft revision does
// not have yet: the registry says where it is enforced instead (ADR-0008).
const automatedSubset = "AUTOMATED_SUBSET"

// baseline is the global baseline: the rules the registry states for the MVP
// stage, member for member. A test holds it to the registry, so a rule
// changes there first and here with it.
//
// The rules the registry leaves to V1 are not part of it: nothing of V1 is
// built yet. Every rule of the MVP stage is, also those enforced outside the
// check: a check says of each of them that it was not run there, which is
// what whoever reads the check has to know before relying on it, and leaves
// them out of what it concludes (Summary.Status).
var baseline = []Rule{
	integrity("F04-GOV-001", "Allowed OAS baseline version", "supported_spec_version", automatedSubset),
	quality("F04-GOV-002", "Document must have summary title and version", SeverityBlock, "info_required", automatedSubset),
	quality("F04-GOV-003", "Every path Operation must have stable operationId", SeverityBlock, "operation_id_required", automatedSubset),
	security("F04-GOV-004", "Do not include credential sample or bearer token literal", "secret_scan", automatedSubset),
	security("F04-GOV-005", "Reject non-local HTTP/HTTPS and path-traversal $ref in illustrative policy", "ref_safety", automatedSubset),
	security("F04-GOV-006", "Every business operation must declare security explicitly or effective global security", "operation_security", automatedSubset),
	quality("F04-GOV-007", "Error response must use RFC9457 media type candidate", SeverityWarn, "problem_content", automatedSubset),
	integrity("F04-GOV-008", "OperationId must be unique within document", "operation_id_unique", automatedSubset),
	integrity("F04-GOV-009", "Reject malformed YAML or ambiguous duplicate keys", "parse_safety", automatedSubset),
	security("F04-GOV-010", "Reject internal network URL disclosure", "internal_url_scan", automatedSubset),
	integrity("F04-GOV-011", "Validate against official OAS 3.1 JSON Schema using pinned offline validator", "official_oas_validation", automatedSubset),
	security("F04-GOV-012", "Ensure $ref closure, cycles and budgets are bounded", "ref_closure_budget", automatedSubset),
	{
		ID: "F04-GOV-013", Description: "Run semantic backward compatibility classification and record unknown cases",
		Category: CategoryContractCompatibility, Severity: SeverityBlock, Waivable: true, OwnerRole: governanceOwner,
		Scope: globalBaseline, Stage: stageMVP, Evaluator: comparisonEvaluator, VerificationMode: automatedSubset,
	},
	integrity("F04-GOV-014", "Binding Source Revision Release digest chain is verified", "release_digest", VerificationOutsideCheck),
	security("F04-GOV-015", "PublicationTarget×APIAsset scope, CAS and effective deny are checked", "publication_authorization", VerificationOutsideCheck),
	integrity("F04-GOV-016", "Release preparation requires a current check under the current policy and a waiver for each open waivable rule",
		"approval_binding", VerificationOutsideCheck),
	security("F04-GOV-017", "Examples and descriptions are rendered with HTML sanitization", "sanitized_render", VerificationOutsideCheck),
	integrity("F04-GOV-018", "CheckRun findings include tool version and input digest", "tool_provenance", VerificationOutsideCheck),
	security("F04-GOV-019", "Product rule cannot weaken global mandatory requirements", "policy_monotonicity", VerificationOutsideCheck),
	integrity("F04-GOV-020", "Unsupported spec and parser unknown block publication", "capability_registry", VerificationOutsideCheck),
	security("F04-GOV-025", "Reviewers must be independent authorized principals; not applicable since CR-0001 removed review",
		"four_eyes", VerificationOutsideCheck),
	security("F04-GOV-026", "No private API appears in public portal search or index", "publication_leak_scan", VerificationOutsideCheck),
	integrity("F04-GOV-027", "External producer and gateway truth cannot be represented as fresh when unavailable", "external_dependency_state", VerificationOutsideCheck),
}

// The rules of an external provider API (ADR-0009 §2, CR-0003). Its contract
// is the API of a carrier as IDP workloads reach it through the egress
// gateway, so it is held to what the gateway takes, besides the baseline.
// No rule asks for an API of IDP what only the gateway needs, so these rules
// are a rule set of their own and the baseline, with its digest, stays as it
// is for every other asset.
var externalProvider = []Rule{
	{
		ID: "F04-GOV-029", Description: "Operations of an external provider API carry an operationId the egress gateway accepts",
		Category: CategoryQuality, Severity: SeverityBlock, Waivable: true, OwnerRole: governanceOwner,
		Scope: externalProviderScope, Stage: stageV1, Evaluator: "provider_operation_id", VerificationMode: automatedSubset,
	},
	{
		ID: "F04-GOV-030", Description: "Paths of an external provider API lie under /providers/{provider_id}/ of the egress gateway",
		Category: CategoryIntegrityMandatory, Severity: SeverityBlock, OwnerRole: architectureOwner,
		Scope: externalProviderScope, Stage: stageV1, Evaluator: "provider_path_prefix", VerificationMode: automatedSubset,
	},
	{
		ID: "F04-GOV-031", Description: "x-idp-provider-auth states the provider credential scheme with registered keys only",
		Category: CategoryQuality, Severity: SeverityBlock, Waivable: true, OwnerRole: governanceOwner,
		Scope: externalProviderScope, Stage: stageV1, Evaluator: "provider_auth_extension", VerificationMode: automatedSubset,
	},
	{
		ID: "F04-GOV-032", Description: "No key the egress gateway refuses as sensitive carries a literal value anywhere in the document",
		Category: CategorySecurityMandatory, Severity: SeverityBlock, OwnerRole: securityOwner,
		Scope: externalProviderScope, Stage: stageV1, Evaluator: "provider_sensitive_values", VerificationMode: automatedSubset,
	},
}

// The rules of an API of IDP whose routes the ingress of the gateway
// publishes (ADR-0010 §6): a contract the gateway cannot put in place in one
// piece is not released for it.
var ingress = []Rule{
	ingressRule("F04-GOV-033", "Every path of an ingress API can be published by the gateway, and there is one", "ingress_paths"),
	ingressRule("F04-GOV-034", "No two paths of one shape of an ingress API share a method", "ingress_shapes"),
	ingressRule("F04-GOV-035", "No operation of an ingress API declares a request header beginning with x-idp-", "ingress_headers"),
}

func ingressRule(id, description, evaluator string) Rule {
	return Rule{
		ID: id, Description: description, Category: CategoryIntegrityMandatory, Severity: SeverityBlock,
		OwnerRole: architectureOwner, Scope: ingressScope, Stage: stageV1, Evaluator: evaluator, VerificationMode: automatedSubset,
	}
}

// IngressSetID names the rule set of an API of IDP bound on an ingress: the
// global baseline and the rules of its scope.
const IngressSetID = "fabric-ingress-contract-governance"

const (
	ingressScope          = "INGRESS_API"
	globalBaseline        = "GLOBAL_BASELINE"
	externalProviderScope = "EXTERNAL_PROVIDER_API"
	stageMVP              = "MVP"
	stageV1               = "V1"
)

// security states a rule nothing waives and whose finding blocks.
func security(id, description, evaluator, mode string) Rule {
	return Rule{
		ID: id, Description: description, Category: CategorySecurityMandatory, Severity: SeverityBlock,
		OwnerRole: securityOwner, Scope: globalBaseline, Stage: stageMVP, Evaluator: evaluator, VerificationMode: mode,
	}
}

// integrity states a rule nothing waives and whose finding blocks.
func integrity(id, description, evaluator, mode string) Rule {
	return Rule{
		ID: id, Description: description, Category: CategoryIntegrityMandatory, Severity: SeverityBlock,
		OwnerRole: architectureOwner, Scope: globalBaseline, Stage: stageMVP, Evaluator: evaluator, VerificationMode: mode,
	}
}

// quality states a rule whoever prepares a release may waive for a reason.
func quality(id, description string, severity Severity, evaluator, mode string) Rule {
	return Rule{
		ID: id, Description: description, Category: CategoryQuality, Severity: severity, Waivable: true,
		OwnerRole: governanceOwner, Scope: globalBaseline, Stage: stageMVP, Evaluator: evaluator, VerificationMode: mode,
	}
}

// ExternalProviderSetID names the rule set of an external provider API: the
// global baseline and the rules of its scope.
const ExternalProviderSetID = "fabric-external-provider-contract-governance"

// Baseline is the policy every check of an API of IDP is held to: the global
// baseline of the rule registry. No product adds rules of its own to it yet
// (FR-026).
func Baseline() Policy {
	return mustPolicy(BaselineSetID, baseline)
}

// ExternalProviderBaseline is the policy of an external provider API.
func ExternalProviderBaseline() Policy {
	return mustPolicy(ExternalProviderSetID, append(slices.Clone(baseline), externalProvider...))
}

// IngressBaseline is the policy of an API of IDP bound on an ingress.
func IngressBaseline() Policy {
	return mustPolicy(IngressSetID, append(slices.Clone(baseline), ingress...))
}

// PolicyFor is the policy a revision of an asset is checked under: that of an
// external provider API when the asset names a provider, that of an ingress
// API when a backend of an ingress is bound to it, and the baseline otherwise.
func PolicyFor(providerID string, onIngress bool) Policy {
	switch {
	case providerID != "":
		return ExternalProviderBaseline()
	case onIngress:
		return IngressBaseline()
	}
	return Baseline()
}

func mustPolicy(setID string, rules []Rule) Policy {
	policy, err := NewPolicy(setID, rules)
	if err != nil {
		// The rules are constants of this package, and a test holds them
		// to what a policy is.
		panic(fmt.Sprintf("the rule set %s is no policy: %v", setID, err))
	}
	return policy
}
