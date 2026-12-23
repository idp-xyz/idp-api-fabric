package domain_test

import (
	"errors"
	"reflect"
	"strings"
	"testing"

	"go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
)

func TestSearchWords(t *testing.T) {
	words, phrase, err := domain.SearchWords("  POST\t收件人  post ")
	if err != nil || phrase != "post 收件人 post" || !reflect.DeepEqual(words, []string{"post", "收件人"}) {
		t.Fatalf("got %q, %q, %v", words, phrase, err)
	}
	if _, _, err := domain.SearchWords(strings.Repeat("字", 120)); err != nil {
		t.Errorf("120 characters: %v", err)
	}
	for _, query := range []string{"", "   ", "a\x00b", strings.Repeat("字", 121), "\xff"} {
		if _, _, err := domain.SearchWords(query); !errors.Is(err, domain.ErrInvalidSearch) {
			t.Errorf("%q: got %v", query, err)
		}
	}
}

func TestExplain(t *testing.T) {
	operation := domain.SearchOperation{
		Method: "POST", Path: "/v1/shipments", OperationID: "createShipment", Summary: "创建运单",
		Fields: []domain.SearchField{
			{In: domain.InBody, Path: "receiver", Description: "收件人"},
			{In: domain.InBody, Path: "receiver.name", Description: "收件人姓名"},
			{In: domain.InResponse, Status: "201", Path: "items[].sku", Description: "货号"},
		},
	}
	cases := map[string][]domain.SearchMatch{
		"运单":            {{In: "operation", Part: "summary", Text: "创建运单"}},
		"收件人":           {{In: "body", Field: "receiver", Description: "收件人"}},
		"receiver.name": {{In: "body", Field: "receiver.name", Description: "收件人姓名"}},
		"post 货号": {
			{In: "operation", Part: "method", Text: "POST"},
			{In: "response", Status: "201", Field: "items[].sku", Description: "货号"},
		},
		"shipments name sku": {
			{In: "operation", Part: "path", Text: "/v1/shipments"},
			{In: "body", Field: "receiver.name", Description: "收件人姓名"},
			{In: "response", Status: "201", Field: "items[].sku", Description: "货号"},
		},
	}
	for query, want := range cases {
		words, _, err := domain.SearchWords(query)
		if err != nil {
			t.Fatal(err)
		}
		if got := domain.Explain(operation, words); !reflect.DeepEqual(got, want) {
			t.Errorf("%q: got %+v, want %+v", query, got, want)
		}
	}
}
