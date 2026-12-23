package domain

import (
	"cmp"
	"strings"
)

// CompareVersions orders release versions as people number them: the runs of
// digits as numbers, the rest as text, and a pre-release, what follows the
// first hyphen, before the version it leads up to. Build metadata behind a
// plus and a leading v do not count.
func CompareVersions(a, b string) int {
	coreA, preA := versionParts(a)
	coreB, preB := versionParts(b)
	if order := natural(coreA, coreB); order != 0 {
		return order
	}
	switch {
	case preA == preB:
		return cmp.Compare(a, b)
	case preA == "":
		return 1
	case preB == "":
		return -1
	}
	return cmp.Or(natural(preA, preB), cmp.Compare(a, b))
}

func versionParts(version string) (core, pre string) {
	version, _, _ = strings.Cut(version, "+")
	if len(version) > 1 && (version[0] == 'v' || version[0] == 'V') && digit(version[1]) {
		version = version[1:]
	}
	core, pre, _ = strings.Cut(version, "-")
	// 1.2 and 1.2.0 are one core.
	for strings.HasSuffix(core, ".0") {
		core = strings.TrimSuffix(core, ".0")
	}
	return core, pre
}

func digit(b byte) bool { return b >= '0' && b <= '9' }

func natural(a, b string) int {
	for a != "" && b != "" {
		runA, restA := run(a)
		runB, restB := run(b)
		var order int
		if digit(runA[0]) && digit(runB[0]) {
			numberA, numberB := strings.TrimLeft(runA, "0"), strings.TrimLeft(runB, "0")
			order = cmp.Or(cmp.Compare(len(numberA), len(numberB)), cmp.Compare(numberA, numberB))
		} else {
			order = cmp.Compare(runA, runB)
		}
		if order != 0 {
			return order
		}
		a, b = restA, restB
	}
	return cmp.Compare(len(a), len(b))
}

// run cuts the leading digits, or the leading other bytes, off a version.
func run(value string) (string, string) {
	end := 1
	for end < len(value) && digit(value[end]) == digit(value[0]) {
		end++
	}
	return value[:end], value[end:]
}
