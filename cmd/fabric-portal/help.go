package main

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// The help articles are web/help/*.md. The index of them, with the words a
// search looks through, is made from the embedded files at start, so that the
// list of articles is nowhere written by hand.

type helpArticle struct {
	ID       string        `json:"id"`
	Title    string        `json:"title"`
	Summary  string        `json:"summary"`
	Keywords string        `json:"keywords"`
	Group    string        `json:"group"`
	Pages    []string      `json:"pages,omitempty"`
	Order    int           `json:"order"`
	Sections []helpSection `json:"sections"`
}

// helpSection is what stands under one "##" heading; the first has no heading.
type helpSection struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	First string `json:"first"`
	Text  string `json:"text"`
}

var (
	helpHeading = regexp.MustCompile(`^##\s+(.*?)(?:\s+\{#([a-z0-9-]+)\})?$`)
	helpMarkup  = regexp.MustCompile("\\[\\[(.*?)\\]\\]|\\[([^\\]]*)\\]\\([^)\\s]*\\)|\\*\\*|`")
	helpLead    = regexp.MustCompile(`^(?:###\s+|[->]\s+|\d+\.\s+)`)
)

func helpArticles(files fs.FS) ([]helpArticle, error) {
	names, err := fs.Glob(files, "web/help/*.md")
	if err != nil {
		return nil, err
	}
	articles := make([]helpArticle, 0, len(names))
	for _, name := range names {
		source, err := fs.ReadFile(files, name)
		if err != nil {
			return nil, err
		}
		article, err := parseHelp(string(source))
		if err != nil {
			return nil, fmt.Errorf("%s: %w", name, err)
		}
		article.ID = strings.TrimSuffix(name[len("web/help/"):], ".md")
		articles = append(articles, article)
	}
	slices.SortFunc(articles, func(a, b helpArticle) int { return a.Order - b.Order })
	return articles, nil
}

func parseHelp(source string) (helpArticle, error) {
	var article helpArticle
	rest, opened := strings.CutPrefix(source, "---\n")
	head, body, closed := strings.Cut(rest, "\n---\n")
	if !opened || !closed {
		return article, fmt.Errorf("no head between --- lines")
	}
	for line := range strings.Lines(head) {
		key, value, _ := strings.Cut(strings.TrimSpace(line), ":")
		value = strings.TrimSpace(value)
		switch key {
		case "title":
			article.Title = value
		case "summary":
			article.Summary = value
		case "keywords":
			article.Keywords = value
		case "group":
			article.Group = value
		case "pages":
			for page := range strings.SplitSeq(value, ",") {
				article.Pages = append(article.Pages, strings.TrimSpace(page))
			}
		case "order":
			order, err := strconv.Atoi(value)
			if err != nil {
				return article, fmt.Errorf("order: %w", err)
			}
			article.Order = order
		default:
			return article, fmt.Errorf("unknown key %q in the head", key)
		}
	}
	if article.Title == "" || article.Summary == "" || article.Group == "" || article.Order == 0 {
		return article, fmt.Errorf("the head needs title, summary, group and order")
	}
	section := helpSection{}
	var lines []string
	end := func() {
		section.Text = strings.Join(lines, "\n")
		if len(lines) > 0 {
			section.First = lines[0]
		}
		if section.Title != "" || section.Text != "" {
			article.Sections = append(article.Sections, section)
		}
		lines = nil
	}
	for line := range strings.Lines(body) {
		line = strings.TrimSpace(line)
		if found := helpHeading.FindStringSubmatch(line); found != nil {
			end()
			section = helpSection{Title: found[1], ID: found[2]}
			if section.ID == "" {
				section.ID = found[1]
			}
			continue
		}
		line = helpMarkup.ReplaceAllString(helpLead.ReplaceAllString(line, ""), "$1$2")
		if line != "" {
			lines = append(lines, line)
		}
	}
	end()
	return article, nil
}

// serveHelp adds the index of the articles and each article to mux.
func serveHelp(mux *http.ServeMux) error {
	articles, err := helpArticles(web)
	if err != nil {
		return err
	}
	index, err := json.Marshal(map[string]any{"articles": articles})
	if err != nil {
		return err
	}
	mux.HandleFunc("GET /help/index.json", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(index)
	})
	for _, article := range articles {
		mux.HandleFunc("GET /help/"+article.ID+".md", staticFile("help/"+article.ID+".md"))
	}
	return nil
}
