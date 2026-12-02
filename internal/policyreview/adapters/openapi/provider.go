package openapi

import (
	"regexp"
	"strconv"
	"strings"
)

// The rules of an external provider API (ADR-0009 §2): its contract is the
// API of a carrier as IDP workloads reach it through the egress gateway, and
// the gateway publishes its routes. The forms are those of the gateway
// (internal/fabricpub/domain/envelope.go and
// contracts/gateway/policies/credential-binding.schema.json of gateway
// commit 2d86c43).

var gatewayOperationID = regexp.MustCompile(`^[a-z][a-z0-9_.-]{2,127}$`)

// The keys x-idp-provider-auth may hold, and the credential schemes of a
// gateway credential binding. The extension says how the provider is called,
// never with what: no credential, account or tenant is written in it.
var (
	providerAuthKeys    = []string{"auth_scheme", "credential_in", "credential_name", "scheme_prefix", "oauth2_scopes"}
	providerAuthSchemes = []string{"API_KEY", "OAUTH2_CLIENT_CREDENTIALS", "OAUTH2_AUTHORIZATION_CODE", "HMAC_REQUEST_SIGNING", "MTLS_CLIENT_CERT"}
)

// gatewaySensitive are the nine keys the gateway refuses with a value in a
// route intent, whatever their case.
var gatewaySensitive = map[string]bool{
	"password": true, "client_secret": true, "secret_value": true, "api_key": true, "access_token": true,
	"refresh_token": true, "private_key": true, "authorization": true, "bearer_token": true,
}

// F04-GOV-029: every operation under paths has an operationId the gateway
// routes. One without an operationId is the finding of F04-GOV-003.
func (b *bundle) providerOperationID() judgment {
	listed := b.surface()
	judged := judgment{undecided: listed.unclear}
	for _, operation := range listed.operations {
		if operation.webhook {
			continue
		}
		if id, isText := operation.node.member("operationId").text(); isText && !gatewayOperationID.MatchString(id) {
			judged.findings = append(judged.findings, found{
				under(operation.node, "operationId"),
				"the operationId " + strconv.Quote(id) + " is not one the egress gateway routes; use 3 to 128 lower case letters, digits, '_', '.' and '-', starting with a letter",
			})
		}
	}
	return judged
}

// F04-GOV-030: every path is under the logical entry of the provider on the
// egress gateway.
func (b *bundle) providerPathPrefix() judgment {
	if b.source.ProviderID == "" {
		return judgment{undecided: true}
	}
	prefix := "/providers/" + b.source.ProviderID + "/"
	paths := b.entrypoint().member("paths")
	switch {
	case paths == nil:
		return judgment{}
	case paths.kind != mapping:
		return judgment{undecided: true}
	}
	var judged judgment
	for _, path := range paths.keys {
		if !strings.HasPrefix(path, "x-") && !strings.HasPrefix(path, prefix) {
			judged.findings = append(judged.findings, found{
				at(paths.members[path]),
				"the path " + strconv.Quote(path) + " is not under " + prefix + ", where IDP workloads reach the provider through the egress gateway",
			})
		}
	}
	return judged
}

// F04-GOV-031: the document states how the provider is called in
// x-idp-provider-auth, with the registered keys only.
func (b *bundle) providerAuth() judgment {
	entry := b.entrypoint()
	declared := entry.member("x-idp-provider-auth")
	if declared == nil {
		return judgment{findings: []found{{
			at(entry), "the document does not say how the provider is called; state x-idp-provider-auth with its auth_scheme",
		}}}
	}
	if declared.kind != mapping {
		return judgment{findings: []found{{at(declared), "x-idp-provider-auth is a mapping of the registered keys"}}}
	}
	var judged judgment
	finding := func(key, message string) {
		judged.findings = append(judged.findings, found{under(declared, key), message})
	}
	for _, key := range declared.keys {
		if !contains(providerAuthKeys, key) {
			finding(key, "x-idp-provider-auth holds only "+strings.Join(providerAuthKeys, ", ")+"; "+strconv.Quote(key)+
				" is none of them, and a credential is never written in a contract")
		}
	}
	if scheme, isText := declared.member("auth_scheme").text(); !isText || !contains(providerAuthSchemes, scheme) {
		finding("auth_scheme", "auth_scheme is one of the credential schemes of the gateway: "+strings.Join(providerAuthSchemes, ", "))
	}
	if where := declared.member("credential_in"); where != nil {
		if value, isText := where.text(); !isText || (value != "header" && value != "query") {
			finding("credential_in", "credential_in is header or query")
		}
		if name, isText := declared.member("credential_name").text(); !isText || strings.TrimSpace(name) == "" {
			finding("credential_name", "credential_in names where the credential goes; credential_name says under which name")
		}
	}
	if prefix := declared.member("scheme_prefix"); prefix != nil {
		if _, isText := prefix.text(); !isText {
			finding("scheme_prefix", "scheme_prefix is a text")
		}
	}
	if scopes := declared.member("oauth2_scopes"); scopes != nil {
		valid := scopes.kind == sequence
		for _, item := range scopes.items {
			if value, isText := item.text(); !isText || strings.TrimSpace(value) == "" {
				valid = false
			}
		}
		if !valid {
			finding("oauth2_scopes", "oauth2_scopes is a list of scope names")
		}
	}
	return judged
}

// F04-GOV-032: none of the keys the gateway refuses carries a literal value,
// anywhere in any file. A key with a structure under it, such as a property
// of a schema that is named access_token, describes a value and is not one.
func (b *bundle) providerSensitiveValues() judgment {
	var judged judgment
	b.walk(func(n *node) {
		for _, key := range n.keys {
			value := n.members[key]
			if gatewaySensitive[strings.ToLower(key)] && literal(value) {
				judged.findings = append(judged.findings, found{
					at(value), "the key " + strconv.Quote(key) + " carries a value; the egress gateway refuses it, and a contract describes a credential, never holds one",
				})
			}
		}
	})
	return judged
}

// literal reports whether a node is a scalar the gateway would take as a
// value: a text that is not empty, true, or a number other than zero.
func literal(n *node) bool {
	if n == nil || n.kind != scalar {
		return false
	}
	switch n.tag {
	case "!!str":
		return n.value != ""
	case "!!bool":
		return strings.EqualFold(n.value, "true")
	case "!!int", "!!float":
		number, err := strconv.ParseFloat(strings.ReplaceAll(n.value, "_", ""), 64)
		return err != nil || number != 0
	case "!!null":
		return false
	default:
		return true
	}
}

func contains(values []string, value string) bool {
	for _, each := range values {
		if each == value {
			return true
		}
	}
	return false
}
