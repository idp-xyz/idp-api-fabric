package domain

import (
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

var (
	ErrInvalid = errors.New("the request cannot be accepted")
	// ErrSecret refuses a value that reads like a credential. Fabric keeps
	// none, so one that was pasted by mistake must not be stored.
	ErrSecret = errors.New("the value looks like a secret")
)

// Principal is a subject as one issuer names it.
type Principal struct {
	Issuer  string
	Subject string
}

func (p Principal) Valid() bool { return reference(p.Issuer) && reference(p.Subject) }

func reference(value string) bool {
	return value != "" && utf8.ValidString(value) && utf8.RuneCountInString(value) <= 255 &&
		!strings.ContainsFunc(value, unicode.IsControl)
}

var identifier = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// ValidIdentifier says whether id has the form every identifier has.
func ValidIdentifier(id string) bool { return identifier.MatchString(id) }

// line is a text of one line: trimmed, without control characters and at
// most max characters. With required it is not empty.
func line(value string, max int, required bool) (string, error) {
	return text(value, max, required, unicode.IsControl)
}

// prose is a text of several lines.
func prose(value string, max int, required bool) (string, error) {
	return text(strings.ReplaceAll(value, "\r\n", "\n"), max, required, func(r rune) bool {
		return unicode.IsControl(r) && r != '\n' && r != '\t'
	})
}

func text(value string, max int, required bool, refused func(rune) bool) (string, error) {
	value = strings.TrimSpace(value)
	if required && value == "" || !utf8.ValidString(value) || utf8.RuneCountInString(value) > max ||
		strings.ContainsFunc(value, refused) {
		return "", ErrInvalid
	}
	return value, nil
}

// instant is a time as the database keeps it.
func instant(at time.Time) time.Time { return at.UTC().Truncate(time.Microsecond) }

var secretMarkers = regexp.MustCompile(`(?i)-----BEGIN [A-Z ]*PRIVATE KEY-----` +
	`|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}` +
	`|(client[_-]?secret|password|passwd|secret_key|api[_-]?key|access[_-]?token)\s*[=:：]\s*\S{6,}` +
	`|\bbearer\s+[A-Za-z0-9._~+/-]{20,}` +
	`|\b(sk-|sk_live_|sk_test_|ghp_|gho_|github_pat_|xox[abp]-)[A-Za-z0-9_-]{16,}`)

// carriesSecret says whether a free text holds something that is plainly a
// credential.
func carriesSecret(value string) bool { return secretMarkers.MatchString(value) }

var (
	longHex  = regexp.MustCompile(`^[0-9a-fA-F]{48,}$`)
	longWord = regexp.MustCompile(`[^-_.:/]{20,}`)
)

// looksSecret is stricter, for a field that holds one identifier: besides the
// plain credentials it refuses what only a generated secret looks like, a
// long hexadecimal string, base64 padding, or a long mix of cases and digits
// that nobody chose as a name.
func looksSecret(value string) bool {
	if carriesSecret(value) || longHex.MatchString(value) || strings.ContainsAny(value, "=+") {
		return true
	}
	return len(value) >= 32 && longWord.MatchString(value) && strings.ContainsFunc(value, unicode.IsUpper) &&
		strings.ContainsFunc(value, unicode.IsLower) && strings.ContainsFunc(value, unicode.IsDigit)
}
