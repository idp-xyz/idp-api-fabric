package main

import (
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestPortalHelp(t *testing.T) {
	handler, err := newPortal("http://127.0.0.1:1")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(handler)
	defer server.Close()
	get := func(path string) (int, string) {
		response, err := http.Get(server.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		body, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatal(err)
		}
		return response.StatusCode, string(body)
	}
	status, index := get("/help/index.json")
	if status != http.StatusOK {
		t.Fatalf("index: %d", status)
	}
	files, err := fs.Glob(web, "web/help/*.md")
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range files {
		if status, _ := get("/" + strings.TrimPrefix(file, "web/")); status != http.StatusOK {
			t.Errorf("%s: %d", file, status)
		}
	}
	for _, path := range []string{"/help/help.go", "/help/", "/help/nothing.md"} {
		if status, _ := get(path); status != http.StatusNotFound {
			t.Errorf("%s: %d, want 404", path, status)
		}
	}
	for _, name := range []string{"help-view.js", "help-markdown.js", "help-model.js", "help-start.js", "help.css"} {
		if status, _ := get("/" + name); status != http.StatusOK {
			t.Errorf("%s: %d", name, status)
		}
	}

	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	saved := filepath.Join(t.TempDir(), "index.json")
	if err := os.WriteFile(saved, []byte(index), 0o600); err != nil {
		t.Fatal(err)
	}
	run := exec.CommandContext(t.Context(), node, "--test", "testdata/help_test.mjs")
	run.Env = append(os.Environ(), "HELP_INDEX="+saved)
	if out, err := run.CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
}

func TestParseHelpRefusesABadHead(t *testing.T) {
	head := "---\ntitle: a\nsummary: b\ngroup: c\norder: 1\n---\n"
	if article, err := parseHelp(head + "intro\n## 甲 {#a}\n- [看](help:x) **重** [[代次]]\n## 乙\n"); err != nil ||
		len(article.Sections) != 3 || article.Sections[1].ID != "a" || article.Sections[1].First != "看 重 代次" ||
		article.Sections[2].ID != "乙" {
		t.Fatalf("%+v, %v", article, err)
	}
	for _, source := range []string{"", "no head", "---\ntitle: a\n", "---\ntitle: a\n---\n",
		strings.Replace(head, "order: 1", "order: x", 1), strings.Replace(head, "title", "titel", 1)} {
		if _, err := parseHelp(source); err == nil {
			t.Errorf("%q: accepted", source)
		}
	}
}

// Opening the board fetches nothing of the help: no module of it is imported
// statically, and the page links no style of it.
func TestHelpIsNotPartOfTheFirstScreen(t *testing.T) {
	imports := regexp.MustCompile(`(?m)^(?:import|export)\b[^;]*?from "\./([^"]+)";|^import "\./([^"]+)";`)
	seen := map[string]bool{}
	queue := []string{"app.js"}
	for len(queue) > 0 {
		name := queue[0]
		queue = queue[1:]
		if seen[name] {
			continue
		}
		seen[name] = true
		source, err := fs.ReadFile(web, "web/"+name)
		if err != nil {
			t.Fatal(err)
		}
		for _, match := range imports.FindAllStringSubmatch(string(source), -1) {
			queue = append(queue, match[1]+match[2])
		}
	}
	if len(seen) < 20 {
		t.Fatalf("only %d modules were followed", len(seen))
	}
	for name := range seen {
		if strings.HasPrefix(name, "help") {
			t.Errorf("%s is imported on the first screen", name)
		}
	}
	page, err := fs.ReadFile(web, "web/index.html")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(page), "help.css") {
		t.Error("index.html links help.css")
	}
}
