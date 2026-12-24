package main

import "go.idp.xyz/idp-api-fabric/internal/policyreview/adapters/openapi/prepare"

// held reads a prepared contract for the assertions of the tests.
type held struct{ v *prepare.Value }

func readJSON(content []byte) (*held, error) {
	document, err := prepare.ReadJSON(content)
	return &held{document}, err
}

func (h *held) get(key string) *held {
	if h == nil || h.v.Get(key) == nil {
		return nil
	}
	return &held{h.v.Get(key)}
}

func (h *held) keys() []string {
	if h == nil {
		return nil
	}
	return h.v.Keys()
}

func (h *held) elements() []*prepare.Value {
	if h == nil {
		return nil
	}
	return h.v.Elements()
}
