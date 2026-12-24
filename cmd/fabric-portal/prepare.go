package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	yaml "github.com/oasdiff/yaml3"

	"go.idp.xyz/idp-api-fabric/internal/policyreview/adapters/openapi/prepare"
	publication "go.idp.xyz/idp-api-fabric/internal/publication/domain"
)

// Preparing a contract computes only: nothing of the document is kept, logged
// or sent anywhere. A generated document is larger than the revision made of
// it, so it may hold more than a revision takes. The call has to pass the site
// in front of the portal, which takes 2 MiB (deployments/compose).
const (
	maxPrepareDocument = 1536 << 10
	maxPrepareCall     = 2 << 20 // the document as a JSON string, and the choices
	maxPrepared        = 1 << 20 // what importing a revision takes
	maxPreparing       = 4
)

type prepareCall struct {
	Path         string              `json:"path"`
	Content      string              `json:"content"`
	PathPrefixes []string            `json:"path_prefixes"`
	Methods      []string            `json:"methods"`
	LeaveOut     []prepare.Operation `json:"leave_out"`
	Keep         []prepare.Operation `json:"keep"`
}

type prepareResult struct {
	Content    string           `json:"content"`
	Title      string           `json:"title"`
	Version    string           `json:"version"`
	Operations []prepare.Listed `json:"operations"`
	Warnings   []string         `json:"warnings"`
}

// prepareProblem is a refusal with what a person can do about the file.
type prepareProblem struct {
	Status int    `json:"status"`
	Code   string `json:"error_code"`
	Detail string `json:"detail,omitempty"`
}

func prepareRefused(w http.ResponseWriter, status int, code, detail string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(prepareProblem{status, code, detail})
}

func newPreparer() http.Handler {
	busy := make(chan struct{}, maxPreparing)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case busy <- struct{}{}:
			defer func() { <-busy }()
		default:
			prepareRefused(w, http.StatusTooManyRequests, "PREPARE_BUSY", "")
			return
		}
		var call prepareCall
		mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if mediaType != "application/json" {
			prepareRefused(w, http.StatusBadRequest, "PREPARE_REQUEST_INVALID", "")
			return
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxPrepareCall))
		decoder.DisallowUnknownFields()
		err := decoder.Decode(&call)
		var tooLarge *http.MaxBytesError
		switch {
		case errors.As(err, &tooLarge) || err == nil && len(call.Content) > maxPrepareDocument:
			prepareRefused(w, http.StatusRequestEntityTooLarge, "PREPARE_TOO_LARGE", "文件超过 1.5 MB。")
			return
		case err != nil || decoder.More():
			prepareRefused(w, http.StatusBadRequest, "PREPARE_REQUEST_INVALID", "")
			return
		}
		read := prepare.ReadJSON
		extension := strings.ToLower(filepath.Ext(call.Path))
		isYAML := extension == ".yaml" || extension == ".yml"
		if isYAML {
			read = prepare.ReadYAML
		}
		content := []byte(strings.TrimPrefix(call.Content, "\ufeff"))
		document, err := read(content)
		if err != nil {
			prepareRefused(w, http.StatusUnprocessableEntity, "PREPARE_CONTENT_INVALID", unreadable(content, isYAML, err))
			return
		}
		done, err := prepare.Publish(document, prepare.Choice{
			Opens:   func(path string) bool { return publication.Covers(call.PathPrefixes, path) },
			Methods: call.Methods, LeaveOut: call.LeaveOut, Keep: call.Keep,
		})
		if err != nil {
			detail := "整理不了这份契约：" + err.Error()
			if document.Get("paths") == nil {
				detail = "文件里没有 paths，不像是 OpenAPI 契约。"
			}
			prepareRefused(w, http.StatusUnprocessableEntity, "PREPARE_CONTENT_INVALID", detail)
			return
		}
		if len(done.Content) > maxPrepared {
			prepareRefused(w, http.StatusUnprocessableEntity, "PREPARE_RESULT_TOO_LARGE",
				"整理后还有 "+strconv.Itoa(len(done.Content)>>10)+" KB，超过一次导入的上限 1024 KB。")
			return
		}
		result := prepareResult{Content: string(done.Content), Title: done.Title, Version: done.Version,
			Operations: done.Operations, Warnings: done.Warnings}
		if result.Operations == nil {
			result.Operations = []prepare.Listed{}
		}
		if result.Warnings == nil {
			result.Warnings = []string{}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(result)
	})
}

var yamlLine = regexp.MustCompile(`line (\d+)`)

// unreadable says why a file could not be read, with the line where one is
// known.
func unreadable(content []byte, isYAML bool, cause error) string {
	at := func(line, kind string) string { return "第 " + line + " 行附近不是合法的 " + kind + "。" }
	if isYAML {
		decoder := yaml.NewDecoder(bytes.NewReader(content))
		var node yaml.Node
		err := decoder.Decode(&node)
		if err == nil {
			err = cause
		}
		if found := yamlLine.FindStringSubmatch(err.Error()); found != nil {
			return at(found[1], "YAML")
		}
		if err == io.EOF {
			return "文件是空的。"
		}
		return "读不出这个 YAML 文件：" + cause.Error()
	}
	var syntax *json.SyntaxError
	var any json.RawMessage
	if errors.As(json.Unmarshal(content, &any), &syntax) {
		if len(bytes.TrimSpace(content)) == 0 {
			return "文件是空的。"
		}
		offset := min(int(syntax.Offset), len(content))
		return at(strconv.Itoa(1+bytes.Count(content[:max(offset-1, 0)], []byte("\n"))), "JSON")
	}
	return "读不出这个 JSON 文件：" + cause.Error()
}
