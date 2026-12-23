package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"html/template"
	"net/http"

	"go.idp.xyz/idp-api-fabric/internal/contractregistry/adapters/openapi/reference"
	registry "go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
)

type portalReference struct {
	reference.Document
	Digest string
	Notice string
}

func readReference(artifact artifact, query string) (portalReference, error) {
	var archive struct {
		Format string `json:"format"`
		reference.Source
	}
	if err := json.Unmarshal(artifact.payload, &archive); err != nil || archive.Format != registry.ArtifactFormat {
		return portalReference{}, errors.New("invalid Fabric source bundle")
	}
	document, err := reference.Read(archive.Source, query)
	return portalReference{Document: document, Digest: artifact.digest}, err
}

// grammars names the rules that colour a sample of each language.
var grammars = map[string]string{"cURL": "shell", "Go": "go", "TypeScript": "typescript"}

func newPortal(address, assetID string) (http.Handler, error) {
	upstream, err := newOrigin(address, assetID)
	if err != nil {
		return nil, err
	}
	page, err := template.New("reference.html").Funcs(template.FuncMap{
		"grammar": func(language string) string { return grammars[language] },
		"tokens":  tokens,
	}).ParseFS(web, "web/reference.html")
	if err != nil {
		return nil, err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		published, status := upstream.fetch(r)
		if status != http.StatusOK {
			renderReference(w, page, status, unavailableReference(status))
			return
		}
		view, err := readReference(published, r.URL.Query().Get("q"))
		if err != nil {
			renderReference(w, page, http.StatusBadGateway, unavailableReference(http.StatusBadGateway))
			return
		}
		renderReference(w, page, http.StatusOK, view)
	})
	mux.HandleFunc("GET /openapi-source.json", func(w http.ResponseWriter, r *http.Request) {
		published, status := upstream.fetch(r)
		if status != http.StatusOK {
			renderReference(w, page, status, unavailableReference(status))
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("X-Artifact-Digest", published.digest)
		w.Header().Set("Content-Disposition", `attachment; filename="openapi-source.json"`)
		_, _ = w.Write(published.payload)
	})
	mux.HandleFunc("GET /reference.css", func(w http.ResponseWriter, r *http.Request) {
		http.ServeFileFS(w, r, web, "web/reference.css")
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
		mux.ServeHTTP(w, r)
	}), nil
}

func renderReference(w http.ResponseWriter, page *template.Template, status int, view portalReference) {
	var output bytes.Buffer
	if err := page.Execute(&output, view); err != nil {
		http.Error(w, "Reference temporarily unavailable", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_, _ = output.WriteTo(w)
}

func unavailableReference(status int) portalReference {
	switch status {
	case http.StatusUnauthorized:
		return portalReference{Document: reference.Document{Title: "Sign in to CargoPai"}, Notice: "Sign in through your CargoPai partner portal and reopen this reference."}
	case http.StatusNotFound:
		return portalReference{Document: reference.Document{Title: "Reference unavailable"}, Notice: "Contact your CargoPai representative to check your access."}
	default:
		return portalReference{Document: reference.Document{Title: "Reference temporarily unavailable"}, Notice: "Try opening this reference again in a moment."}
	}
}
