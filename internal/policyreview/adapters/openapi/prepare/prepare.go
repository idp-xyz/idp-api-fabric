// Package prepare makes the contract of what an ingress publishes out of the
// document an application generates of itself. fabric-import and the portal
// share it, so that both make the same bytes.
package prepare

import (
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"

	check "go.idp.xyz/idp-api-fabric/internal/policyreview/adapters/openapi"
)

// ingressScheme is the security scheme of the token the gateway asks of every
// request through the ingress.
const ingressScheme = "ingressToken"

var operationMethods = []string{"get", "put", "post", "delete", "options", "head", "patch", "trace"}

// Selection says which paths of an application are published, and how.
type Selection struct {
	Include, Exclude, Segments []string
	IngressToken               bool
}

// Done is what was done to a document.
type Done struct {
	Kept, Dropped      int
	Components         map[string]int
	Anonymous, OwnAuth int
	// Warnings are places of the prepared document.
	Warnings []string
}

// Apply changes the document into the contract of what is published.
func (s Selection) Apply(document *Value) (Done, error) {
	done := Done{Components: map[string]int{}}
	paths := document.Get("paths")
	if paths == nil || paths.members == nil {
		return done, errors.New("the document has no paths object")
	}
	for _, path := range paths.Keys() {
		if strings.HasPrefix(path, "x-") {
			continue
		}
		count := len(operations(paths.Get(path)))
		if s.publishes(path) {
			done.Kept += count
		} else {
			done.Dropped += count
			paths.remove(path)
		}
	}
	if done.Kept == 0 {
		return done, errors.New("no operation is left; see -include and -exclude")
	}
	return done, finish(document, s.IngressToken, &done)
}

// finish does to a document whose paths were chosen the rest of the
// preparation.
func finish(document *Value, ingressToken bool, done *Done) error {
	if ingressToken {
		if err := requireIngressToken(document, done); err != nil {
			return err
		}
	}
	pruneComponents(document, done.Components)
	pruneTags(document)
	warn(document, "", done)
	return nil
}

// publishes compares paths by their segments: /api/v1 holds /api/v1/items
// and not /api/v10.
func (s Selection) publishes(path string) bool {
	segments := segmentsOf(path)
	under := func(prefix string) bool {
		wanted := segmentsOf(prefix)
		return len(wanted) <= len(segments) && slices.Equal(wanted, segments[:len(wanted)])
	}
	if len(s.Include) > 0 && !slices.ContainsFunc(s.Include, under) {
		return false
	}
	return !slices.ContainsFunc(s.Exclude, under) &&
		!slices.ContainsFunc(s.Segments, func(segment string) bool { return slices.Contains(segments, strings.Trim(segment, "/")) })
}

func segmentsOf(path string) []string {
	if trimmed := strings.Trim(path, "/"); trimmed != "" {
		return strings.Split(trimmed, "/")
	}
	return []string{}
}

func operations(item *Value) []*Value {
	var found []*Value
	for _, key := range item.Keys() {
		if slices.Contains(operationMethods, key) {
			found = append(found, item.Get(key))
		}
	}
	return found
}

// requireIngressToken declares the scheme of the ingress and asks for it: of
// the whole document, and so of every operation that states nothing of its
// own.
func requireIngressToken(document *Value, done *Done) error {
	components := document.Get("components")
	if components == nil {
		components = newObject()
		document.set("components", components)
	}
	schemes := components.Get("securitySchemes")
	if schemes == nil {
		schemes = newObject()
		components.set("securitySchemes", schemes)
	}
	if components.members == nil || schemes.members == nil {
		return errors.New("components.securitySchemes is not an object")
	}
	if held := schemes.Get(ingressScheme); held != nil &&
		(held.Get("type").text() != "http" || !strings.EqualFold(held.Get("scheme").text(), "bearer")) {
		return fmt.Errorf("the document has a security scheme %s of its own, which is not a bearer token", ingressScheme)
	}
	scheme := newObject()
	scheme.set("type", stringValue("http"))
	scheme.set("scheme", stringValue("bearer"))
	scheme.set("bearerFormat", stringValue("JWT"))
	schemes.set(ingressScheme, scheme)

	// A requirement of the document keeps its schemes and takes the token
	// beside them.
	var global []*Value
	for _, requirement := range document.Get("security").Elements() {
		if len(requirement.Keys()) > 0 {
			requirement.set(ingressScheme, &Value{items: new([]*Value)})
			global = append(global, requirement)
		}
	}
	if len(global) == 0 {
		requirement := newObject()
		requirement.set(ingressScheme, &Value{items: new([]*Value)})
		global = []*Value{requirement}
	}
	document.set("security", &Value{items: &global})

	paths := document.Get("paths")
	for _, path := range paths.Keys() {
		for _, operation := range operations(paths.Get(path)) {
			security := operation.Get("security")
			if security == nil {
				continue
			}
			var own []*Value
			other := false
			for _, requirement := range security.Elements() {
				if names := requirement.Keys(); len(names) > 0 {
					own = append(own, requirement)
					other = other || !slices.Equal(names, []string{ingressScheme})
				}
			}
			switch {
			case len(own) == 0:
				operation.remove("security")
				done.Anonymous++
			default:
				// An empty requirement beside others would make them
				// optional.
				operation.set("security", &Value{items: &own})
				if other {
					done.OwnAuth++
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
func referred(v *Value, use func(component)) {
	if reference, ok := pointed(v.Get("$ref").text()); ok {
		use(reference)
	}
	mapping := v.Get("discriminator").Get("mapping")
	for _, key := range mapping.Keys() {
		target := mapping.Get(key).text()
		if reference, ok := pointed(target); ok {
			use(reference)
		} else if target != "" {
			use(component{"schemas", target})
		}
	}
	for _, requirement := range v.Get("security").Elements() {
		for _, name := range requirement.Keys() {
			use(component{"securitySchemes", name})
		}
	}
	for _, key := range v.Keys() {
		referred(v.Get(key), use)
	}
	for _, item := range v.Elements() {
		referred(item, use)
	}
}

// pruneComponents drops what nothing outside components refers to, itself or
// through other components.
func pruneComponents(document *Value, dropped map[string]int) {
	components := document.Get("components")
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
	for _, key := range document.Keys() {
		if key != "components" {
			referred(document.Get(key), use)
		}
	}
	for _, requirement := range document.Get("security").Elements() {
		for _, name := range requirement.Keys() {
			use(component{"securitySchemes", name})
		}
	}
	// A schema that extends one with a discriminator is one of its forms,
	// though nothing names it.
	schemas := components.Get("schemas")
	extending := map[string][]string{}
	for _, name := range schemas.Keys() {
		for _, part := range schemas.Get(name).Get("allOf").Elements() {
			if base, ok := pointed(part.Get("$ref").text()); ok && schemas.Get(base.name).Get("discriminator") != nil {
				extending[base.name] = append(extending[base.name], name)
			}
		}
	}
	for len(queue) > 0 {
		next := queue[0]
		queue = queue[1:]
		if held := components.Get(next.kind).Get(next.name); held != nil {
			referred(held, use)
		}
		if next.kind == "schemas" {
			for _, name := range extending[next.name] {
				use(component{"schemas", name})
			}
		}
	}
	for _, kind := range components.Keys() {
		held := components.Get(kind)
		if strings.HasPrefix(kind, "x-") || held.members == nil {
			continue
		}
		for _, name := range held.Keys() {
			if !used[component{kind, name}] {
				held.remove(name)
				dropped[kind]++
			}
		}
		if len(held.Keys()) == 0 {
			components.remove(kind)
		}
	}
	if len(components.Keys()) == 0 {
		document.remove("components")
	}
}

// pruneTags drops the tags of the document that no operation carries.
func pruneTags(document *Value) {
	tags := document.Get("tags")
	if tags == nil || tags.items == nil {
		return
	}
	used := map[string]bool{}
	for _, section := range []string{"paths", "webhooks"} {
		items := document.Get(section)
		for _, key := range items.Keys() {
			for _, operation := range operations(items.Get(key)) {
				for _, tag := range operation.Get("tags").Elements() {
					used[tag.text()] = true
				}
			}
		}
	}
	kept := slices.DeleteFunc(slices.Clone(*tags.items), func(tag *Value) bool { return !used[tag.Get("name").text()] })
	if len(kept) == 0 {
		document.remove("tags")
		return
	}
	*tags.items = kept
}

// warn notes what the check of the contract would refuse and only the author
// of the application can mend: an address of a private network. A reference to
// a path that was left out is noted as well.
func warn(document *Value, pointer string, done *Done) {
	escape := strings.NewReplacer("~", "~0", "/", "~1")
	var walk func(*Value, string)
	walk = func(v *Value, pointer string) {
		if v.members == nil && v.items == nil {
			if check.NamesInternalAddress(v.scalar) {
				done.Warnings = append(done.Warnings, pointer+": a loopback or private address, which the check refuses")
			}
			return
		}
		for _, key := range v.Keys() {
			at := pointer + "/" + escape.Replace(key)
			if check.NamesInternalAddress(quoted(key)) {
				done.Warnings = append(done.Warnings, at+": a loopback or private address in a key, which the check refuses")
			}
			walk(v.Get(key), at)
		}
		for i, item := range v.Elements() {
			walk(item, fmt.Sprintf("%s/%d", pointer, i))
		}
		if target, ok := strings.CutPrefix(v.Get("$ref").text(), "#/paths/"); ok {
			name, _, _ := strings.Cut(target, "/")
			if document.Get("paths").Get(strings.NewReplacer("~1", "/", "~0", "~").Replace(name)) == nil {
				done.Warnings = append(done.Warnings, pointer+"/$ref: it leads to a path that was left out")
			}
		}
	}
	walk(document, pointer)
}
