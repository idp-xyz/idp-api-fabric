package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"

	"go.idp.xyz/idp-api-fabric/internal/contractregistry/adapters/openapi/reference"
	"go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
)

// readRevisionReference builds the reference of the revision source in body.
func readRevisionReference(body io.Reader) (reference.Document, error) {
	// A revision source includes file and revision digests in addition to the bundle.
	const maxSourceResponse = domain.MaxArtifactBytes + (8 << 10)
	data, err := io.ReadAll(io.LimitReader(body, maxSourceResponse+1))
	if err != nil {
		return reference.Document{}, err
	}
	if len(data) > maxSourceResponse {
		return reference.Document{}, errors.New("revision source response is too large")
	}
	var source reference.Source
	if err := json.Unmarshal(data, &source); err != nil {
		return reference.Document{}, err
	}
	return reference.ReadWithLimits(source)
}

// renderRevisionReference replaces a revision source with its reference and
// the services the product's contracts may be tried against.
func renderRevisionReference(response *http.Response, targets []debugTarget) error {
	original := response.Body
	defer original.Close()
	document, err := readRevisionReference(original)
	if err != nil {
		return err
	}
	data, err := json.Marshal(struct {
		reference.Document
		DebugTargets []debugTargetView `json:"debug_targets"`
	}{document, debugTargetsOf(targets, response.Request.PathValue("product"))})
	if err != nil {
		return err
	}
	response.Body = io.NopCloser(bytes.NewReader(data))
	response.ContentLength = int64(len(data))
	response.Header.Set("Content-Type", "application/json")
	response.Header.Set("Content-Length", strconv.Itoa(len(data)))
	response.Header.Del("ETag")
	return nil
}
