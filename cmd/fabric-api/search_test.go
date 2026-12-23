package main

import (
	"fmt"
	"net/http"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// searchContract is a shipments contract whose receiver has the fields given.
func searchContract(version, summary string, fields ...string) string {
	properties := ""
	for _, field := range fields {
		name, description, _ := strings.Cut(field, "=")
		properties += fmt.Sprintf("                    %s: {type: string, description: %q}\n", name, description)
	}
	return `openapi: 3.1.2
info: {title: Shipments, version: ` + version + `}
security: [{token: []}]
paths:
  /v1/shipments:
    post:
      operationId: createShipment
      summary: ` + summary + `
      tags: [waybill]
      parameters:
        - {in: header, name: X-Tenant, description: "租户 100%_\\ 标识", schema: {type: string}}
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                receiver:
                  type: object
                  properties:
` + properties + `      responses:
        "201":
          description: created
          content:
            application/json:
              schema:
                type: object
                properties:
                  items: {type: array, items: {type: object, properties: {sku: {type: string, description: 货号}}}}
components:
  securitySchemes:
    token: {type: http, scheme: bearer}
`
}

type searchWorld struct {
	*releaseFixture
	other, production, sandbox, partnerless string
}

// search is what a search answers the subject, nil unless it is answered.
func (w *searchWorld) search(subject, query string, extra ...string) answer {
	w.t.Helper()
	target := "/v1/products/" + w.product + "/contract-search?q=" + url.QueryEscape(query) + strings.Join(extra, "")
	return w.call(http.MethodGet, target, subject, "")
}

// said is each hit as the source it was found in.
func (w *searchWorld) said(subject, query string) []string {
	w.t.Helper()
	got := w.search(subject, query)
	w.require(got, http.StatusOK, "")
	said := []string{}
	for _, hit := range objects(got.body["items"]) {
		from := ""
		if release, ok := hit["release"].(map[string]any); ok {
			var environments []string
			for _, destination := range objects(release["destinations"]) {
				environments = append(environments, destination["environment"].(string))
			}
			slices.Sort(environments)
			from = release["version"].(string) + " " + strings.Join(environments, "+")
		} else {
			from = fmt.Sprintf("draft %v", hit["revision"].(map[string]any)["revision_sequence"])
		}
		said = append(said, hit["asset"].(map[string]any)["asset_key"].(string)+" "+from)
	}
	return said
}

// searchFor is an asset with 收件人 in production (1.0.0), a sandbox release
// that adds a phone (1.1.0) and a draft that adds a postcode, and somebody of
// every role.
func searchFor(t *testing.T) *searchWorld {
	t.Helper()
	s := publicationFor(t)
	w := &searchWorld{releaseFixture: s}
	operations := s.createWorkspace(s.product, "owner", "operations")
	s.join(s.product, operations, "owner", "maintainer", "workspace_maintainer")
	s.join(s.product, operations, "owner", "ops-author", "internal_author")
	for subject, role := range map[string]string{"reader": "internal_reader", "maintain-only": "workspace_maintainer"} {
		s.join(s.product, s.workspace, "owner", subject, role)
	}
	s.join(s.product, operations, "owner", "ops-reader", "internal_reader")
	for subject, role := range map[string][2]string{
		"security": {"security_admin", "owner"}, "sec-reviewer": {"security_reviewer", "owner"}, "auditor": {"internal_auditor", "platform-admin"},
	} {
		s.require(s.securityRole(subject, role[0], role[1]), http.StatusCreated, "")
	}

	w.sandbox, _ = s.target(internalSandbox, "sandbox")
	w.production, _ = s.target([2]string{"internal", "production"}, "production")

	_, _, first := s.released(searchContract("v1", "创建运单", "name=收件人姓名"), "", "1.0.0")
	s.require(s.change(assetSlot(w.production, s.asset), "publisher", "ACTIVATE", 0, first, "", "production"), http.StatusOK, "")
	_, _, second := s.released(searchContract("v2", "创建运单", "name=收件人姓名", "phone=收件人电话"), "", "1.1.0")
	s.require(s.change(assetSlot(w.sandbox, s.asset), "publisher", "ACTIVATE", 0, second, "", "sandbox"), http.StatusOK, "")
	s.require(s.call(http.MethodPost, s.revisions, "author", uploadRevision("openapi.yaml",
		searchContract("v3", "创建运单", "name=收件人姓名", "phone=收件人电话", "postcode=收件人邮编"))), http.StatusCreated, "")
	return w
}

func TestSearchFindsWhatTheCallerReadsAndNothingElse(t *testing.T) {
	w := searchFor(t)
	asset := w.call(http.MethodGet, w.asset, "owner", "").body["asset_key"].(string)

	production, sandbox, draft := []string{asset + " 1.0.0 production"}, []string{asset + " 1.1.0 sandbox"}, []string{asset + " draft 3"}
	nothing := []string{}
	cases := []struct {
		subject                       string
		name, phone, postcode, header []string
	}{
		// The copy of production comes before the sandbox's and the draft's; a
		// field only a later one has is found there.
		{"owner", production, sandbox, draft, production},
		{"author", production, sandbox, draft, production},
		{"publisher", production, sandbox, draft, production},
		// A reader of published documents reads no draft.
		{"reader", production, sandbox, nothing, production},
		// Somebody of another workspace reads nothing of this asset.
		{"ops-author", nothing, nothing, nothing, nothing},
		{"ops-reader", nothing, nothing, nothing, nothing},
		// A maintainer of the workspace reads revisions.
		{"maintain-only", production, sandbox, draft, production},
		// A security role lists the assets and downloads no artifact.
		{"security", nothing, nothing, nothing, nothing},
	}
	for _, c := range cases {
		for query, want := range map[string][]string{"receiver.name": c.name, "收件人电话": c.phone, "邮编": c.postcode, "x-tenant": c.header} {
			if got := w.said(c.subject, query); !reflect.DeepEqual(got, want) {
				t.Errorf("%s, %q: found %v, want %v", c.subject, query, got, want)
			}
		}
	}

	// A refusal is that of the list of assets, and is recorded.
	for subject, want := range map[string]int{"auditor": http.StatusForbidden, "platform-admin": http.StatusForbidden, "stranger": http.StatusNotFound} {
		listing := w.call(http.MethodGet, "/v1/products/"+w.product+"/assets", subject, "")
		before := len(w.audit())
		got := w.search(subject, "name")
		if got.status != want || got.status != listing.status || got.code() != listing.code() {
			t.Errorf("%s: searching answers %d %v, listing %d %v", subject, got.status, got.body, listing.status, listing.body)
		}
		if len(w.audit()) != before+1 {
			t.Errorf("%s: the refusal left %d records", subject, len(w.audit())-before)
		}
	}
}

func TestSearchSaysWhereAndWhyItMatched(t *testing.T) {
	w := searchFor(t)
	got := w.search("owner", "运单 收件人姓名 sku")
	w.require(got, http.StatusOK, "")
	items := objects(got.body["items"])
	if len(items) != 1 || got.body["indexing"] != false || got.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("got %v", got.body)
	}
	hit := items[0]
	if hit["method"] != "POST" || hit["path"] != "/v1/shipments" || hit["operation_id"] != "createShipment" || hit["summary"] != "创建运单" {
		t.Errorf("the operation is %v", hit)
	}
	want := []map[string]any{
		{"in": "operation", "part": "summary", "text": "创建运单"},
		{"in": "response", "status": "201", "field": "items[].sku", "description": "货号"},
		{"in": "body", "field": "receiver.name", "description": "收件人姓名"},
	}
	if matched := objects(hit["matched"]); !reflect.DeepEqual(matched, want) {
		t.Errorf("matched %v, want %v", matched, want)
	}

	// Every word has to be of one operation; characters have no meaning.
	for query, found := range map[string]int{
		"CREATEshipment": 1, "post /v1/shipments": 1, "waybill": 1, "100%_\\": 1, "%": 1, "_": 1, `\`: 1,
		"运单 不存在": 0, "100%x": 0, "rece_ver": 0, "%name": 0, "get": 0,
	} {
		if got := w.said("owner", query); len(got) != found {
			t.Errorf("%q: found %v, want %d", query, got, found)
		}
	}
	for query, status := range map[string]int{"": http.StatusBadRequest, "   ": http.StatusUnprocessableEntity,
		strings.Repeat("a", 121): http.StatusBadRequest, "a\x00": http.StatusUnprocessableEntity} {
		if got := w.search("owner", query); got.status != status {
			t.Errorf("%q: got %d %v, want %d", query, got.status, got.body, status)
		}
	}
	for _, limit := range []string{"0", "51"} {
		if got := w.search("owner", "name", "&limit="+limit); got.status != http.StatusBadRequest {
			t.Errorf("limit %s: got %d", limit, got.status)
		}
	}
}

func TestSearchLeavesOutWhatIsBlockedWithdrawnOrNotServed(t *testing.T) {
	w := searchFor(t)
	asset := w.call(http.MethodGet, w.asset, "owner", "").body["asset_key"].(string)
	nothing := []string{}

	w.require(w.change(assetSlot(w.production, w.asset), "publisher", "WITHDRAW", 1, "", "off", "withdraw"), http.StatusOK, "")
	if got := w.said("reader", "receiver.name"); !reflect.DeepEqual(got, []string{asset + " 1.1.0 sandbox"}) {
		t.Errorf("withdrawn from production: %v", got)
	}

	block := w.call(http.MethodPost, w.sandbox+"/access-blocks", "security", jsonBody(map[string]string{
		"api_asset_id": last(w.asset), "reason": "incident",
	}))
	w.require(block, http.StatusCreated, "")
	if got := w.said("reader", "receiver.name"); !reflect.DeepEqual(got, nothing) {
		t.Errorf("blocked: the reader finds %v", got)
	}
	if got := w.said("owner", "receiver.name"); !reflect.DeepEqual(got, []string{asset + " draft 3"}) {
		t.Errorf("blocked: the owner finds %v", got)
	}

	// A retired asset is not searched.
	if _, err := w.owner.Exec(t.Context(), `UPDATE apicatalog.api_asset SET lifecycle = 'RETIRED', aggregate_version = aggregate_version + 1`); err != nil {
		t.Fatal(err)
	}
	if got := w.said("owner", "receiver.name"); !reflect.DeepEqual(got, nothing) {
		t.Errorf("retired: %v", got)
	}
}

func TestSearchIndexesEarlierRevisionsWhenItReadsThem(t *testing.T) {
	w := searchFor(t)
	if _, err := w.owner.Exec(t.Context(), `DELETE FROM contractregistry.search_revision`); err != nil {
		t.Fatal(err)
	}
	// Only what the caller reads is indexed: two releases for a reader.
	if got := w.said("reader", "receiver.name"); len(got) != 1 {
		t.Fatalf("found %v", got)
	}
	if got := w.count("contractregistry.search_revision"); got != 2 {
		t.Errorf("indexed %d revisions, want the two the reader may read", got)
	}
	if got := w.said("owner", "邮编"); len(got) != 1 {
		t.Fatalf("found %v", got)
	}
	if got := w.count("contractregistry.search_revision"); got != 3 {
		t.Errorf("indexed %d revisions, want 3", got)
	}

	// A contract the index cannot keep as written still imports, and is found.
	w.require(w.call(http.MethodPost, w.revisions, "author", uploadRevision("openapi.yaml",
		searchContract("v4", `"nul\0byte"`, "extra=x"))), http.StatusCreated, "")
	if got := w.said("owner", "nulbyte"); len(got) != 1 {
		t.Errorf("a NUL in a summary: %v", got)
	}
}

func TestSearchFindsChannelsAndMessagesOfAnEventContract(t *testing.T) {
	s := publicationFor(t)
	w := &searchWorld{releaseFixture: s}
	revisions := s.revisionAsset(s.product, s.workspace, "maintainer", "events", "EVENT")
	s.require(s.call(http.MethodPost, revisions, "author", uploadRevision("asyncapi.yaml", `asyncapi: 3.1.0
info: {title: Events, version: v1}
channels:
  moved:
    address: parcel.moved
    messages:
      ParcelMoved: {name: ParcelMoved, summary: 包裹移动, payload: {type: object}}
  quiet:
    address: parcel.quiet
operations:
  onMoved: {action: receive, summary: 收包裹事件, channel: {$ref: "#/channels/moved"}}
`)), http.StatusCreated, "")
	for query, want := range map[string]string{"parcelmoved": "RECEIVE parcel.moved", "包裹移动": "RECEIVE parcel.moved", "quiet": "CHANNEL parcel.quiet"} {
		got := w.search("author", query)
		s.require(got, http.StatusOK, "")
		items := objects(got.body["items"])
		if len(items) != 1 || items[0]["method"].(string)+" "+items[0]["path"].(string) != want {
			t.Errorf("%q: got %v, want %s", query, got.body, want)
		}
	}
}

// A target whose audience configuration is removed serves nothing, and so
// does a product that is suspended.
func TestSearchLeavesOutWhatNoTargetServes(t *testing.T) {
	w := searchFor(t)
	asset := w.call(http.MethodGet, w.asset, "owner", "").body["asset_key"].(string)
	configs := "/v1/products/" + w.product + "/audience-configs"
	for _, config := range objects(w.call(http.MethodGet, configs, "owner", "").body["items"]) {
		if config["environment"] == "production" {
			w.require(w.call(http.MethodDelete, configs+"/"+config["audience_config_id"].(string), "owner", ""), http.StatusNoContent, "")
		}
	}
	if got := w.said("reader", "receiver.name"); !reflect.DeepEqual(got, []string{asset + " 1.1.0 sandbox"}) {
		t.Errorf("audience removed: %v", got)
	}
	if _, err := w.owner.Exec(t.Context(), `UPDATE productgovernance.product SET status = 'SUSPENDED'`); err != nil {
		t.Fatal(err)
	}
	if got := w.said("reader", "receiver.name"); !reflect.DeepEqual(got, []string{}) {
		t.Errorf("suspended: the reader finds %v", got)
	}
	if got := w.said("owner", "receiver.name"); !reflect.DeepEqual(got, []string{asset + " draft 3"}) {
		t.Errorf("suspended: the owner finds %v", got)
	}
}
