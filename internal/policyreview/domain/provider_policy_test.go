package domain_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"go.idp.xyz/idp-api-fabric/internal/policyreview/domain"
)

// An external provider API is held to the baseline and to the rules the
// registry scopes to it, member for member (ADR-0009 §2). An API of IDP is
// held to the baseline alone, whose digest the rules of the provider do not
// touch.
func TestAnExternalProviderAPIIsHeldToTheBaselineAndTheRulesOfItsScope(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "governance", "policies", "F04_Rules_Registry.json"))
	if err != nil {
		t.Fatal(err)
	}
	var registry struct {
		Rules []struct {
			domain.Rule
			NormativeSource string `json:"normative_source"`
		} `json:"rules"`
	}
	if err := json.Unmarshal(raw, &registry); err != nil {
		t.Fatal(err)
	}
	var want []domain.Rule
	for _, stated := range registry.Rules {
		if stated.Stage == "MVP" || stated.Scope == "EXTERNAL_PROVIDER_API" {
			want = append(want, stated.Rule)
		}
	}
	slices.SortFunc(want, func(a, b domain.Rule) int { return strings.Compare(a.ID, b.ID) })
	provider := domain.ExternalProviderBaseline()
	if got := provider.Rules(); !slices.Equal(got, want) || len(got) != 27 || provider.SetID() != domain.ExternalProviderSetID {
		t.Fatalf("the rule set of an external provider API has %d rules, the registry %d", len(got), len(want))
	}
	if domain.PolicyFor("wanbexpress", false).Digest() != provider.Digest() || domain.PolicyFor("", false).Digest() != domain.Baseline().Digest() ||
		provider.Digest() == domain.Baseline().Digest() {
		t.Error("the policy is not chosen by the provider of the asset")
	}
	for _, id := range []string{"F04-GOV-029", "F04-GOV-030", "F04-GOV-031", "F04-GOV-032"} {
		if _, found := domain.Baseline().Rule(id); found {
			t.Errorf("the baseline of an API of IDP holds %s", id)
		}
	}
}

// An API of IDP bound on an ingress is held to the baseline and the rules the
// registry scopes to it, none of which can be waived (ADR-0010 §6). Binding
// changes nothing for any other asset.
func TestAnIngressAPIIsHeldToTheBaselineAndTheRulesOfItsScope(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "governance", "policies", "F04_Rules_Registry.json"))
	if err != nil {
		t.Fatalf("read the rule registry: %v", err)
	}
	var registry struct {
		Rules []struct {
			domain.Rule
			NormativeSource string `json:"normative_source"`
		} `json:"rules"`
	}
	if err := json.Unmarshal(raw, &registry); err != nil {
		t.Fatalf("the rule registry is not what this test reads: %v", err)
	}
	want := domain.Baseline().Rules()
	for _, stated := range registry.Rules {
		if stated.Scope == "INGRESS_API" {
			if stated.Waivable || stated.Category != domain.CategoryIntegrityMandatory {
				t.Errorf("%s can be waived", stated.ID)
			}
			want = append(want, stated.Rule)
		}
	}
	slices.SortFunc(want, func(a, b domain.Rule) int { return strings.Compare(a.ID, b.ID) })
	ingress := domain.IngressBaseline()
	if got := ingress.Rules(); !slices.Equal(got, want) || len(got) != 26 || ingress.SetID() != domain.IngressSetID {
		t.Fatalf("the rule set of an ingress API has %d rules, the registry %d", len(got), len(want))
	}
	if domain.PolicyFor("", true).Digest() != ingress.Digest() || ingress.Digest() == domain.Baseline().Digest() ||
		domain.PolicyFor("wanbexpress", true).Digest() != domain.ExternalProviderBaseline().Digest() {
		t.Error("the policy is not chosen by the provider of the asset and its binding")
	}
}
