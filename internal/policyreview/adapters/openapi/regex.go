package openapi

import (
	"errors"
	"fmt"
	"regexp"
	"regexp/syntax"
	"strconv"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

// JSON Schema writes regular expressions as ECMA-262 does, and Go's RE2 has
// less: no lookaround and no back reference, among others. An expression is
// therefore judged by one of the same structure that RE2 can read. What RE2
// lacks is replaced by something that stands in its place, and every count by
// "*", so that the result says whether the expression is well formed and is
// of no use for matching.

// ecmaRegexp is the engine of the validators. It judges an expression when it
// is called, and compiles it only if something is matched against it, which
// the patterns of the official schemas are and those of a contract are not.
func ecmaRegexp(expression string) (jsonschema.Regexp, error) {
	structure, err := rewriteECMA(expression)
	if err != nil {
		return nil, err
	}
	if _, err := syntax.Parse(structure, syntax.Perl); err != nil {
		return nil, err
	}
	return &lazyRegexp{expression: expression}, nil
}

type lazyRegexp struct {
	expression string
	once       sync.Once
	compiled   *regexp.Regexp
}

// MatchString matches nothing for an expression RE2 cannot run. The official
// schemas hold none, which a test holds.
func (r *lazyRegexp) MatchString(text string) bool {
	r.once.Do(func() { r.compiled, _ = regexp.Compile(r.expression) })
	return r.compiled != nil && r.compiled.MatchString(text)
}

func (r *lazyRegexp) String() string { return r.expression }

var (
	errRegexp = errors.New("not an ECMA-262 regular expression")

	quantifier   = regexp.MustCompile(`^\{([0-9]+)(,([0-9]*))?\}`)
	groupName    = regexp.MustCompile(`^<([\p{L}$_][\p{L}\p{Mn}\p{Nd}$_]*)>`)
	propertyName = regexp.MustCompile(`^\{[A-Za-z0-9_]+(=[A-Za-z0-9_]+)?\}`)
	modifiers    = regexp.MustCompile(`^[ims]*(-[ims]+)?:`)
)

// rewriteECMA reads an expression as ECMA-262 does without the u flag, with
// the leniencies of its Annex B, and takes \u{...} and \p{...} as well.
func rewriteECMA(expression string) (string, error) {
	var out strings.Builder
	names := make(map[string]bool)
	var referred []string
	for i := 0; i < len(expression); {
		rest := expression[i:]
		switch rest[0] {
		case '\\':
			if name, ok := strings.CutPrefix(rest, `\k<`); ok {
				if end := strings.IndexByte(name, '>'); end >= 0 {
					referred = append(referred, name[:end])
					out.WriteString("(?:)")
					i += len(`\k<`) + end + 1
					continue
				}
			}
			code, class, size, err := escape(rest, false)
			if err != nil {
				return "", err
			}
			if class != "" {
				out.WriteString(class)
			} else {
				writeRune(&out, code)
			}
			i += size
		case '[':
			size, err := rewriteClass(&out, rest)
			if err != nil {
				return "", err
			}
			i += size
		case '(':
			i++
			if !strings.HasPrefix(rest, "(?") {
				out.WriteByte('(')
				continue
			}
			group := rest[2:]
			switch {
			case strings.HasPrefix(group, ":"), strings.HasPrefix(group, "="), strings.HasPrefix(group, "!"):
				i += 2
				out.WriteString("(?:")
			case strings.HasPrefix(group, "<="), strings.HasPrefix(group, "<!"):
				i += 3
				out.WriteString("(?:")
			case groupName.MatchString(group):
				found := groupName.FindStringSubmatch(group)
				if names[found[1]] {
					return "", fmt.Errorf("%w: two groups have one name", errRegexp)
				}
				names[found[1]] = true
				i += 1 + len(found[0])
				out.WriteByte('(')
			case modifiers.MatchString(group) && !strings.HasPrefix(group, "-:"):
				i += 1 + len(modifiers.FindString(group))
				out.WriteString("(?:")
			default:
				return "", fmt.Errorf("%w: a group of an unknown kind", errRegexp)
			}
		case '{':
			found := quantifier.FindStringSubmatch(rest)
			if found == nil {
				out.WriteString(`\{`)
				i++
				continue
			}
			if found[3] != "" && lessNumber(found[3], found[1]) {
				return "", fmt.Errorf("%w: the numbers of a quantifier are out of order", errRegexp)
			}
			out.WriteByte('*')
			i += len(found[0])
		default:
			r, size := utf8.DecodeRuneInString(rest)
			out.WriteRune(r)
			i += size
		}
	}
	for _, name := range referred {
		if len(names) > 0 && !names[name] {
			return "", fmt.Errorf("%w: a reference to a group that is not there", errRegexp)
		}
	}
	return out.String(), nil
}

// lessNumber compares two runs of digits of any length.
func lessNumber(a, b string) bool {
	a, b = strings.TrimLeft(a, "0"), strings.TrimLeft(b, "0")
	return len(a) < len(b) || len(a) == len(b) && a < b
}

// writeRune writes one character so that RE2 takes it for itself.
func writeRune(out *strings.Builder, code rune) {
	fmt.Fprintf(out, `\x{%X}`, code)
}

// escape reads the escape at the start of text. It is either a class of
// characters or an assertion, returned as RE2 writes it, or one character.
func escape(text string, inClass bool) (code rune, class string, size int, err error) {
	if len(text) < 2 {
		return 0, "", 0, fmt.Errorf("%w: it ends in a backslash", errRegexp)
	}
	c, width := utf8.DecodeRuneInString(text[1:])
	size = 1 + width
	switch c {
	case 'd', 'D', 'w', 'W', 's', 'S':
		return 0, text[:size], size, nil
	case 'b':
		if inClass {
			return '\b', "", size, nil
		}
		return 0, `\b`, size, nil
	case 'B':
		if !inClass {
			return 0, `\B`, size, nil
		}
	case 'f':
		return '\f', "", size, nil
	case 'n':
		return '\n', "", size, nil
	case 'r':
		return '\r', "", size, nil
	case 't':
		return '\t', "", size, nil
	case 'v':
		return '\v', "", size, nil
	case 'c':
		if len(text) > size && (unicode.IsLetter(rune(text[size])) && text[size] < utf8.RuneSelf) {
			return rune(text[size] % 32), "", size + 1, nil
		}
		// Annex B: the backslash stands for itself and c follows it.
		return '\\', "", 1, nil
	case 'x':
		if value, ok := hexadecimal(text[size:], 2); ok {
			return value, "", size + 2, nil
		}
	case 'u':
		if value, ok := hexadecimal(text[size:], 4); ok {
			return ordered(value), "", size + 4, nil
		}
		if rest, braced := strings.CutPrefix(text[size:], "{"); braced {
			if end := strings.IndexByte(rest, '}'); end > 0 {
				if value, ok := hexadecimal(rest[:end], end); ok && value <= unicode.MaxRune {
					return ordered(value), "", size + end + 2, nil
				}
			}
		}
	case 'p', 'P':
		if found := propertyName.FindString(text[size:]); found != "" {
			// Which properties there are is not judged.
			return 0, `\` + string(c) + "L", size + len(found), nil
		}
	default:
		if c >= '0' && c <= '9' {
			for size < len(text) && text[size] >= '0' && text[size] <= '9' {
				size++
			}
			switch {
			case c == '0' && size == 2:
				return 0, "", size, nil
			case !inClass:
				// A back reference, or in Annex B a character by its number.
				return 0, "(?:)", size, nil
			}
			return 1, "", size, nil
		}
	}
	// Every other character stands for itself.
	return c, "", size, nil
}

// ordered keeps the surrogate code points, which RE2 has not, apart from one
// another and in their order.
func ordered(code rune) rune {
	if code >= 0xD800 && code <= 0xDFFF {
		return code + 0x0800
	}
	return code
}

func hexadecimal(text string, digits int) (rune, bool) {
	if digits < 1 || digits > 8 || len(text) < digits {
		return 0, false
	}
	value, err := strconv.ParseUint(text[:digits], 16, 32)
	return rune(value), err == nil && value <= unicode.MaxRune
}

// rewriteClass writes the class that text starts with and returns how long it
// is. In ECMA-262 the first ] closes it, also one that follows [ or [^.
func rewriteClass(out *strings.Builder, text string) (int, error) {
	type atom struct {
		code  rune
		class string
		dash  bool // a dash that is not escaped, which may make a range
	}
	i := 1
	negated := strings.HasPrefix(text[i:], "^")
	if negated {
		i++
	}
	var atoms []atom
	for {
		if i >= len(text) {
			return 0, fmt.Errorf("%w: a class is not closed", errRegexp)
		}
		if text[i] == ']' {
			i++
			break
		}
		if text[i] == '\\' {
			code, class, size, err := escape(text[i:], true)
			if err != nil {
				return 0, err
			}
			atoms = append(atoms, atom{code: code, class: class})
			i += size
			continue
		}
		r, size := utf8.DecodeRuneInString(text[i:])
		atoms = append(atoms, atom{code: r, dash: r == '-'})
		i += size
	}
	if len(atoms) == 0 {
		// [] matches nothing and [^] anything.
		if negated {
			out.WriteString(`(?s:.)`)
		} else {
			out.WriteString(`[^\x{0}-\x{10FFFF}]`)
		}
		return i, nil
	}
	out.WriteByte('[')
	if negated {
		out.WriteByte('^')
	}
	write := func(a atom) {
		if a.class != "" {
			out.WriteString(a.class)
		} else {
			writeRune(out, a.code)
		}
	}
	for n := 0; n < len(atoms); n++ {
		write(atoms[n])
		if n+2 >= len(atoms) || !atoms[n+1].dash {
			continue
		}
		// A range, unless one of its ends is a class: Annex B then takes the
		// dash for itself.
		from, to := atoms[n], atoms[n+2]
		if from.class == "" && to.class == "" {
			if from.code > to.code {
				return 0, fmt.Errorf("%w: a range in a class is out of order", errRegexp)
			}
			out.WriteByte('-')
		} else {
			writeRune(out, '-')
		}
		write(to)
		n += 2
	}
	out.WriteByte(']')
	return i, nil
}
