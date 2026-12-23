package main

import (
	"encoding/json"
	"math/rand/v2"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

func cut(t *testing.T, source, language string) []codeRun {
	t.Helper()
	runs := tokens(source, language)
	var joined strings.Builder
	for i, r := range runs {
		joined.WriteString(r.Text)
		if r.Text == "" || i > 0 && runs[i-1].Kind == r.Kind {
			t.Fatalf("%s %q: empty run, or neighbours of one kind: %q", language, source, runs)
		}
	}
	if joined.String() != source {
		t.Fatalf("%s: runs join to %q, not %q", language, joined.String(), source)
	}
	return runs
}

// The portal's JavaScript reads the same cases.
func TestTokensMatchThePortal(t *testing.T) {
	data, err := os.ReadFile("../fabric-portal/testdata/code_cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name, Language, Source string
		Runs                   [][2]string
	}
	if err := json.Unmarshal(data, &cases); err != nil || len(cases) == 0 {
		t.Fatalf("cases: %d, %v", len(cases), err)
	}
	for _, c := range cases {
		var want []codeRun
		for _, pair := range c.Runs {
			want = append(want, codeRun{pair[0], pair[1]})
		}
		if got := cut(t, c.Source, c.Language); !slices.Equal(got, want) {
			t.Errorf("%s:\n got %q\nwant %q", c.Name, got, want)
		}
	}
	if got := tokens(`{"a": 1}`, "json"); !slices.Equal(got, []codeRun{{"", `{"a": 1}`}}) {
		t.Errorf("an unknown language = %q", got)
	}
}

func TestTokensKeepEveryByte(t *testing.T) {
	pieces := []string{`"`, "'", "`", `\`, "\n", "\r\n", " ", "\t", "#", "//", "/*", "*/", ":", "{", "}", ",", ";",
		"$", "${", "(", ")", "=", "&", "?", "-", "--x", "1", "1.5e", "0x", "true", "if", "key", "中", "é", "😀", "\u3000", "\ufeff", "\x00", "\xff", "\xe4\xb8", "\x80"}
	random := rand.New(rand.NewPCG(2026, 1222))
	for range 3000 {
		var source strings.Builder
		for range random.IntN(60) {
			source.WriteString(pieces[random.IntN(len(pieces))])
		}
		for language := range languages {
			cut(t, source.String(), language)
		}
	}
}

// This much takes well under a second; a quadratic rule would take many.
func TestTokensStayLinear(t *testing.T) {
	const size = 1 << 18
	units := []string{`"`, `\`, " ", "a", "'", "`", `"\`, "{,", "$", `"$`, "${", "-", "1", "a ", `"a" `, "/*", "//", ": ", "\n", " \"\n", " #", "a:", ",a", "\xff"}
	for language := range languages {
		for _, unit := range units {
			source := strings.Repeat(unit, size/len(unit)+1)[:size]
			took := func(source string) time.Duration {
				started := time.Now()
				cut(t, source, language)
				return time.Since(started)
			}
			// The race detector and a busy machine make this a hundred times
			// slower, so that a slow run is judged by how it grew: an eighth
			// of the source takes an eighth of the time, and a sixty-fourth
			// where the work is of the square of the length.
			if whole := took(source); whole > 3*time.Second {
				if eighth := took(source[:size/8]); whole > 32*eighth {
					t.Errorf("%s %q took %v, an eighth of it %v", language, unit, whole, eighth)
				}
			}
		}
	}
}
