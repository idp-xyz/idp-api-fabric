package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"

	check "go.idp.xyz/idp-api-fabric/internal/policyreview/adapters/openapi"
)

// ingressScheme is the security scheme of the token the gateway asks of every
// request through the ingress.
const ingressScheme = "ingressToken"

var operationMethods = []string{"get", "put", "post", "delete", "options", "head", "patch", "trace"}

// selection says which paths of an application are published, and how.
type selection struct {
	include, exclude, segments []string
	ingressToken               bool
}

// prepared is what was done to a document.
type prepared struct {
	kept, dropped      int
	components         map[string]int
	anonymous, ownAuth int
	// warnings are places of the prepared document.
	warnings []string
}

type list []string

func (l *list) String() string     { return strings.Join(*l, ",") }
func (l *list) Set(s string) error { *l = append(*l, s); return nil }

// runPrepare makes the contract of what is published out of the document an
// application generates of itself.
func runPrepare(args []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("fabric-import prepare", flag.ContinueOnError)
	flags.SetOutput(stderr)
	in := flags.String("in", "", "the OpenAPI document of the application, JSON or YAML")
	out := flags.String("out", "", "where the prepared contract is written, as JSON")
	var chosen selection
	flags.Var((*list)(&chosen.include), "include", "publish the paths under this one (repeatable; default all)")
	flags.Var((*list)(&chosen.exclude), "exclude", "leave out the paths under this one (repeatable)")
	flags.Var((*list)(&chosen.segments), "exclude-segment", "leave out every path with this segment (repeatable)")
	flags.BoolVar(&chosen.ingressToken, "ingress-token", false, "state that every operation needs the token of the ingress")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", flags.Arg(0))
	}
	if *in == "" || *out == "" {
		return errors.New("-in and -out are required")
	}
	content, err := os.ReadFile(*in)
	if err != nil {
		return err
	}
	read := readJSON
	if extension := strings.ToLower(filepath.Ext(*in)); extension == ".yaml" || extension == ".yml" {
		read = readYAML
	}
	document, err := read(content)
	if err != nil {
		return fmt.Errorf("%s: %w", *in, err)
	}
	done, err := chosen.apply(document)
	if err != nil {
		return err
	}
	written := document.write()
	if err := os.WriteFile(*out, written, 0o644); err != nil {
		return err
	}

	var summary strings.Builder
	fmt.Fprintf(&summary, "operations: %d kept, %d dropped\n", done.kept, done.dropped)
	total := 0
	var kinds []string
	for kind, count := range done.components {
		total += count
		kinds = append(kinds, fmt.Sprintf("%s %d", kind, count))
	}
	slices.Sort(kinds)
	fmt.Fprintf(&summary, "components dropped: %d", total)
	if total > 0 {
		fmt.Fprintf(&summary, " (%s)", strings.Join(kinds, ", "))
	}
	summary.WriteByte('\n')
	if chosen.ingressToken {
		fmt.Fprintf(&summary, "ingress token: %d operations said they need none and now need it; %d keep schemes of their own\n",
			done.anonymous, done.ownAuth)
	}
	fmt.Fprintf(&summary, "size: %d bytes, was %d\n", len(written), len(content))
	if _, err := io.WriteString(stdout, summary.String()); err != nil {
		return err
	}
	if len(written) > maxBytes {
		fmt.Fprintf(stderr, "warning: a revision takes at most %d bytes\n", maxBytes)
	}
	for _, warning := range done.warnings {
		fmt.Fprintln(stderr, "warning: "+warning)
	}
	return nil
}

// apply changes the document into the contract of what is published.
func (s selection) apply(document *value) (prepared, error) {
	done := prepared{components: map[string]int{}}
	paths := document.get("paths")
	if paths == nil || paths.members == nil {
		return done, errors.New("the document has no paths object")
	}
	for _, path := range paths.keys() {
		if strings.HasPrefix(path, "x-") {
			continue
		}
		count := len(operations(paths.get(path)))
		if s.publishes(path) {
			done.kept += count
		} else {
			done.dropped += count
			paths.remove(path)
		}
	}
	if done.kept == 0 {
		return done, errors.New("no operation is left; see -include and -exclude")
	}
	if s.ingressToken {
		if err := requireIngressToken(document, &done); err != nil {
			return done, err
		}
	}
	pruneComponents(document, done.components)
	pruneTags(document)
	warn(document, "", &done)
	return done, nil
}

// publishes compares paths by their segments: /api/v1 holds /api/v1/items
// and not /api/v10.
func (s selection) publishes(path string) bool {
	segments := segmentsOf(path)
	under := func(prefix string) bool {
		wanted := segmentsOf(prefix)
		return len(wanted) <= len(segments) && slices.Equal(wanted, segments[:len(wanted)])
	}
	if len(s.include) > 0 && !slices.ContainsFunc(s.include, under) {
		return false
	}
	return !slices.ContainsFunc(s.exclude, under) &&
		!slices.ContainsFunc(s.segments, func(segment string) bool { return slices.Contains(segments, strings.Trim(segment, "/")) })
}

func segmentsOf(path string) []string {
	if trimmed := strings.Trim(path, "/"); trimmed != "" {
		return strings.Split(trimmed, "/")
	}
	return []string{}
}

func operations(item *value) []*value {
	var found []*value
	for _, key := range item.keys() {
		if slices.Contains(operationMethods, key) {
			found = append(found, item.get(key))
		}
	}
	return found
}

// requireIngressToken declares the scheme of the ingress and asks for it: of
// the whole document, and so of every operation that states nothing of its
// own.
func requireIngressToken(document *value, done *prepared) error {
	components := document.get("components")
	if components == nil {
		components = newObject()
		document.set("components", components)
	}
	schemes := components.get("securitySchemes")
	if schemes == nil {
		schemes = newObject()
		components.set("securitySchemes", schemes)
	}
	if components.members == nil || schemes.members == nil {
		return errors.New("components.securitySchemes is not an object")
	}
	if held := schemes.get(ingressScheme); held != nil &&
		(held.get("type").text() != "http" || !strings.EqualFold(held.get("scheme").text(), "bearer")) {
		return fmt.Errorf("the document has a security scheme %s of its own, which is not a bearer token", ingressScheme)
	}
	scheme := newObject()
	scheme.set("type", stringValue("http"))
	scheme.set("scheme", stringValue("bearer"))
	scheme.set("bearerFormat", stringValue("JWT"))
	schemes.set(ingressScheme, scheme)

	// A requirement of the document keeps its schemes and takes the token
	// beside them.
	var global []*value
	for _, requirement := range document.get("security").elements() {
		if len(requirement.keys()) > 0 {
			requirement.set(ingressScheme, &value{items: new([]*value)})
			global = append(global, requirement)
		}
	}
	if len(global) == 0 {
		requirement := newObject()
		requirement.set(ingressScheme, &value{items: new([]*value)})
		global = []*value{requirement}
	}
	document.set("security", &value{items: &global})

	paths := document.get("paths")
	for _, path := range paths.keys() {
		for _, operation := range operations(paths.get(path)) {
			security := operation.get("security")
			if security == nil {
				continue
			}
			var own []*value
			other := false
			for _, requirement := range security.elements() {
				if names := requirement.keys(); len(names) > 0 {
					own = append(own, requirement)
					other = other || !slices.Equal(names, []string{ingressScheme})
				}
			}
			switch {
			case len(own) == 0:
				operation.remove("security")
				done.anonymous++
			default:
				// An empty requirement beside others would make them
				// optional.
				operation.set("security", &value{items: &own})
				if other {
					done.ownAuth++
				}
			}
		}
	}
	return nil
}

type component struct{ kind, name string }

// pointed is the component a reference leads into.
func pointed(reference string) (component, bool) {
	rest, local := strings.CutPrefix(reference, "#/components/")
	if !local {
		return component{}, false
	}
	if decoded, err := url.PathUnescape(rest); err == nil {
		rest = decoded
	}
	segments := strings.SplitN(rest, "/", 3)
	if len(segments) < 2 {
		return component{}, false
	}
	unescape := strings.NewReplacer("~1", "/", "~0", "~")
	return component{segments[0], unescape.Replace(segments[1])}, true
}

// referred calls use for every component that v names: by a $ref, by the
// mapping of a discriminator, or by a security requirement.
func referred(v *value, use func(component)) {
	if reference, ok := pointed(v.get("$ref").text()); ok {
		use(reference)
	}
	mapping := v.get("discriminator").get("mapping")
	for _, key := range mapping.keys() {
		target := mapping.get(key).text()
		if reference, ok := pointed(target); ok {
			use(reference)
		} else if target != "" {
			use(component{"schemas", target})
		}
	}
	for _, requirement := range v.get("security").elements() {
		for _, name := range requirement.keys() {
			use(component{"securitySchemes", name})
		}
	}
	for _, key := range v.keys() {
		referred(v.get(key), use)
	}
	for _, item := range v.elements() {
		referred(item, use)
	}
}

// pruneComponents drops what nothing outside components refers to, itself or
// through other components.
func pruneComponents(document *value, dropped map[string]int) {
	components := document.get("components")
	if components == nil {
		return
	}
	used := map[component]bool{}
	var queue []component
	use := func(named component) {
		if !used[named] {
			used[named] = true
			queue = append(queue, named)
		}
	}
	for _, key := range document.keys() {
		if key != "components" {
			referred(document.get(key), use)
		}
	}
	for _, requirement := range document.get("security").elements() {
		for _, name := range requirement.keys() {
			use(component{"securitySchemes", name})
		}
	}
	// A schema that extends one with a discriminator is one of its forms,
	// though nothing names it.
	schemas := components.get("schemas")
	extending := map[string][]string{}
	for _, name := range schemas.keys() {
		for _, part := range schemas.get(name).get("allOf").elements() {
			if base, ok := pointed(part.get("$ref").text()); ok && schemas.get(base.name).get("discriminator") != nil {
				extending[base.name] = append(extending[base.name], name)
			}
		}
	}
	for len(queue) > 0 {
		next := queue[0]
		queue = queue[1:]
		if held := components.get(next.kind).get(next.name); held != nil {
			referred(held, use)
		}
		if next.kind == "schemas" {
			for _, name := range extending[next.name] {
				use(component{"schemas", name})
			}
		}
	}
	for _, kind := range components.keys() {
		held := components.get(kind)
		if strings.HasPrefix(kind, "x-") || held.members == nil {
			continue
		}
		for _, name := range held.keys() {
			if !used[component{kind, name}] {
				held.remove(name)
				dropped[kind]++
			}
		}
		if len(held.keys()) == 0 {
			components.remove(kind)
		}
	}
	if len(components.keys()) == 0 {
		document.remove("components")
	}
}

// pruneTags drops the tags of the document that no operation carries.
func pruneTags(document *value) {
	tags := document.get("tags")
	if tags == nil || tags.items == nil {
		return
	}
	used := map[string]bool{}
	for _, section := range []string{"paths", "webhooks"} {
		items := document.get(section)
		for _, key := range items.keys() {
			for _, operation := range operations(items.get(key)) {
				for _, tag := range operation.get("tags").elements() {
					used[tag.text()] = true
				}
			}
		}
	}
	kept := slices.DeleteFunc(slices.Clone(*tags.items), func(tag *value) bool { return !used[tag.get("name").text()] })
	if len(kept) == 0 {
		document.remove("tags")
		return
	}
	*tags.items = kept
}

// warn notes what the check of the contract would refuse and only the author
// of the application can mend: an address of a private network. A reference to
// a path that was left out is noted as well.
func warn(document *value, pointer string, done *prepared) {
	escape := strings.NewReplacer("~", "~0", "/", "~1")
	var walk func(*value, string)
	walk = func(v *value, pointer string) {
		if v.members == nil && v.items == nil {
			if check.NamesInternalAddress(v.scalar) {
				done.warnings = append(done.warnings, pointer+": a loopback or private address, which the check refuses")
			}
			return
		}
		for _, key := range v.keys() {
			at := pointer + "/" + escape.Replace(key)
			if check.NamesInternalAddress(quoted(key)) {
				done.warnings = append(done.warnings, at+": a loopback or private address in a key, which the check refuses")
			}
			walk(v.get(key), at)
		}
		for i, item := range v.elements() {
			walk(item, fmt.Sprintf("%s/%d", pointer, i))
		}
		if target, ok := strings.CutPrefix(v.get("$ref").text(), "#/paths/"); ok {
			name, _, _ := strings.Cut(target, "/")
			if document.get("paths").get(strings.NewReplacer("~1", "/", "~0", "~").Replace(name)) == nil {
				done.warnings = append(done.warnings, pointer+"/$ref: it leads to a path that was left out")
			}
		}
	}
	walk(document, pointer)
}
