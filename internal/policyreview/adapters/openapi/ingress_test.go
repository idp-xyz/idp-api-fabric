package openapi_test

import (
	"fmt"
	"reflect"
	"strings"
	"testing"

	"go.idp.xyz/idp-api-fabric/internal/policyreview/adapters/openapi"
	"go.idp.xyz/idp-api-fabric/internal/policyreview/domain"
)

func ingressOf(paths string) openapi.IngressContract {
	content := "openapi: 3.1.2\ninfo: {title: t, version: v1}\npaths:" + paths
	return openapi.Ingress(domain.Source{Entrypoint: "openapi.yaml", Files: []domain.SourceFile{{Path: "openapi.yaml", Content: content}}})
}

func TestAPathHasAShapeWhereTheGatewayCanNameIt(t *testing.T) {
	for path, want := range map[string]string{
		"/a": "/a", "/a/{id}": "/a/{}", "/a/{Other}/": "/a/{}/", "/a.b/~c": "/a.b/~c",
		"/": "", "a": "", "/a//b": "", "/a/{id}.pdf": "", "/a/x{id}": "", "/.well-known": "", "/a b": "", "/a:run": "",
	} {
		shape, expressible := openapi.PathShape(path)
		if shape != want || expressible != (want != "") {
			t.Errorf("%s: %q %v", path, shape, expressible)
		}
	}
}

func TestWhatTheIngressTakesOfAContract(t *testing.T) {
	many := strings.Builder{}
	for i := range 1001 {
		fmt.Fprintf(&many, "\n  /r%d: {get: {}}", i)
	}
	for name, c := range map[string]struct {
		paths   string
		routes  int
		reasons []string
	}{
		"routes":                       {"\n  /a: {get: {}, post: {}}\n  /a/{id}: {get: {}}\n  x-note: {}", 3, nil},
		"trace is no route":            {"\n  /a: {get: {}, trace: {}}", 1, nil},
		"trace alone":                  {"\n  /a: {trace: {}}", 0, []string{"path_not_expressible"}},
		"no path":                      {" {}", 0, []string{"no_routes"}},
		"too many":                     {many.String(), 1001, []string{"too_many_routes"}},
		"one shape, one method twice":  {"\n  /a/{x}: {get: {}}\n  /a/{y}: {get: {}}", 2, []string{"duplicate_route"}},
		"one shape, other methods":     {"\n  /a/{x}: {get: {}}\n  /a/{y}: {post: {}}", 2, nil},
		"a header of the gateway":      {"\n  /a: {get: {parameters: [{name: x-idp-user, in: header}]}}", 1, []string{"reserved_header"}},
		"of the path, for each method": {"\n  /a: {parameters: [{name: X-Idp-User, in: header}], get: {}, put: {}}", 2, []string{"reserved_header", "reserved_header"}},
		"the same name in the query":   {"\n  /a: {get: {parameters: [{name: x-idp-user, in: query}]}}", 1, nil},
		"a path item by reference":     {"\n  /a: {$ref: '#/components/pathItems/a'}\ncomponents: {pathItems: {a: {get: {}}}}", 1, nil},
		"a reference that leads nowhere": {"\n  /a: {$ref: '#/components/pathItems/none'}", 0,
			[]string{"path_not_expressible"}},
	} {
		got := ingressOf(c.paths)
		var reasons []string
		for _, problem := range got.Problems {
			if len(reasons) == 0 || reasons[len(reasons)-1] != problem.Reason || problem.Reason == "reserved_header" {
				reasons = append(reasons, problem.Reason)
			}
		}
		if len(got.Operations) != c.routes || !reflect.DeepEqual(reasons, c.reasons) {
			t.Errorf("%s: %d operations, %v", name, len(got.Operations), got.Problems)
		}
	}
}
