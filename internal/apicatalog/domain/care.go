package domain

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	Stable     Lifecycle = "STABLE"
	Deprecated Lifecycle = "DEPRECATED"
	// A retired asset takes no new work; withdrawing what it published stays
	// possible.
	Retired Lifecycle = "RETIRED"
)

const (
	maxContact = 200
	maxReason  = 500
)

var (
	ErrTransition  = errors.New("the lifecycle of the API asset does not change that way")
	ErrSunsetPast  = fmt.Errorf("%w: the sunset date is before today", ErrInvalid)
	transitionFrom = map[Lifecycle][]Lifecycle{
		Experimental: {Stable, Deprecated, Retired},
		Stable:       {Experimental, Deprecated, Retired},
		Deprecated:   {Stable, Deprecated, Retired},
		Retired:      {Experimental, Stable, Deprecated},
	}
)

// LifecycleNote is what the latest change of the lifecycle said.
type LifecycleNote struct {
	Reason string
	// SunsetDate is a date (YYYY-MM-DD), only of a deprecated or retired asset.
	SunsetDate  string
	Replacement AssetID
	// GatewayRoutesRemoved says whoever retired the asset confirmed that
	// the gateway no longer has its routes, which Fabric cannot withdraw.
	GatewayRoutesRemoved bool
	ChangedAt            time.Time
	ChangedBy            Principal
}

// Description is what an asset says of itself and may be changed. Its parts
// are replaced together.
type Description struct {
	DisplayName string
	DomainKey   string
	// Responsible is zero when nobody is named.
	Responsible Principal
	Contact     string
}

func (a Asset) Description() Description {
	return Description{DisplayName: a.DisplayName, DomainKey: a.DomainKey, Responsible: a.Responsible, Contact: a.Contact}
}

func (d Description) Validate() error {
	switch {
	case !validName(d.DisplayName):
		return fmt.Errorf("%w: the display name must be 1 to 120 characters without surrounding whitespace or control characters", ErrInvalid)
	case !ValidKey(d.DomainKey):
		return fmt.Errorf("%w: a domain key is a lower-case key", ErrInvalid)
	case (d.Responsible.Issuer == "") != (d.Responsible.Subject == ""):
		return fmt.Errorf("%w: the responsible person is an issuer and a subject", ErrInvalid)
	case d.Contact != "" && !validText(d.Contact, maxContact):
		return fmt.Errorf("%w: the contact is at most 200 characters without surrounding whitespace or control characters", ErrInvalid)
	}
	return nil
}

// Describe returns the asset with another description, at its next version,
// or the asset as it is when nothing differs.
func (a Asset) Describe(next Description) (Asset, bool, error) {
	if err := next.Validate(); err != nil {
		return Asset{}, false, err
	}
	if next == a.Description() {
		return a, false, nil
	}
	a.DisplayName, a.DomainKey, a.Responsible, a.Contact = next.DisplayName, next.DomainKey, next.Responsible, next.Contact
	a.Version++
	return a, true, nil
}

// LifecycleChange is a change of the lifecycle and what it says.
type LifecycleChange struct {
	To          Lifecycle
	Reason      string
	SunsetDate  string
	Replacement AssetID
	// GatewayRoutesRemoved is the confirmation a retirement needs when a
	// gateway route target still serves the asset.
	GatewayRoutesRemoved bool
}

// Validate holds a change to what does not depend on the asset.
func (c LifecycleChange) Validate() error {
	ending := c.To == Deprecated || c.To == Retired
	switch {
	case !slices.Contains([]Lifecycle{Experimental, Stable, Deprecated, Retired}, c.To):
		return fmt.Errorf("%w: unknown lifecycle", ErrInvalid)
	case ending && c.Reason == "":
		return fmt.Errorf("%w: deprecating and retiring take a reason", ErrInvalid)
	case c.Reason != "" && !validText(c.Reason, maxReason):
		return fmt.Errorf("%w: the reason is at most 500 characters without surrounding whitespace or control characters", ErrInvalid)
	case !ending && (c.SunsetDate != "" || c.Replacement != ""):
		return fmt.Errorf("%w: only a deprecated or retired asset has a sunset date or a replacement", ErrInvalid)
	case c.GatewayRoutesRemoved && c.To != Retired:
		return fmt.Errorf("%w: only retiring confirms that gateway routes are removed", ErrInvalid)
	case c.Replacement != "" && !ValidIdentifier(c.Replacement):
		return fmt.Errorf("%w: the replacement is named by its identifier", ErrInvalid)
	}
	if c.SunsetDate != "" {
		if _, err := time.Parse(time.DateOnly, c.SunsetDate); err != nil {
			return fmt.Errorf("%w: the sunset date is a date", ErrInvalid)
		}
	}
	return nil
}

// Move returns the asset in another lifecycle, at its next version, or a
// deprecated asset with another reason, date or replacement. A deprecation that
// says what is already said changes nothing. The note does not take the
// confirmation of the change: whether it means anything is for the caller, who
// knows where the asset is served.
func (a Asset) Move(change LifecycleChange, by Principal, now time.Time) (Asset, bool, error) {
	if err := change.Validate(); err != nil {
		return Asset{}, false, err
	}
	if !slices.Contains(transitionFrom[a.Lifecycle], change.To) {
		return Asset{}, false, ErrTransition
	}
	if change.Replacement == a.ID {
		return Asset{}, false, fmt.Errorf("%w: an asset does not replace itself", ErrInvalid)
	}
	again := a.Lifecycle == change.To
	if again && change.Reason == a.Note.Reason && change.SunsetDate == a.Note.SunsetDate && change.Replacement == a.Note.Replacement {
		return a, false, nil
	}
	// A date kept from before may have passed by the time it is said again;
	// a retirement takes any.
	kept := again && change.SunsetDate == a.Note.SunsetDate
	if change.To == Deprecated && change.SunsetDate != "" && !kept && change.SunsetDate < now.UTC().Format(time.DateOnly) {
		return Asset{}, false, ErrSunsetPast
	}
	a.Lifecycle = change.To
	a.Note = LifecycleNote{
		Reason: change.Reason, SunsetDate: change.SunsetDate, Replacement: change.Replacement,
		ChangedAt: now.UTC().Truncate(time.Microsecond), ChangedBy: by,
	}
	a.Version++
	return a, true, nil
}

func validName(name string) bool { return name != "" && validText(name, 120) }

func validText(text string, most int) bool {
	return utf8.ValidString(text) && utf8.RuneCountInString(text) <= most &&
		strings.TrimSpace(text) == text && !strings.ContainsFunc(text, unicode.IsControl)
}
