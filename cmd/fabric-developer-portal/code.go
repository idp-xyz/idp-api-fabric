package main

import (
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// The rules are those of cmd/fabric-portal/web/code-model.js, and
// cmd/fabric-portal/testdata/code_cases.json holds both to the same answers.
// Source is untrusted and may be large, so every rule either consumes what it
// looks at or looks only at a part no other rule will look at.

// codeRun is a stretch of source in one colour; an empty kind is uncoloured.
type codeRun struct{ Kind, Text string }

var (
	numberText   = regexp.MustCompile(`^[-+]?(?:\d[\d_]*(?:\.\d*)?(?:[eE][-+]?\d+)?|0x[\da-fA-F]+|\.\d+)$`)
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
		if r, _ := utf8.DecodeLastRuneInString(source[:end]); s.runs[len(s.runs)-1].Kind != "note" && !isSpace(r) {
			s.last = source[end-1]
		}
		i = end
	}
	return s.runs
}

// isSpace is what \s means to JavaScript.
func isSpace(r rune) bool {
	return '\t' <= r && r <= '\r' || r == ' ' || r == '\ufeff' || r > unicode.MaxASCII && unicode.Is(unicode.Z, r)
}

func isInline(r rune) bool { return r == ' ' || r == '\t' }
func isDigit(r rune) bool  { return '0' <= r && r <= '9' }
func isLatin(r rune) bool  { return 'a' <= r && r <= 'z' || 'A' <= r && r <= 'Z' }
func isWord(r rune) bool   { return isLatin(r) || isDigit(r) || r == '_' }

func isDigits(r rune) bool { return isDigit(r) || r == '_' }
func isHex(r rune) bool    { return isDigits(r) || 'a' <= r && r <= 'f' || 'A' <= r && r <= 'F' }

func isIdentifier(r rune) bool {
	return r == '_' || r == '$' || unicode.IsLetter(r) || unicode.IsNumber(r)
}

// skip is one past the characters from i on that belong. An expression in its
// place would cost its set-up at every character of the source.
func (s *scanner) skip(i int, belongs func(rune) bool) int {
	for i < len(s.source) {
		r, size := utf8.DecodeRuneInString(s.source[i:])
		if !belongs(r) {
			break
		}
		i += size
	}
	return i
}

// at is the byte at i, or 0 past the end.
func (s *scanner) at(i int) byte {
	if i < len(s.source) {
		return s.source[i]
	}
	return 0
}

// number, identifier, variable and flag are one past what starts at i, or i.
func (s *scanner) number(i int) int {
	start := i
	if s.at(i) == '-' {
		i++
	}
	if !isDigit(rune(s.at(i))) {
		return start
	}
	if s.at(i) == '0' && (s.at(i+1) == 'x' || s.at(i+1) == 'X') {
		if end := s.skip(i+2, isHex); end > i+2 {
			return end
		}
	}
	i = s.skip(i, isDigits)
	if s.at(i) == '.' && isDigit(rune(s.at(i+1))) {
		i = s.skip(i+1, isDigit)
	}
	if s.at(i) == 'e' || s.at(i) == 'E' {
		power := i + 1
		if s.at(power) == '+' || s.at(power) == '-' {
			power++
		}
		if isDigit(rune(s.at(power))) {
			i = s.skip(power, isDigit)
		}
	}
	return i
}

func (s *scanner) identifier(i int) int {
	if r, _ := utf8.DecodeRuneInString(s.source[i:]); unicode.IsNumber(r) {
		return i
	}
	return s.skip(i, isIdentifier)
}

func (s *scanner) variable(i int) int {
	if s.at(i) != '$' {
		return i
	}
	switch c := s.at(i + 1); {
	case c == '{':
		end := s.skip(i+2, func(r rune) bool { return !strings.ContainsRune(`}"'$`, r) && !isSpace(r) })
		if s.at(end) == '}' {
			end++
		}
		return end
	case isLatin(rune(c)) || c == '_':
		return s.skip(i+1, isWord)
	case c != 0 && strings.IndexByte("0123456789@#?*!$-", c) >= 0:
		return i + 2
	}
	return i
}

func (s *scanner) flag(i int) int {
	name := i
	for name < i+2 && s.at(name) == '-' {
		name++
	}
	if name == i || !isLatin(rune(s.at(name))) {
		return i
	}
	return s.skip(name, func(r rune) bool { return isWord(r) || r == '-' })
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
	if strings.HasPrefix(s.source[i:], "//") {
		return s.add("note", i, s.lineEnd(i))
	}
	if !strings.HasPrefix(s.source[i:], "/*") {
		return i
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
	case s.at(s.skip(end, isInline)) == '(':
		return "name"
	}
	return ""
}

func (s *scanner) golang(i int) int {
	if end := s.skip(i, isSpace); end > i {
		return s.add("", i, end)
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
	if end := s.number(i); end > i {
		return s.add("number", i, end)
	}
	end := s.identifier(i)
	return s.add(s.word(s.source[i:end], end, goWords), i, end)
}

// An object key is what a colon follows right after "{", "," or ";"; that
// leaves out the branches of "?:" and "case".
func (s *scanner) isMember(end int) bool {
	if s.last != '{' && s.last != ',' && s.last != ';' {
		return false
	}
	end = s.skip(end, isSpace)
	if s.at(end) == '?' {
		end++
	}
	return s.at(end) == ':'
}

func (s *scanner) typescript(i int) int {
	if end := s.skip(i, isSpace); end > i {
		return s.add("", i, end)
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
	if end := s.number(i); end > i {
		return s.add("number", i, end)
	}
	end := s.identifier(i)
	if end > i && s.isMember(end) {
		return s.add("key", i, end)
	}
	return s.add(s.word(s.source[i:end], end, scriptWords), i, end)
}

func (s *scanner) shell(i int) int {
	if end := s.skip(i, func(r rune) bool { return isInline(r) || r == '\r' }); end > i {
		return s.add("", i, end)
	}
	if end := s.skip(i, func(r rune) bool { return strings.ContainsRune("\n;|&(", r) }); end > i {
		s.command = true
		return s.add("", i, end)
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
		if next := s.at(i + 1); next == '\'' || next == '"' {
			return s.add("string", i, i+2)
		}
		if strings.HasPrefix(s.source[i+1:], "\r\n") {
			return s.add("", i, i+3)
		}
		_, size := utf8.DecodeRuneInString(s.source[i+1:])
		return s.add("", i, i+1+size)
	case '\'':
		s.command = false
		return s.add("string", i, s.quoteEnd(i, false, true))
	case '"':
		return s.doubleQuoted(i)
	}
	if end := s.variable(i); end > i {
		s.command = false
		return s.add("name", i, end)
	}
	if wordStart {
		if end := s.flag(i); end > i {
			s.command = false
			return s.add("flag", i, end)
		}
	}
	end := s.skip(i, func(r rune) bool { return !strings.ContainsRune(`'"$\|;&()<>=`, r) && !isSpace(r) })
	if end == i {
		return i
	}
	text, first, kind := s.source[i:end], s.command, ""
	s.command = false
	switch {
	case slices.Contains(shellClauses, text):
		s.command = first || text == "then" || text == "do" || text == "else"
		kind = "word"
	case first && s.at(end) != '=':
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
			end := s.variable(at)
			if end == at {
				at++
				continue
			}
			s.add("string", from, at)
			from = s.add("name", at, end)
			at = from
		default:
			at++
		}
	}
	return s.add("string", from, min(at+1, len(s.source)))
}
