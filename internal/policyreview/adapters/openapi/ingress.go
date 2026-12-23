package openapi

import (
	"regexp"
	"slices"
	"strconv"
	"strings"

	"go.idp.xyz/idp-api-fabric/internal/policyreview/domain"
)

// What a contract of an API of IDP has to be for the ingress of the gateway
// to publish its routes (ADR-0010 §6). One function judges it: the rules of a
// check, the preview of a publication and its admission all ask it. The forms
// are those the gateway names a route by (deploy/install/install/mkroutes.py
// and internal/fabricpub/domain/routename.go of the gateway repository).

// The reasons of the problems, which the gateway uses too where it has one.
const (
	ReasonPathNotExpressible = "path_not_expressible"
	ReasonDuplicateRoute     = "duplicate_route"
	ReasonReservedHeader     = "reserved_header"
	ReasonNoRoutes           = "no_routes"
	ReasonTooManyRoutes      = "too_many_routes"
)

const maxIngressPaths = 1000

var (
	literalSegment  = regexp.MustCompile(`^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$`)
	templateSegment = regexp.MustCompile(`^\{[^{}/]+\}$`)
	// ingressMethods are the methods the gateway opens. TRACE is none of
	// them and no route is made of it.
	ingressMethods = map[string]bool{"GET": true, "HEAD": true, "OPTIONS": true, "POST": true, "PUT": true, "PATCH": true, "DELETE": true}
)

// PathShape is a path with the names of its templates taken out: two paths of
// one shape match the same requests. It is not expressible where the gateway
// cannot make a logical path of it.
func PathShape(path string) (shape string, expressible bool) {
	if !strings.HasPrefix(path, "/") || path == "/" {
		return "", false
	}
	body, trailing := strings.CutSuffix(path[1:], "/")
	parts := strings.Split(body, "/")
	for i, part := range parts {
		switch {
		case templateSegment.MatchString(part):
			parts[i] = "{}"
		case !literalSegment.MatchString(part):
			return "", false
		}
	}
	shape = "/" + strings.Join(parts, "/")
	if trailing {
		shape += "/"
	}
	return shape, true
}

// IngressOperation is a method of a path that becomes part of a route.
type IngressOperation struct {
	Method      string
	Path        string
	OperationID string
	Summary     string
}

// IngressProblem is what stands against publishing a contract. Path and
// Method are empty for a problem of the whole contract.
type IngressProblem struct {
	Reason string
	Path   string
	Method string
	place  place
}

// IngressContract is what the ingress takes of a contract. Operations are in
// the order of the paths of the contract, those of a path by method.
type IngressContract struct {
	Operations []IngressOperation
	Problems   []IngressProblem
	// unclear says that the contract could not be read in full.
	unclear bool
}

// Ingress reads what the ingress would take of an OpenAPI source.
func Ingress(source domain.Source) IngressContract {
	b := read(source)
	if !b.readable() {
		return IngressContract{unclear: true, Problems: []IngressProblem{{Reason: ReasonPathNotExpressible}}}
	}
	return b.ingress()
}

func (b *bundle) ingress() IngressContract {
	var out IngressContract
	problem := func(reason, path, method string, where *node) {
		out.Problems = append(out.Problems, IngressProblem{Reason: reason, Path: path, Method: method, place: at(where)})
	}
	entry := b.entrypoint()
	paths := entry.member("paths")
	if paths != nil && paths.kind != mapping {
		out.unclear = true
		problem(ReasonPathNotExpressible, "", "", paths)
		return out
	}
	var keys []string
	if paths != nil {
		keys = paths.keys
	}
	served := map[string]bool{}
	routes := 0
	for _, path := range keys {
		if strings.HasPrefix(path, "x-") {
			continue
		}
		item := paths.members[path]
		var listed surface
		b.pathItem(item, false, 0, &listed)
		if listed.unclear {
			out.unclear = true
			problem(ReasonPathNotExpressible, path, "", item)
		}
		if len(listed.operations) == 0 {
			continue
		}
		slices.SortFunc(listed.operations, func(a, c operation) int { return strings.Compare(a.node.token, c.node.token) })
		shape, expressible := PathShape(path)
		shared := b.reservedHeaders(item)
		taken := 0
		for _, operation := range listed.operations {
			method := strings.ToUpper(operation.node.token)
			if !ingressMethods[method] {
				continue
			}
			taken++
			if shared || b.reservedHeaders(operation.node) {
				problem(ReasonReservedHeader, path, method, operation.node)
			}
			if expressible {
				if served[method+" "+shape] {
					problem(ReasonDuplicateRoute, path, method, operation.node)
				}
				served[method+" "+shape] = true
			}
			id, _ := operation.node.member("operationId").text()
			summary, _ := operation.node.member("summary").text()
			out.Operations = append(out.Operations, IngressOperation{Method: method, Path: path, OperationID: id, Summary: summary})
		}
		switch {
		case !expressible || taken == 0:
			problem(ReasonPathNotExpressible, path, "", item)
		default:
			routes++
		}
	}
	if len(out.Operations) == 0 && len(out.Problems) == 0 {
		problem(ReasonNoRoutes, "", "", entry)
	}
	if routes > maxIngressPaths {
		problem(ReasonTooManyRoutes, "", "", paths)
	}
	return out
}

// reservedHeaders says that the parameters of a path item or an operation
// declare a request header of the gateway's own names. The gateway writes
// those from the token of the caller, and what a caller sends under them is
// replaced. The parameters of a path item that is a reference are those of
// what it leads to.
func (b *bundle) reservedHeaders(of *node) bool {
	for hops := 0; of != nil && of.kind == mapping && hops <= maxReferenceDepth; hops++ {
		if parameters := of.member("parameters"); parameters != nil {
			for _, declared := range parameters.items {
				parameter := b.follow(declared)
				in, _ := parameter.member("in").text()
				name, _ := parameter.member("name").text()
				if in == "header" && strings.HasPrefix(strings.ToLower(name), "x-idp-") {
					return true
				}
			}
		}
		reference, isText := of.member("$ref").text()
		if !isText {
			break
		}
		next, reached := b.target(of.file, reference)
		if reached != resolved {
			break
		}
		of = next
	}
	return false
}

// ingressRule judges the problems of the reasons given as findings of a rule.
func (b *bundle) ingressRule(message func(IngressProblem) string, reasons ...string) judgment {
	contract := b.ingress()
	judged := judgment{undecided: contract.unclear}
	for _, problem := range contract.Problems {
		if slices.Contains(reasons, problem.Reason) {
			judged.findings = append(judged.findings, found{problem.place, message(problem)})
		}
	}
	return judged
}

// F04-GOV-033: there is a path, and the gateway can publish every path.
func (b *bundle) ingressPaths() judgment {
	return b.ingressRule(func(p IngressProblem) string {
		switch p.Reason {
		case ReasonNoRoutes:
			return "the contract has no operation under paths, so there is nothing for the ingress to publish"
		case ReasonTooManyRoutes:
			return "the contract has more than " + strconv.Itoa(maxIngressPaths) + " paths, more than the ingress takes of one application"
		}
		return "the ingress cannot publish the path " + strconv.Quote(p.Path) +
			"; write whole segments of letters, digits, '.', '_', '~' and '-' that do not begin with a dot, or one {parameter} per segment, with an operation of GET, HEAD, OPTIONS, POST, PUT, PATCH or DELETE"
	}, ReasonPathNotExpressible, ReasonNoRoutes, ReasonTooManyRoutes)
}

// F04-GOV-034: no two paths of one shape share a method.
func (b *bundle) ingressShapes() judgment {
	return b.ingressRule(func(p IngressProblem) string {
		return p.Method + " " + strconv.Quote(p.Path) + " matches the same requests as an earlier path with that method; keep one of the two"
	}, ReasonDuplicateRoute)
}

// F04-GOV-035: no operation asks its caller for a header of the gateway's.
func (b *bundle) ingressHeaders() judgment {
	return b.ingressRule(func(p IngressProblem) string {
		return p.Method + " " + strconv.Quote(p.Path) +
			" declares a request header whose name begins with x-idp-; the gateway writes those itself and replaces what a caller sends"
	}, ReasonReservedHeader)
}
