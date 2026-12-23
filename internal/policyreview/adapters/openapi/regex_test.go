package openapi

import (
	"bytes"
	"regexp"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

func TestAnExpressionIsJudgedAsECMA262(t *testing.T) {
	wellFormed := []string{
		``, `abc`, `^[a-z]+$`,
		// What pydantic writes for a decimal.
		`^(?!^[-+.]*$)[+-]?0*\d*\.?\d*$`,
		`(?=.*\d)(?=.*[A-Z]).{8,}`, `(?<=\$)\d+`, `(?<!a)b`,
		`(a)\1`, `(?<year>\d{4})-\k<year>`, `(?<$x_1>a)`,
		`\u4e00-\u9fa5`, `[\u4e00-\u9fa5]+`, `[\uD800-\uDFFF]`, `\u{1F600}`, `\x41`,
		`^\/api\/v1$`, `\cJ`, `\c1`, `[^]`, `[]`, `[^]*`, `a{1001}`, `a{0,100000}`, `(a{1000}){1000}`, `a{2,}?`,
		`a{`, `a{,3}`, `{`, `}`, `]`, `[[]`, `[[:alpha:]`, `[a-]`, `[-a]`, `[\d-z]`, `[a-\d]`, `[\b]`, `\d\D\w\W\s\S\b\B`,
		`\p{L}+`, `\p{Script=Han}`, `\a\z\A\q\e`, `\0`, `(?:a|b)*?`, `(?i:a)`, `a??`,
	}
	for _, expression := range wellFormed {
		if _, err := ecmaRegexp(expression); err != nil {
			t.Errorf("%s is refused: %v", expression, err)
		}
	}
	broken := []string{
		`(`, `)`, `a)`, `(a`, `[a`, `[`, `[^`, `[\]`, `*a`, `+`, `?`, `a|*`, `(*)`, `a**`, `a+*`, `{2}a`, `a{3,2}`,
		`a{2001,2000}`, `[z-a]`, `[\u005A-\u0041]`, `\`, `(?`, `(?P<name>a)`, `(?i)a`, `(?<name`, `(?<a>x)(?<a>y)`,
		`(?<a>x)\k<b>`, `(?=a`,
	}
	for _, expression := range broken {
		if _, err := ecmaRegexp(expression); err == nil {
			t.Errorf("%s is taken", expression)
		}
	}
}

// The official schemas match instances against patterns of their own, which
// have to be ones RE2 runs.
func TestThePatternsOfTheOfficialSchemasRun(t *testing.T) {
	entries, err := schemaAssets.ReadDir("schemas")
	if err != nil {
		t.Fatal(err)
	}
	checked := 0
	check := func(expression string) {
		checked++
		if _, err := regexp.Compile(expression); err != nil {
			t.Errorf("%s: %v", expression, err)
		}
	}
	var walk func(any)
	walk = func(value any) {
		switch value := value.(type) {
		case map[string]any:
			if pattern, ok := value["pattern"].(string); ok {
				check(pattern)
			}
			if patterns, ok := value["patternProperties"].(map[string]any); ok {
				for pattern := range patterns {
					check(pattern)
				}
			}
			for _, member := range value {
				walk(member)
			}
		case []any:
			for _, item := range value {
				walk(item)
			}
		}
	}
	for _, entry := range entries {
		if name := entry.Name(); len(name) > 5 && name[len(name)-5:] == ".json" {
			content, err := schemaAssets.ReadFile("schemas/" + name)
			if err != nil {
				t.Fatal(err)
			}
			document, err := jsonschema.UnmarshalJSON(bytes.NewReader(content))
			if err != nil {
				t.Fatal(err)
			}
			walk(document)
		}
	}
	if checked == 0 {
		t.Fatal("no pattern was found")
	}
}
