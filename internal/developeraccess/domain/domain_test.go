package domain

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

var (
	alice = Principal{Issuer: "https://issuer.example", Subject: "alice"}
	bob   = Principal{Issuer: "https://issuer.example", Subject: "bob"}
	noon  = time.Date(2026, 12, 23, 4, 0, 0, 0, time.UTC)
)

func TestAConsumerIsOwnedByItsRegistrantUnlessItNamesAnother(t *testing.T) {
	own, err := RegisterConsumer("id", ConsumerDetails{Name: " MyShop "}, alice, noon)
	if err != nil || own.Owner != alice || own.Name != "MyShop" || own.Version != 1 || !own.HeldBy(alice) || own.HeldBy(bob) {
		t.Fatalf("got %+v %v", own, err)
	}
	others, err := RegisterConsumer("id", ConsumerDetails{Name: "MyShop", Owner: bob}, alice, noon)
	if err != nil || !others.HeldBy(alice) || !others.HeldBy(bob) {
		t.Fatalf("the registrant and the owner hold it: %+v %v", others, err)
	}
	same, err := others.Change(ConsumerDetails{Name: "MyShop"}, bob, noon)
	if err != nil || same != others {
		t.Fatalf("the same details, with no owner named, change nothing: %+v %v", same, err)
	}
	changed, err := others.Change(ConsumerDetails{Name: "MyShop", Contact: "企业微信群"}, bob, noon)
	if err != nil || changed.Version != 2 || changed.UpdatedBy != bob || changed.Owner != bob {
		t.Fatalf("got %+v %v", changed, err)
	}
}

func TestNothingThatReadsLikeASecretIsKept(t *testing.T) {
	for _, clientID := range []string{
		"myshop-backend", "0f8b7c1e-9a2d-4b6e-8c3f-1d5a7e9b2c4d", "MyShop-Backend-Service-Production-Cluster-01",
		"4f9d2a7b1c3e5f6a8b9c0d1e2f3a4b5c", "urn:idp:client:myshop.prod",
	} {
		if _, err := RegisterConsumer("id", ConsumerDetails{Name: "a", ClientID: clientID}, alice, noon); err != nil {
			t.Errorf("the client ID %q was refused: %v", clientID, err)
		}
	}
	secrets := map[string]ConsumerDetails{
		"a long hexadecimal string": {ClientID: strings.Repeat("9f3a", 16)},
		"base64 with padding":       {ClientID: "c2VjcmV0c2VjcmV0c2VjcmV0c2VjcmV0c2U="},
		"a random mix":              {ClientID: "Zq8mR2tLw9XcV4bN7jK1pD6sF3gH5aY0eUiO"},
		"a token prefix":            {ClientID: "sk-abcdefghijklmnopqrstuv"},
		"a JWT":                     {ClientID: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJteXNob3AifQ.c2lnbmF0dXJlLi4u"},
		"a key in the description":  {Description: "-----BEGIN RSA PRIVATE KEY-----\nMIIE"},
		"a secret in the contact":   {Contact: "client_secret: abcdef123456"},
	}
	for name, details := range secrets {
		details.Name = "a"
		if _, err := RegisterConsumer("id", details, alice, noon); !errors.Is(err, ErrSecret) {
			t.Errorf("%s: got %v", name, err)
		}
	}
	for name, details := range map[string]ConsumerDetails{
		"no name": {}, "a long name": {Name: strings.Repeat("名", 121)}, "a long contact": {Name: "a", Contact: strings.Repeat("a", 201)},
		"a space in the client ID": {Name: "a", ClientID: "my shop"}, "a long client ID": {Name: "a", ClientID: strings.Repeat("a", 129)},
	} {
		if _, err := RegisterConsumer("id", details, alice, noon); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: got %v", name, err)
		}
	}
}

func TestAGrantIsDecidedOnceAndEndedOnce(t *testing.T) {
	requested, err := Request("g", "c", "p", "a", "w", Sandbox, "下单", alice, noon)
	if err != nil {
		t.Fatal(err)
	}
	if got := requested.Actions(true, false); !slices.Equal(got, []GrantAction{Approve, Reject}) {
		t.Errorf("who decides may %v", got)
	}
	if got := requested.Actions(false, true); !slices.Equal(got, []GrantAction{Withdraw}) {
		t.Errorf("who holds may %v", got)
	}
	for _, action := range []GrantAction{Reject, End} {
		want := ErrReasonRequired
		if action == End {
			want = ErrGrantState
		}
		if _, err := requested.Apply(action, "", bob, noon); !errors.Is(err, want) {
			t.Errorf("%s without a reason: %v", action, err)
		}
	}
	approved, err := requested.Apply(Approve, "", bob, noon)
	if err != nil || approved.Status != Approved || approved.Version != 2 || !approved.Open() || approved.DecidedBy != bob {
		t.Fatalf("got %+v %v", approved, err)
	}
	if _, err := approved.Apply(Withdraw, "", alice, noon); !errors.Is(err, ErrGrantState) {
		t.Errorf("an approved request is not withdrawn: %v", err)
	}
	if _, err := approved.Apply(End, "  ", bob, noon); !errors.Is(err, ErrReasonRequired) {
		t.Errorf("an end needs a reason: %v", err)
	}
	ended, err := approved.Apply(End, "下线了", bob, noon)
	if err != nil || ended.Open() || ended.EndReason != "下线了" || len(ended.Actions(true, true)) != 0 {
		t.Fatalf("got %+v %v", ended, err)
	}
	recorded, err := requested.Record("早就在用")
	if err != nil || recorded.Status != Approved || !recorded.Recorded || recorded.Version != 1 || recorded.DecidedBy != alice {
		t.Fatalf("got %+v %v", recorded, err)
	}
	if _, err := Request("g", "c", "p", "a", "w", "staging", "x", alice, noon); !errors.Is(err, ErrInvalid) {
		t.Errorf("an unknown environment: %v", err)
	}
}

func TestHowLongAnAnnouncementIsCurrent(t *testing.T) {
	publish := func(kind AnnouncementKind, effective string) Announcement {
		t.Helper()
		a, err := Announce("n", "p", "a", "w", kind, "标题", "第一行\r\n第二行", effective, alice, noon)
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	for _, c := range []struct {
		kind             AnnouncementKind
		effective, until string
	}{
		{Deprecation, "2026-01-01", ""}, {Retirement, "", ""},
		{Change, "", "2027-01-22"}, {Change, "2027-03-01", "2027-03-31"}, {Change, "2026-01-01", "2027-01-22"},
		{Maintenance, "2026-12-25", "2026-12-25"}, {Maintenance, "", "2027-01-22"},
	} {
		if a := publish(c.kind, c.effective); a.CurrentUntil != c.until || a.Body != "第一行\n第二行" {
			t.Errorf("%s effective %q: current until %q, want %q", c.kind, c.effective, a.CurrentUntil, c.until)
		}
	}
	maintenance := publish(Maintenance, "2026-12-25")
	// 2026-12-25 ends in China at 16:00 UTC.
	if !maintenance.Current(time.Date(2026, 12, 25, 15, 59, 0, 0, time.UTC)) ||
		maintenance.Current(time.Date(2026, 12, 25, 16, 0, 0, 0, time.UTC)) {
		t.Error("maintenance is current through its day in China")
	}
	withdrawn, err := maintenance.Withdraw("改期", alice, noon)
	if err != nil || withdrawn.Current(noon) {
		t.Fatalf("a withdrawn announcement is not current: %v", err)
	}
	if _, err := withdrawn.Withdraw("again", alice, noon); !errors.Is(err, ErrAnnouncementWithdrawn) {
		t.Errorf("withdrawn twice: %v", err)
	}
	if _, err := publish(Change, "").Withdraw("", alice, noon); !errors.Is(err, ErrReasonRequired) {
		t.Errorf("a withdrawal needs a reason: %v", err)
	}
	for name, err := range map[string]error{
		"a date that is none": second(Announce("n", "p", "a", "w", Change, "t", "b", "2026-02-30", alice, noon)),
		"an unknown kind":     second(Announce("n", "p", "a", "w", "NEWS", "t", "b", "", alice, noon)),
		"a long body":         second(Announce("n", "p", "a", "w", Change, "t", strings.Repeat("字", 4001), "", alice, noon)),
	} {
		if !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func second(_ Announcement, err error) error { return err }

func TestVersionsAreOrderedAsTheyAreNumbered(t *testing.T) {
	ordered := []string{"0.9", "1.0.0-alpha", "1.0.0-rc.2", "1.0.0-rc.10", "1.0.0", "v1.0.1", "1.2", "1.10.0", "2.0.0+build.1", "2026.01", "2026.12"}
	shuffled := slices.Clone(ordered)
	slices.Reverse(shuffled)
	slices.SortFunc(shuffled, CompareVersions)
	if !slices.Equal(shuffled, ordered) {
		t.Fatalf("got %v", shuffled)
	}
}
