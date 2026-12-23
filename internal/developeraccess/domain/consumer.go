package domain

import (
	"strings"
	"time"
	"unicode"
)

// Consumer is a ConsumerApplication: one system or application that uses
// APIs. It belongs to no product.
type Consumer struct {
	ID   string
	Name string
	// Owner answers for the application. Whoever registered it and its owner
	// hold it: they change it and ask for access for it.
	Owner       Principal
	Contact     string
	Description string
	// ClientID is the client the application authenticates as at the
	// identity provider, if it has one: a reference, never a secret.
	ClientID  string
	Version   int64
	CreatedAt time.Time
	CreatedBy Principal
	UpdatedAt time.Time
	UpdatedBy Principal
}

// ConsumerDetails is what can be said of a consumer and changed.
type ConsumerDetails struct {
	Name        string
	Owner       Principal
	Contact     string
	Description string
	ClientID    string
}

func (d ConsumerDetails) normalized() (ConsumerDetails, error) {
	var err error
	if d.Name, err = line(d.Name, 120, true); err != nil {
		return d, err
	}
	if d.Contact, err = line(d.Contact, 200, false); err != nil {
		return d, err
	}
	if d.Description, err = prose(d.Description, 1000, false); err != nil {
		return d, err
	}
	if d.ClientID, err = line(d.ClientID, 128, false); err != nil || strings.ContainsFunc(d.ClientID, unicode.IsSpace) {
		return d, ErrInvalid
	}
	if !d.Owner.Valid() {
		return d, ErrInvalid
	}
	if looksSecret(d.ClientID) || carriesSecret(d.Name) || carriesSecret(d.Contact) || carriesSecret(d.Description) {
		return d, ErrSecret
	}
	return d, nil
}

// RegisterConsumer registers an application. Without an owner the registrant
// owns it.
func RegisterConsumer(id string, details ConsumerDetails, by Principal, at time.Time) (Consumer, error) {
	if details.Owner == (Principal{}) {
		details.Owner = by
	}
	details, err := details.normalized()
	if err != nil {
		return Consumer{}, err
	}
	at = instant(at)
	return Consumer{
		ID: id, Name: details.Name, Owner: details.Owner, Contact: details.Contact,
		Description: details.Description, ClientID: details.ClientID,
		Version: 1, CreatedAt: at, CreatedBy: by, UpdatedAt: at, UpdatedBy: by,
	}, nil
}

// HeldBy says whether p registered or owns the consumer.
func (c Consumer) HeldBy(p Principal) bool { return c.Owner == p || c.CreatedBy == p }

func (c Consumer) Details() ConsumerDetails {
	return ConsumerDetails{Name: c.Name, Owner: c.Owner, Contact: c.Contact, Description: c.Description, ClientID: c.ClientID}
}

// Change replaces the details. The same details change nothing. Without an
// owner the owner stays.
func (c Consumer) Change(details ConsumerDetails, by Principal, at time.Time) (Consumer, error) {
	if details.Owner == (Principal{}) {
		details.Owner = c.Owner
	}
	details, err := details.normalized()
	if err != nil {
		return Consumer{}, err
	}
	if details == c.Details() {
		return c, nil
	}
	c.Name, c.Owner, c.Contact, c.Description, c.ClientID =
		details.Name, details.Owner, details.Contact, details.Description, details.ClientID
	c.Version, c.UpdatedAt, c.UpdatedBy = c.Version+1, instant(at), by
	return c, nil
}
