package main

import (
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

// The rules are those of cmd/fabric-portal/web/code-model.js, and
// cmd/fabric-portal/testdata/code_cases.json holds both to the same answers.
// Source is untrusted and may be large, so every rule either consumes what it
// looks at or looks only at a part no other rule will look at.

// codeRun is a stretch of source in one colour; an empty kind is uncoloured.
type codeRun struct{ Kind, Text string }

// space is what \s means to JavaScript.
const space = `\s\v\p{Z}\x{feff}`

var (
	blanks       = regexp.MustCompile(`^[` + space + `]+`)
	number       = regexp.MustCompile(`^-?(?:0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)`)
	numberText   = regexp.MustCompile(`^[-+]?(?:\d[\d_]*(?:\.\d*)?(?:[eE][-+]?\d+)?|0x[\da-fA-F]+|\.\d+)$`)
	identifier   = regexp.MustCompile(`^[\p{L}_$][\p{L}\p{N}_$]*`)
	lineComment  = regexp.MustCompile(`^//[^\n]*`)
	call         = regexp.MustCompile(`^[ \t]*\(`)
	memberColon  = regexp.MustCompile(`^[` + space + `]*\??:`)
	shellBlanks  = regexp.MustCompile(`^[ \t\r]+`)
	separators   = regexp.MustCompile(`^[\n;|&(]+`)
	shellEscape  = regexp.MustCompile(`^\\(?:\r\n|(?s:.))?`)
	variable     = regexp.MustCompile(`^\$(?:\{[^}"'$` + space + `]*\}?|[A-Za-z_]\w*|[0-9@#?*!$-])`)
	flag         = regexp.MustCompile(`^--?[A-Za-z][\w-]*`)
	shellWord    = regexp.MustCompile(`^[^'"$\\|;&()<>=` + space + `]+`)
	goWords      = strings.Fields("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil iota")
	scriptWords  = strings.Fields("abstract any as async await boolean break case catch class const continue debugger declare default delete do else enum export extends false finally for from function if implements import in instanceof interface let new null number of private protected public readonly return static string super switch this throw true try type typeof undefined unknown var void while yield")
	shellClauses = strings.Fields("case do done elif else esac export fi for if in then until while")
)

var languages = map[string]func(*scanner, int) int{
	"shell":      (*scanner).shell,
	"go":         (*scanner).golang,
	"typescript": (*scanner).typescript,
}

type scanner struct {
	source  string
	runs    []codeRun
	from    int  // where the last run starts
	last    byte // the last byte that was neither blank nor in a comment
	command bool // whether the next shell word names a command
}

// tokens cuts source into runs whose texts joined are source, byte for byte.
func tokens(source, language string) []codeRun {
	rule := languages[language]
	if rule == nil {
		return []codeRun{{Text: source}}
	}
	// As if after "{": a key may open the source.
	s := &scanner{source: source, command: true, last: '{'}
	for i := 0; i < len(source); {
		end := rule(s, i)
		if end == i {
			_, size := utf8.DecodeRuneInString(source[i:])
			end = s.add("", i, i+size)
		}
		_, size := utf8.DecodeLastRuneInString(source[:end])
		if s.runs[len(s.runs)-1].Kind != "note" && !blanks.MatchString(source[end-size:end]) {
			s.last = source[end-1]
		}
		i = end
	}
	return s.runs
}

// add puts source[from:to], which follows what is there, in a run, and returns to.
func (s *scanner) add(kind string, from, to int) int {
	if to <= from {
		return to
	}
	if n := len(s.runs); n > 0 && s.runs[n-1].Kind == kind {
		s.runs[n-1].Text = s.source[s.from:to]
	} else {
		s.from = from
		s.runs = append(s.runs, codeRun{kind, s.source[from:to]})
	}
	return to
}

// match adds what the expression finds at i and returns where it stopped, or i.
func (s *scanner) match(expression *regexp.Regexp, i int, kind string) int {
	return s.add(kind, i, i+len(expression.FindString(s.source[i:])))
}

func (s *scanner) lineEnd(i int) int {
	if at := strings.IndexByte(s.source[i:], '\n'); at >= 0 {
		return i + at
	}
	return len(s.source)
}

// quoteEnd is one past where the quote at i closes. Without a closing quote the
// string runs to the end of its line, or of the text when it may span lines.
func (s *scanner) quoteEnd(i int, escapes, multiline bool) int {
	for at := i + 1; at < len(s.source); at++ {
		switch c := s.source[at]; {
		case c == s.source[i]:
			return at + 1
		case c == '\n' && !multiline:
			return at
		case escapes && c == '\\' && (multiline || at+1 == len(s.source) || s.source[at+1] != '\n'):
			at++
		}
	}
	return len(s.source)
}

func (s *scanner) comment(i int) int {
	if end := s.match(lineComment, i, "note"); end > i || !strings.HasPrefix(s.source[i:], "/*") {
		return end
	}
	end := len(s.source)
	if at := strings.Index(s.source[i+2:], "*/"); at >= 0 {
		end = i + 2 + at + 2
	}
	return s.add("note", i, end)
}

// word is the kind of an identifier that ends at end.
func (s *scanner) word(text string, end int, words []string) string {
	switch {
	case slices.Contains(words, text):
		return "word"
	case call.MatchString(s.source[end:]):
		return "name"
	}
	return ""
}

func (s *scanner) golang(i int) int {
	if end := s.match(blanks, i, ""); end > i {
		return end
	}
	if end := s.comment(i); end > i {
		return end
	}
	switch s.source[i] {
	case '"', '\'':
		return s.add("string", i, s.quoteEnd(i, true, false))
	case '`':
		return s.add("string", i, s.quoteEnd(i, false, true))
	}
	if end := s.match(number, i, "number"); end > i {
		return end
	}
	text := identifier.FindString(s.source[i:])
	return s.add(s.word(text, i+len(text), goWords), i, i+len(text))
}

// An object key is what a colon follows right after "{", "," or ";"; that
// leaves out the branches of "?:" and "case".
func (s *scanner) isMember(end int) bool {
	return (s.last == '{' || s.last == ',' || s.last == ';') && memberColon.MatchString(s.source[end:])
}

func (s *scanner) typescript(i int) int {
	if end := s.match(blanks, i, ""); end > i {
		return end
	}
	if end := s.comment(i); end > i {
		return end
	}
	switch s.source[i] {
	case '"', '\'':
		end, kind := s.quoteEnd(i, true, false), "string"
		if s.isMember(end) {
			kind = "key"
		}
		return s.add(kind, i, end)
	case '`':
		return s.add("string", i, s.quoteEnd(i, true, true))
	}
	if end := s.match(number, i, "number"); end > i {
		return end
	}
	text := identifier.FindString(s.source[i:])
	end := i + len(text)
	if text != "" && s.isMember(end) {
		return s.add("key", i, end)
	}
	return s.add(s.word(text, end, scriptWords), i, end)
}

func (s *scanner) shell(i int) int {
	if end := s.match(shellBlanks, i, ""); end > i {
		return end
	}
	if end := s.match(separators, i, ""); end > i {
		s.command = true
		return end
	}
	wordStart := i == 0 || strings.IndexByte(" \t\r\n;|&(", s.source[i-1]) >= 0
	switch s.source[i] {
	case '#':
		if wordStart {
			return s.add("note", i, s.lineEnd(i))
		}
	case '\\':
		// An escaped quote sits between two quoted halves of one string; an
		// escaped newline continues the command.
		escape, kind := shellEscape.FindString(s.source[i:]), ""
		if escape == `\'` || escape == `\"` {
			kind = "string"
		}
		return s.add(kind, i, i+len(escape))
	case '\'':
		s.command = false
		return s.add("string", i, s.quoteEnd(i, false, true))
	case '"':
		return s.doubleQuoted(i)
	}
	if end := s.match(variable, i, "name"); end > i {
		s.command = false
		return end
	}
	if wordStart {
		if end := s.match(flag, i, "flag"); end > i {
			s.command = false
			return end
		}
	}
	text := shellWord.FindString(s.source[i:])
	if text == "" {
		return i
	}
	end, first, kind := i+len(text), s.command, ""
	s.command = false
	switch {
	case slices.Contains(shellClauses, text):
		s.command = first || text == "then" || text == "do" || text == "else"
		kind = "word"
	case first && (end == len(s.source) || s.source[end] != '='):
		kind = "name"
	case numberText.MatchString(text):
		kind = "number"
	}
	return s.add(kind, i, end)
}

// A variable is marked inside double quotes too, which splits the string.
func (s *scanner) doubleQuoted(i int) int {
	s.command = false
	from, at := i, i+1
	for at < len(s.source) && s.source[at] != '"' {
		switch s.source[at] {
		case '\\':
			at += 2
		case '$':
			if name := variable.FindString(s.source[at:]); name != "" {
				s.add("string", from, at)
				at = s.add("name", at, at+len(name))
				from = at
				continue
			}
			at++
		default:
			at++
		}
	}
	return s.add("string", from, min(at+1, len(s.source)))
}
