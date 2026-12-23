// Package largecontract generates a synthetic HTTP contract of the size and
// shape a framework such as FastAPI publishes, for tests of what has to work
// at that size. Nothing in it describes a real application.
package largecontract

import (
	"bytes"
	"encoding/json"
	"fmt"
)

// DecimalPattern is what pydantic writes for every decimal. It has a
// lookahead, which ECMA-262 has and Go's RE2 has not.
const DecimalPattern = `^(?!^[-+.]*$)[+-]?0*\d*\.?\d*$`

// Options says which document to generate. The zero value is 160 operations
// of about 300 KB in OpenAPI 3.1.0.
type Options struct {
	// Operations is rounded down to a multiple of five.
	Operations int
	// Version is the openapi member.
	Version string
	// Changed is how many operations differ from the unchanged document: each
	// of them takes one more required query parameter.
	Changed int
	// Notes repeats the sentences of the descriptions, to make the document
	// larger without adding to it.
	Notes int
}

type object = map[string]any

// JSON is the document, indented by one space.
func JSON(options Options) []byte {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", " ")
	if err := encoder.Encode(Document(options)); err != nil {
		panic(err) // maps, slices and scalars always encode
	}
	return out.Bytes()
}

// Document is the document as a value.
func Document(options Options) object {
	if options.Operations == 0 {
		options.Operations = 160
	}
	if options.Version == "" {
		options.Version = "3.1.0"
	}
	if options.Notes == 0 {
		options.Notes = 1
	}
	paths, schemas := object{}, object{
		"HTTPValidationError": object{"type": "object", "title": "HTTPValidationError", "properties": object{
			"detail": object{"type": "array", "title": "Detail", "items": ref("ValidationError")}}},
		"ValidationError": object{"type": "object", "title": "ValidationError", "required": []any{"loc", "msg", "type"},
			"properties": object{
				"loc":  object{"type": "array", "title": "Location", "items": object{"anyOf": []any{object{"type": "string"}, object{"type": "integer"}}}},
				"msg":  object{"type": "string", "title": "Message"},
				"type": object{"type": "string", "title": "Error Type"},
			}},
	}
	describe := func(english, chinese string) string {
		text := ""
		for range options.Notes {
			text += english + " " + chinese
		}
		return text
	}
	changed := 0
	for r := range options.Operations / 5 {
		name, kind := fmt.Sprintf("resource-%02d", r), fmt.Sprintf("Resource%02d", r)
		tag := fmt.Sprintf("group-%d", r%8)
		operation := func(id, summary string, body, answer string, parameters ...any) object {
			if changed < options.Changed {
				changed++
				parameters = append(parameters, object{"name": "revision_note", "in": "query", "required": true,
					"description": "Added in the second version. 第二版新增。", "schema": object{"type": "string", "title": "Revision Note"}})
			}
			made := object{
				"tags": []any{tag}, "summary": summary, "operationId": fmt.Sprintf("%s_%02d", id, r),
				"description": describe(summary+" of the synthetic "+kind+". Amounts are decimals written as text.",
					"示例资源的接口，金额一律按十进制文本传递，时间使用 UTC。"),
				"responses": object{
					"200": object{"description": "Successful Response", "content": object{"application/json": object{"schema": ref(answer)}}},
					"422": object{"description": "Validation Error", "content": object{"application/json": object{"schema": ref("HTTPValidationError")}}},
				},
			}
			if len(parameters) > 0 {
				made["parameters"] = parameters
			}
			if body != "" {
				made["requestBody"] = object{"required": true, "content": object{"application/json": object{"schema": ref(body)}}}
			}
			return made
		}
		id := object{"name": "item_id", "in": "path", "required": true, "schema": object{"type": "string", "format": "uuid", "title": "Item Id"}}
		query := func(name, kind string) object {
			return object{"name": name, "in": "query", "required": false,
				"description": "Filters the list. 按此条件筛选列表。", "schema": object{"type": kind, "title": name}}
		}
		paths["/api/v1/"+name] = object{
			"get": operation("list", "List "+name, "", kind+"Page", query("page", "integer"), query("size", "integer"),
				query("keyword", "string"), query("status", "string")),
			"post": operation("create", "Create "+name, kind+"Create", kind+"Read"),
		}
		paths["/api/v1/"+name+"/{item_id}"] = object{
			"get":    operation("read", "Read "+name, "", kind+"Read", id),
			"put":    operation("update", "Update "+name, kind+"Update", kind+"Read", id),
			"delete": operation("delete", "Delete "+name, "", kind+"Read", id),
		}
		fields := func() (object, []any) {
			properties := object{
				"name": object{"type": "string", "title": "Name", "maxLength": 120, "description": "Display name. 显示名称。"},
				"status": object{"type": "string", "title": "Status", "enum": []any{"DRAFT", "ACTIVE", "CLOSED"},
					"description": "Where it is in its life. 当前状态。"},
				"remark": object{"anyOf": []any{object{"type": "string", "maxLength": 500}, object{"type": "null"}}, "title": "Remark",
					"description": "Free text of the operator. 操作员备注。"},
				"created_at": object{"type": "string", "format": "date-time", "title": "Created At"},
			}
			for _, amount := range []string{"amount", "tax", "weight"} {
				properties[amount] = object{"anyOf": []any{object{"type": "number"}, object{"type": "string", "pattern": DecimalPattern}},
					"title": amount, "description": "A decimal value. 十进制数值。"}
			}
			return properties, []any{"name", "amount"}
		}
		for _, suffix := range []string{"Create", "Update", "Read"} {
			properties, required := fields()
			if suffix == "Read" {
				properties["id"] = object{"type": "string", "format": "uuid", "title": "Id"}
				required = append(required, "id")
			}
			schemas[kind+suffix] = object{"type": "object", "title": kind + suffix, "properties": properties, "required": required}
		}
		schemas[kind+"Page"] = object{"type": "object", "title": kind + "Page", "required": []any{"items", "total"}, "properties": object{
			"items": object{"type": "array", "title": "Items", "items": ref(kind + "Read")},
			"total": object{"type": "integer", "title": "Total"},
		}}
	}
	return object{
		"openapi": options.Version,
		"info":    object{"title": "Synthetic Operations API", "version": fmt.Sprintf("1.%d.0", options.Changed)},
		"paths":   paths,
		"components": object{"schemas": schemas,
			"securitySchemes": object{"ingressToken": object{"type": "http", "scheme": "bearer", "bearerFormat": "JWT"}}},
		"security": []any{object{"ingressToken": []any{}}},
	}
}

func ref(name string) object { return object{"$ref": "#/components/schemas/" + name} }
