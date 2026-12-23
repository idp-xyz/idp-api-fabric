package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
)

// The operator says where the gateway's operations console shows the calls of
// a pool or of an API (ADR-0014 §6). The portal only links to it: it reads
// nothing there, and the console signs its readers in itself.
const (
	consoleLinksVariable = "IDP_FABRIC_PORTAL_CONSOLE_LINKS"
	maxConsoleLinks      = 256
	consoleLinksPath     = "/console-links.json"
)

type consoleLink struct {
	GatewayPool string `json:"gateway_pool,omitempty"`
	APIAssetID  string `json:"api_asset_id,omitempty"`
	URL         string `json:"url"`
}

func parseConsoleLinks(config string) ([]consoleLink, error) {
	if strings.TrimSpace(config) == "" {
		return []consoleLink{}, nil
	}
	decoder := json.NewDecoder(strings.NewReader(config))
	decoder.DisallowUnknownFields()
	var links []consoleLink
	if err := decoder.Decode(&links); err != nil || decoder.More() || links == nil {
		return nil, errors.New(consoleLinksVariable + " must be a JSON array of {gateway_pool or api_asset_id, url}")
	}
	if len(links) > maxConsoleLinks {
		return nil, fmt.Errorf("%s lists more than %d links", consoleLinksVariable, maxConsoleLinks)
	}
	seen := map[consoleLink]bool{}
	for i, link := range links {
		key := consoleLink{GatewayPool: link.GatewayPool, APIAssetID: link.APIAssetID}
		if (link.GatewayPool == "") == (link.APIAssetID == "") || seen[key] {
			return nil, fmt.Errorf("%s: link %d needs one gateway_pool or api_asset_id of its own", consoleLinksVariable, i+1)
		}
		seen[key] = true
		address, err := url.Parse(link.URL)
		if err != nil || address.Hostname() == "" || address.User != nil ||
			address.Scheme != "https" && (address.Scheme != "http" || !loopback(address.Hostname())) {
			return nil, fmt.Errorf("%s: link %d needs an https address without credentials (http only to this machine)", consoleLinksVariable, i+1)
		}
	}
	return links, nil
}

func loopback(host string) bool {
	ip := net.ParseIP(host)
	return host == "localhost" || ip != nil && ip.IsLoopback()
}

// serveConsoleLinks answers the list of links in front of the portal.
func serveConsoleLinks(links []consoleLink, portal http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != consoleLinksPath || r.Method != http.MethodGet {
			portal.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		_ = json.NewEncoder(w).Encode(links)
	})
}
