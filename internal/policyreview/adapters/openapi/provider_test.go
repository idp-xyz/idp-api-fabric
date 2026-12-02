package openapi

import (
	"slices"
	"strings"
	"testing"

	"go.idp.xyz/idp-api-fabric/internal/policyreview/domain"
)

const providerContract = `openapi: 3.1.2
info: {title: WanB Express through the egress gateway, version: v1}
x-idp-provider-auth: {auth_scheme: API_KEY, credential_in: header, credential_name: Authorization, scheme_prefix: Hc-OweDeveloper}
security: [{token: []}]
paths:
  /providers/wanbexpress/v1/parcels:
    post:
      operationId: parcels.create
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                access_token: {type: string}
      responses:
        '201': {description: Created}
components:
  securitySchemes:
    token: {type: http, scheme: bearer}
`

// judgeProvider evaluates the rules of an external provider API on the
// contract and returns the rules that found something, and those undecided.
func judgeProvider(t *testing.T, contract string) (failed, undecided []string) {
	t.Helper()
	source := domain.Source{Specification: domain.OpenAPI, Entrypoint: "openapi.yaml", ProviderID: "wanbexpress",
		Files: []domain.SourceFile{{Path: "openapi.yaml", Content: contract}}}
	var rules []domain.Rule
	for _, rule := range domain.ExternalProviderBaseline().Rules() {
		if strings.HasPrefix(rule.Evaluator, "provider_") {
			rules = append(rules, rule)
		}
	}
	for _, observation := range (Evaluator{}).Evaluate(source, rules) {
		if len(observation.Findings) > 0 {
			failed = append(failed, observation.RuleID)
		}
		if observation.Undecided {
			undecided = append(undecided, observation.RuleID)
		}
	}
	return failed, undecided
}

func TestTheContractOfAnExternalProviderIsHeldToWhatTheGatewayTakes(t *testing.T) {
	if failed, undecided := judgeProvider(t, providerContract); len(failed)+len(undecided) != 0 {
		t.Fatalf("the WanB contract: failed %v, undecided %v", failed, undecided)
	}
	for name, c := range map[string]struct {
		from, to string
		rule     string
	}{
		"an operationId the gateway does not route": {"operationId: parcels.create", "operationId: createParcel", "F04-GOV-029"},
		"a path outside the provider's entry":       {"/providers/wanbexpress/v1/parcels", "/v1/parcels", "F04-GOV-030"},
		"a path of another provider":                {"/providers/wanbexpress/v1/parcels", "/providers/sfintl/v1/parcels", "F04-GOV-030"},
		"no x-idp-provider-auth":                    {"x-idp-provider-auth: {auth_scheme: API_KEY, credential_in: header, credential_name: Authorization, scheme_prefix: Hc-OweDeveloper}\n", "", "F04-GOV-031"},
		"a scheme the gateway does not know":        {"auth_scheme: API_KEY", "auth_scheme: WANB_DEVELOPER_TOKEN", "F04-GOV-031"},
		"a key that is not registered":              {"scheme_prefix: Hc-OweDeveloper}", "scheme_prefix: Hc-OweDeveloper, account: blue-dev}", "F04-GOV-031"},
		"a place for the credential with no name":   {", credential_name: Authorization", "", "F04-GOV-031"},
		"a credential in the extension":             {"scheme_prefix: Hc-OweDeveloper}", "scheme_prefix: Hc-OweDeveloper, api_key: k-123}", "F04-GOV-032"},
		"a token in an example":                     {"access_token: {type: string}", "access_token: {type: string, example: x}\n              example: {access_token: eyJhbGciOi}", "F04-GOV-032"},
	} {
		failed, _ := judgeProvider(t, strings.Replace(providerContract, c.from, c.to, 1))
		if !slices.Contains(failed, c.rule) {
			t.Errorf("%s: failed %v, want %s", name, failed, c.rule)
		}
	}
	if failed, _ := judgeProvider(t, strings.Replace(providerContract, "access_token: {type: string}", "access_token: {type: string, example: ''}", 1)); len(failed) != 0 {
		t.Errorf("an empty example is no value: failed %v", failed)
	}
}
