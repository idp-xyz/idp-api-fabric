package prepare

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"

	yaml "github.com/oasdiff/yaml3"
)

// Value is a JSON value that keeps the order its members were written in, so
// that a prepared contract reads like the one it was made of. Of the fields,
// the one of its kind is set: members for an object, items for an array, and
// scalar, the value as JSON writes it, for anything else.
type Value struct {
	members *members
	items   *[]*Value
	scalar  string
}

type members struct {
	keys  []string
	under map[string]*Value
}

func newObject() *Value { return &Value{members: &members{under: map[string]*Value{}}} }

func (v *Value) Get(key string) *Value {
	if v == nil || v.members == nil {
		return nil
	}
	return v.members.under[key]
}

// Keys is the keys of an object in their order, and none of anything else.
func (v *Value) Keys() []string {
	if v == nil || v.members == nil {
		return nil
	}
	return slices.Clone(v.members.keys)
}

func (v *Value) Elements() []*Value {
	if v == nil || v.items == nil {
		return nil
	}
	return *v.items
}

func (v *Value) set(key string, member *Value) {
	if _, held := v.members.under[key]; !held {
		v.members.keys = append(v.members.keys, key)
	}
	v.members.under[key] = member
}

func (v *Value) remove(key string) {
	if v == nil || v.members == nil || v.members.under[key] == nil {
		return
	}
	delete(v.members.under, key)
	v.members.keys = slices.DeleteFunc(v.members.keys, func(held string) bool { return held == key })
}

// text is the string a value is, or "".
func (v *Value) text() string {
	var text string
	if v == nil || !strings.HasPrefix(v.scalar, `"`) || json.Unmarshal([]byte(v.scalar), &text) != nil {
		return ""
	}
	return text
}

func quoted(text string) string {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(text) // a string always encodes
	return strings.TrimSuffix(out.String(), "\n")
}

func stringValue(text string) *Value { return &Value{scalar: quoted(text)} }

// maxDepth bounds the reading of a document, well above what Fabric takes.
const maxDepth = 200

func ReadJSON(content []byte) (*Value, error) {
	if !json.Valid(content) {
		return nil, errors.New("the file is not one JSON document")
	}
	decoder := json.NewDecoder(bytes.NewReader(content))
	decoder.UseNumber()
	var read func(depth int) (*Value, error)
	read = func(depth int) (*Value, error) {
		if depth > maxDepth {
			return nil, errors.New("the document is nested too deep")
		}
		token, err := decoder.Token()
		if err != nil {
			return nil, err
		}
		switch token := token.(type) {
		case string:
			return stringValue(token), nil
		case json.Number:
			return &Value{scalar: token.String()}, nil
		case bool:
			return &Value{scalar: fmt.Sprint(token)}, nil
		case nil:
			return &Value{scalar: "null"}, nil
		}
		var made *Value
		if token == json.Delim('{') {
			made = newObject()
		} else {
			made = &Value{items: new([]*Value)}
		}
		for decoder.More() {
			var key string
			if made.members != nil {
				name, err := decoder.Token()
				if err != nil {
					return nil, err
				}
				key, _ = name.(string)
				if made.Get(key) != nil {
					return nil, fmt.Errorf("the key %q is written twice", key)
				}
			}
			next, err := read(depth + 1)
			if err != nil {
				return nil, err
			}
			if made.members != nil {
				made.set(key, next)
			} else {
				*made.items = append(*made.items, next)
			}
		}
		_, err = decoder.Token()
		return made, err
	}
	return read(0)
}

func ReadYAML(content []byte) (*Value, error) {
	decoder := yaml.NewDecoder(bytes.NewReader(content))
	var document yaml.Node
	if err := decoder.Decode(&document); err != nil || len(document.Content) != 1 {
		return nil, errors.New("the file is not one YAML document")
	}
	if err := decoder.Decode(&yaml.Node{}); err != io.EOF {
		return nil, errors.New("the file holds more than one document")
	}
	var convert func(*yaml.Node, int) (*Value, error)
	convert = func(node *yaml.Node, depth int) (*Value, error) {
		if depth > maxDepth {
			return nil, errors.New("the document is nested too deep")
		}
		switch node.Kind {
		case yaml.MappingNode:
			made := newObject()
			for i := 0; i+1 < len(node.Content); i += 2 {
				key := node.Content[i]
				if key.Kind != yaml.ScalarNode || made.Get(key.Value) != nil {
					return nil, fmt.Errorf("line %d: a key is not a text or is written twice", key.Line)
				}
				member, err := convert(node.Content[i+1], depth+1)
				if err != nil {
					return nil, err
				}
				made.set(key.Value, member)
			}
			return made, nil
		case yaml.SequenceNode:
			made := &Value{items: new([]*Value)}
			for _, child := range node.Content {
				item, err := convert(child, depth+1)
				if err != nil {
					return nil, err
				}
				*made.items = append(*made.items, item)
			}
			return made, nil
		case yaml.ScalarNode:
			if tag := node.ShortTag(); tag == "!!str" || tag == "!!timestamp" {
				return stringValue(node.Value), nil
			}
			var decoded any
			if err := node.Decode(&decoded); err != nil {
				return nil, fmt.Errorf("line %d: a value JSON cannot hold", node.Line)
			}
			encoded, err := json.Marshal(decoded)
			if err != nil {
				return nil, fmt.Errorf("line %d: a value JSON cannot hold", node.Line)
			}
			return &Value{scalar: string(encoded)}, nil
		}
		return nil, fmt.Errorf("line %d: a YAML alias; write the value out", node.Line)
	}
	return convert(document.Content[0], 0)
}

// Write is the document with one space of indent, so that the line a finding
// names holds one member.
func (v *Value) Write() []byte {
	var out bytes.Buffer
	var write func(*Value, int)
	write = func(v *Value, depth int) {
		open, shut, count := "", "", 0
		switch {
		case v.members != nil:
			open, shut, count = "{", "}", len(v.members.keys)
		case v.items != nil:
			open, shut, count = "[", "]", len(*v.items)
		default:
			out.WriteString(v.scalar)
			return
		}
		out.WriteString(open)
		for i := range count {
			if i > 0 {
				out.WriteByte(',')
			}
			out.WriteByte('\n')
			out.WriteString(strings.Repeat(" ", depth+1))
			if v.members != nil {
				key := v.members.keys[i]
				out.WriteString(quoted(key) + ": ")
				write(v.members.under[key], depth+1)
			} else {
				write((*v.items)[i], depth+1)
			}
		}
		if count > 0 {
			out.WriteByte('\n')
			out.WriteString(strings.Repeat(" ", depth))
		}
		out.WriteString(shut)
	}
	write(v, 0)
	out.WriteByte('\n')
	return out.Bytes()
}
