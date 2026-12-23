package openapi

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
)

// Every refusal of a bundle says which requirement it breaks and, where that
// is known, where. The header is lines 1 and 2.
func TestCaptureSaysWhichRequirementABundleBreaksAndWhere(t *testing.T) {
	entry := func(body string) []domain.SourceFile {
		return []domain.SourceFile{{Path: "openapi.yaml", Content: header + body}}
	}
	with := func(body, name, content string) []domain.SourceFile {
		return append(entry(body), domain.SourceFile{Path: name, Content: content})
	}
	chain := "x-a: {$ref: '#/c0'}\n"
	for i := range maxReferenceDepth + 1 {
		chain += fmt.Sprintf("c%d: {$ref: '#/c%d'}\n", i, i+1)
	}
	chain += fmt.Sprintf("c%d: 1\n", maxReferenceDepth+1)
	many := []domain.SourceFile{}
	for i := range domain.MaxSourceFiles + 1 {
		many = append(many, domain.SourceFile{Path: fmt.Sprintf("f%d.yaml", i), Content: header})
	}
	const at = "openapi.yaml"
	long := strings.Repeat("k", domain.MaxFaultPointer)
	for _, test := range []struct {
		name  string
		files []domain.SourceFile
		want  domain.SourceFault
	}{
		{"no entrypoint", []domain.SourceFile{{Path: "other.yaml", Content: header}},
			domain.SourceFault{Code: domain.FaultEntrypointMissing, File: at}},
		{"file path", with("", "../secret.yaml", "a: 1\n"), domain.SourceFault{Code: domain.FaultInvalidFilePath}},
		{"no files", nil, domain.SourceFault{Code: domain.FaultInvalidFileCount}},
		{"too many files", many, domain.SourceFault{Code: domain.FaultInvalidFileCount}},
		{"repeated path", with("", at, header), domain.SourceFault{Code: domain.FaultDuplicateFilePath, File: at}},
		{"too large", entry("#" + strings.Repeat("x", domain.MaxSourceBytes)), domain.SourceFault{Code: domain.FaultBundleTooLarge}},
		{"not UTF-8", entry("a: \xff\n"), domain.SourceFault{Code: domain.FaultNotUTF8, File: at}},
		{"not JSON", with("", "s.json", "{\n\"a\": 1,\n}\n"), domain.SourceFault{Code: domain.FaultInvalidJSON, File: "s.json", Line: 3}},
		{"not YAML", entry("a: b\nc: d: e\n"), domain.SourceFault{Code: domain.FaultInvalidYAML, File: at, Line: 4}},
		{"empty", with("", "s.yaml", ""), domain.SourceFault{Code: domain.FaultInvalidYAML, File: "s.yaml"}},
		{"two documents", entry("---\nother: true\n"), domain.SourceFault{Code: domain.FaultMultipleDocuments, File: at, Line: 3}},
		{"too deep", entry("x: " + strings.Repeat("[", maxNodeDepth+1) + strings.Repeat("]", maxNodeDepth+1) + "\n"),
			domain.SourceFault{Code: domain.FaultNestingTooDeep, File: at, Line: 3, Pointer: "/x" + strings.Repeat("/0", maxNodeDepth)}},
		{"too many nodes", entry("x: [" + strings.Repeat("1,", maxNodes) + "1]\n"),
			domain.SourceFault{Code: domain.FaultTooManyNodes, File: at, Line: 3, Pointer: fmt.Sprintf("/x/%d", maxNodes-11)}},
		{"alias", entry("x/y: [&a {type: string}, *a]\n"), domain.SourceFault{Code: domain.FaultYAMLAlias, File: at, Line: 3, Pointer: "/x~1y/1"}},
		{"tag", entry("x: !!binary aGk=\n"), domain.SourceFault{Code: domain.FaultUnsupportedYAMLTag, File: at, Line: 3, Pointer: "/x"}},
		{"number as key", entry("responses:\n  200: {description: OK}\n"),
			domain.SourceFault{Code: domain.FaultNonStringKey, File: at, Line: 4, Pointer: "/responses"}},
		{"repeated key", entry("schema:\n  type: string\n  type: number\n"),
			domain.SourceFault{Code: domain.FaultDuplicateKey, File: at, Line: 5, Pointer: "/schema/type"}},
		{"reference base", with("", "s.json", "{\n  \"$id\": \"https://example.test/s\"\n}"),
			domain.SourceFault{Code: domain.FaultReferenceBaseUnsupported, File: "s.json", Line: 2, Pointer: "/$id"}},
		{"long pointer", entry(long + ": {$id: a}\n"), domain.SourceFault{Code: domain.FaultReferenceBaseUnsupported, File: at, Line: 3}},
		{"both", entry("asyncapi: 3.1.0\n"), domain.SourceFault{Code: domain.FaultBothSpecifications, File: at, Line: 3, Pointer: "/asyncapi"}},
		{"no version", []domain.SourceFile{{Path: at, Content: "info: {title: a, version: b}\n"}},
			domain.SourceFault{Code: domain.FaultSpecVersionMissing, File: at}},
		{"version no string", []domain.SourceFile{{Path: at, Content: "openapi: 3.1\n"}},
			domain.SourceFault{Code: domain.FaultSpecVersionMissing, File: at, Line: 1, Pointer: "/openapi"}},
		{"no title", []domain.SourceFile{{Path: at, Content: "openapi: 3.1.2\ninfo: {version: v1}\n"}},
			domain.SourceFault{Code: domain.FaultInfoIncomplete, File: at, Line: 2, Pointer: "/info"}},
		{"reference no string", entry("x: {$ref: 1}\n"), domain.SourceFault{Code: domain.FaultInvalidReference, File: at, Line: 3, Pointer: "/x/$ref"}},
		{"too many references", entry("a: 1\nx:\n" + strings.Repeat("- {$ref: '#/a'}\n", maxReferences+1)),
			domain.SourceFault{Code: domain.FaultTooManyReferences, File: at, Line: 5 + maxReferences, Pointer: fmt.Sprintf("/x/%d/$ref", maxReferences)}},
		{"remote", entry("x: {$ref: 'https://169.254.169.254/s.json'}\n"),
			domain.SourceFault{Code: domain.FaultExternalReference, File: at, Line: 3, Pointer: "/x/$ref"}},
		{"out of the bundle", entry("x: {$ref: '../s.json'}\n"),
			domain.SourceFault{Code: domain.FaultExternalReference, File: at, Line: 3, Pointer: "/x/$ref"}},
		{"file not uploaded", entry("x:\n  $ref: ./s.json\n"),
			domain.SourceFault{Code: domain.FaultReferenceFileMissing, File: at, Line: 4, Pointer: "/x/$ref"}},
		{"no pointer", entry("x: {$ref: '#anchor'}\n"),
			domain.SourceFault{Code: domain.FaultInvalidReferencePointer, File: at, Line: 3, Pointer: "/x/$ref"}},
		{"nothing there", with("x: {$ref: 's.yaml#/a'}\n", "s.yaml", "y: {$ref: '#/missing'}\na: {$ref: '#/y'}\n"),
			domain.SourceFault{Code: domain.FaultReferenceUnresolved, File: "s.yaml", Line: 1, Pointer: "/y/$ref"}},
		{"cycle", entry("schema: {allOf: [{$ref: '#/schema'}]}\n"),
			domain.SourceFault{Code: domain.FaultReferenceCycle, File: at, Line: 3, Pointer: "/schema/allOf/0/$ref"}},
		{"chain too long", entry(chain), domain.SourceFault{
			Code: domain.FaultReferenceTooDeep, File: at, Line: 3 + maxReferenceDepth, Pointer: fmt.Sprintf("/c%d/$ref", maxReferenceDepth-1),
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, err := Capture(at, test.files)
			var got *domain.SourceFault
			if !errors.Is(err, domain.ErrInvalidSource) || !errors.As(err, &got) {
				t.Fatalf("got %v, want a fault of the source", err)
			}
			if *got != test.want {
				t.Fatalf("got %+v, want %+v", *got, test.want)
			}
		})
	}
	// An entrypoint that is no path of a bundle is not repeated.
	_, err := Capture("/etc/passwd", entry(""))
	var got *domain.SourceFault
	if !errors.As(err, &got) || *got != (domain.SourceFault{Code: domain.FaultInvalidFilePath}) {
		t.Fatalf("got %+v", got)
	}
}
