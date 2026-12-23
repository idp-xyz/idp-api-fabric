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

// readArtifactReference builds the reference of the release artifact in body.
func readArtifactReference(body io.Reader) (reference.Document, error) {
	data, err := io.ReadAll(io.LimitReader(body, domain.MaxArtifactBytes+1))
	if err != nil {
		return reference.Document{}, err
	}
	if len(data) > domain.MaxArtifactBytes {
		return reference.Document{}, errors.New("release artifact is too large")
	}
	var archive struct {
		Format string `json:"format"`
		reference.Source
	}
	if err := json.Unmarshal(data, &archive); err != nil || archive.Format != domain.ArtifactFormat {
		return reference.Document{}, errors.New("invalid Fabric source bundle")
	}
	return reference.ReadWithLimits(archive.Source)
}

// renderRevisionReference replaces a revision source with its reference and
// the services the product's contracts may be tried against.
func renderRevisionReference(response *http.Response, targets []debugTarget) error {
	return renderReference(response, targets, "", readRevisionReference)
}

// renderSlotReference does the same for the artifact a slot serves, and says
// which artifact it read: the slot may have moved on from the release that the
// page asked about.
func renderSlotReference(response *http.Response, targets []debugTarget) error {
	return renderReference(response, targets, response.Header.Get("X-Artifact-Digest"), readArtifactReference)
}

func renderReference(response *http.Response, targets []debugTarget, digest string,
	read func(io.Reader) (reference.Document, error)) error {
	original := response.Body
	defer original.Close()
	document, err := read(original)
	if err != nil {
		return err
	}
	data, err := json.Marshal(struct {
		reference.Document
		ArtifactDigest string            `json:"artifact_digest,omitempty"`
		DebugTargets   []debugTargetView `json:"debug_targets"`
	}{document, digest, debugTargetsOf(targets, response.Request.PathValue("product"))})
	if err != nil {
		return err
	}
	response.Body = io.NopCloser(bytes.NewReader(data))
	response.ContentLength = int64(len(data))
	response.Header.Set("Content-Type", "application/json")
	response.Header.Set("Content-Length", strconv.Itoa(len(data)))
	response.Header.Del("ETag")
	response.Header.Del("X-Artifact-Digest")
	return nil
}
