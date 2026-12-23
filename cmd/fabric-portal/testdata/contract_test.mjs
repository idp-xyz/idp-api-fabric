import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  addedAndRemoved, barredFrom, bodyRows, changePlace, defaultPair, diffOperation, diffRows, entriesOf, listOperations, noteParts, operationSections,
  placesOf, publishedEntries, documentationFaults, readRoute, standingOf, writeRoute, limitParts, typeRuns, valueFamily,
  fieldPaths, fieldsIn, filterEntries, filterOperations, findOperation, markRuns, historyReached, historyWindow, pageOf, pathsOf,
} from "../web/contract-model.js";

const field = (depth, name, type, extra = {}) => ({ depth, name, type, ...extra });
const body = fields => ({ required: true, contents: [{ media_type: "application/json", fields }] });
const op = (method, path, extra = {}) => ({ method, path, ...extra });

test("the note of a schema is said as limits, and any other note as written", () => {
  assert.deepEqual(noteParts("One of: a, b. Read-only."), { limits: ["枚举值 a | b", "只读"], note: "" });
  assert.deepEqual(noteParts("Always 1. Deprecated."), { limits: ["固定值 1", "已弃用"], note: "" });
  assert.deepEqual(noteParts("Repeats an enclosing schema."), { limits: [], note: "与外层结构相同，不再展开。" });
  assert.deepEqual(noteParts("something else"), { limits: [], note: "something else" });
});

test("a field is keyed by where it is, and the note that closes a cut list is kept apart", () => {
  const { rows, closing } = bodyRows([
    field(0, "", "object"), field(1, "items", "array of object"), field(2, "name", "string", { required: true }),
    field(1, "name", "string"), field(1, "name", "integer"), { depth: 0, note: "Further fields are omitted; see the source bundle." },
  ]);
  assert.deepEqual(rows.map(row => row.key), ["$", "/items", "/items/name", "/name", "/name~1"]);
  assert.deepEqual(rows.map(row => row.parent), ["", "$", "/items", "$", "$"]);
  assert.equal(rows[2].required, true);
  assert.equal(rows[0].required, null);
  assert.equal(closing, "其余字段从略，见契约原文。");
});

test("fields added, changed and removed are told apart, a removed one where it stood", () => {
  const before = bodyRows([field(0, "", "object"), field(1, "a", "string", { required: true }), field(1, "gone", "object"),
    field(2, "inner", "string"), field(1, "z", "string")]).rows;
  const after = bodyRows([field(0, "", "object"), field(1, "a", "integer", { description: "count" }), field(1, "new", "string"),
    field(1, "z", "string")]).rows;
  const rows = diffRows(before, after);
  assert.deepEqual(rows.map(row => [row.key, row.change]), [
    ["$", ""], ["/a", "changed"], ["/gone", "removed"], ["/gone/inner", "removed"], ["/new", "added"], ["/z", ""],
  ]);
  assert.deepEqual(rows[1].differences.map(item => item.label), ["类型", "必填", "说明"]);
  assert.deepEqual(rows[1].differences[0], { label: "类型", before: "string", after: "integer" });
});

test("an operation is compared by its parameters, bodies, answers and what it asks of a caller", () => {
  const before = op("POST", "/v1/a", {
    summary: "A", parameters: [{ name: "q", in: "query", type: "string", required: false }],
    request_body: body([field(0, "", "object"), field(1, "x", "string")]),
    responses: [{ code: "200", contents: [{ media_type: "application/json", fields: [field(0, "", "object")], examples: [{ value: 1 }] }] },
      { code: "404" }],
  });
  assert.equal(diffOperation(before, structuredClone(before)).changed, false);
  const after = structuredClone(before);
  after.parameters[0].required = true;
  after.parameters.push({ name: "h", in: "header", type: "string" });
  after.responses = [{ ...after.responses[0], contents: [{ ...after.responses[0].contents[0], examples: [{ value: 2 }] }] }, { code: "201" }];
  after.credentials = [{ header: "Authorization" }];
  const difference = diffOperation(before, after);
  assert.deepEqual(difference.sections.map(section => [section.id, section.change]), [
    ["param:query", "changed"], ["param:header", "added"], ["body:application/json", ""],
    ["response:200:application/json", "changed"], ["response:201:", "added"], ["response:404:", "removed"],
  ]);
  assert.deepEqual(difference.notes, ["认证要求有变化"]);
  assert.equal(difference.changed, true);
  // Without another side nothing is marked.
  assert.ok(diffOperation(null, after).sections.every(section => !section.change && section.rows.every(row => !row.change)));
  assert.equal(operationSections(null).length, 0);
});

test("operations are marked against the other side, and a breaking change says so", () => {
  const from = [op("GET", "/a"), op("POST", "/b"), op("DELETE", "/c"), op("GET", "/d", { summary: "d" })];
  const to = [op("GET", "/a"), op("POST", "/b"), op("GET", "/d", { summary: "D" }), op("GET", "/e")];
  const comparison = { changes: [{ classification: "BREAKING", code: "REQUEST_SCHEMA_TIGHTENED", pointer: "/paths/~1b/post/requestBody" }] };
  const list = listOperations(from, to, comparison);
  assert.deepEqual(list.map(item => [item.key, item.tag]),
    [["GET /a", ""], ["POST /b", "break"], ["GET /d", "edit"], ["GET /e", "add"], ["DELETE /c", "remove"]]);
  assert.deepEqual(addedAndRemoved(list, comparison).map(item => item.key), ["GET /e", "DELETE /c"]);
  assert.deepEqual(addedAndRemoved(list, { changes: [{ code: "PATH_ADDED", pointer: "/paths/~1e" }] }).map(item => item.key), ["DELETE /c"]);
  assert.ok(listOperations(null, to).every(item => !item.tag));
  assert.deepEqual(changePlace("/paths/~1v1~1a~0b/get/x"), { path: "/v1/a~b", method: "GET" });
  assert.equal(changePlace("/components/schemas"), null);
});

const at = day => "2026-12-" + String(day).padStart(2, "0") + "T00:00:00Z";
const revisions = [1, 2, 3, 4].map(n => ({ revision_id: "r" + n, revision_sequence: n, created_at: at(n * 3) }));
const release = (id, revision_id, day) => ({ release_id: id, revision_id, version: id, prepared_at: at(day), prepared_by: { subject: "x" } });
const releases = [release("1.0.0", "r1", 4), release("1.1.0", "r2", 7)];
const item = (placements = []) => ({ asset: { api_asset_id: "a" }, placements });
const destinations = [
  { kind: "GATEWAY_ROUTE", target_id: "gs", environment: "sandbox", api_asset_id: "a" },
  { kind: "GATEWAY_ROUTE", target_id: "gp", environment: "production", api_asset_id: "a" },
  { kind: "PORTAL", target_id: "ds", environment: "sandbox", audience: "internal" },
];
const placed = (dest, active_release_id, extra = {}) => ({
  kind: dest.startsWith("g") ? "GATEWAY_ROUTE" : "PORTAL", target_id: dest, generation: 1, visibility: "ACTIVE", active_release_id,
  route_summary: "ALL_ACTIVE", ...extra,
});

test("drafts are the revisions no version was prepared from, the newest first, with who and what was checked", () => {
  const activity = [
    { kind: "REVISION_IMPORTED", revision_id: "r4", performed_by: { subject: "y" } },
    { kind: "CHECK_COMPLETED", revision_id: "r1", check_status: "PASS" },
    { kind: "CHECK_COMPLETED", revision_id: "r1", check_status: "FAIL" },
  ];
  const entries = entriesOf(revisions, releases, activity, { status: "WARN" }, "r4");
  assert.deepEqual(entries.map(entry => entry.label), ["草稿 4", "草稿 3", "1.1.0", "1.0.0"]);
  assert.deepEqual([entries[0].by.subject, entries[0].check, entries[3].check, entries[3].sequence], ["y", "WARN", "PASS", 1]);
});

test("the two sides start at what production serves, else the sandbox, else the one before", () => {
  const entries = entriesOf(revisions, releases);
  const pair = placements => defaultPair(entries, item(placements), destinations);
  assert.deepEqual(pair([placed("gp", "1.0.0"), placed("gs", "1.1.0")]), { from: "release:1.0.0", to: "revision:r4" });
  assert.deepEqual(pair([placed("gs", "1.1.0")]), { from: "release:1.1.0", to: "revision:r4" });
  assert.deepEqual(pair([]), { from: "revision:r3", to: "revision:r4" });
  // What production serves is the newest: the one before is compared with.
  const served = entriesOf(revisions.slice(0, 2), releases);
  assert.deepEqual(defaultPair(served, item([placed("gp", "1.1.0")]), destinations), { from: "release:1.0.0", to: "release:1.1.0" });
  // A caller who reads no placements, and an API with one revision.
  assert.deepEqual(defaultPair(entries, { asset: {} }, destinations), { from: "revision:r3", to: "revision:r4" });
  assert.deepEqual(defaultPair(entries.slice(0, 1), item(), destinations), { from: null, to: "revision:r4" });
  assert.deepEqual(defaultPair([], item(), destinations), { from: null, to: null });
});

test("where a version is in effect says blocked and unfinished routes", () => {
  const entries = entriesOf(revisions, releases);
  const version = entries.find(entry => entry.label === "1.1.0");
  const places = placesOf(version, item([
    placed("gs", "1.1.0", { route_summary: "NEEDS_ATTENTION" }), placed("gp", "1.0.0"), placed("ds", "1.1.0", { blocked: true }),
  ]), destinations);
  assert.deepEqual(places.map(place => [place.name, place.state]), [["沙箱网关", "pending"], ["沙箱文档", "blocked"]]);
  assert.equal(placesOf(version, { asset: {} }, destinations), null);
  assert.deepEqual(placesOf(entries[0], item(), destinations), []);
});

test("only a version in effect is the documentation of the API", () => {
  const version = { kind: "version" };
  const live = { name: "沙箱网关", state: "live" };
  assert.equal(standingOf({ kind: "draft" }, []).state, "REVISION");
  assert.equal(standingOf(version, null).state, "UNKNOWN");
  assert.equal(standingOf(version, [live, { name: "生产网关", state: "blocked" }]).state, "EFFECTIVE");
  assert.match(standingOf(version, [live, { name: "生产网关", state: "blocked" }]).text, /在生产网关的发布被访问阻断/);
  assert.equal(standingOf(version, [{ name: "沙箱网关", state: "pending" }]).state, "PREPARED");
  assert.equal(standingOf(version, []).state, "PREPARED");
  assert.match(standingOf(version, [], [{ where: "生产网关", by: "2.0.0" }]).text, /在生产网关被 2\.0\.0 替换/);
  assert.equal(standingOf(version, [], [{ where: "沙箱文档", by: "" }]).state, "WITHDRAWN");
});

test("the route keeps the sides, the operation and the tab, and reads the addresses of before", () => {
  const state = { productID: "p", assetID: "a", from: "release:x", to: "revision:y", op: "GET /v1/a b", tab: "try" };
  const hash = writeRoute(state);
  const params = hash.slice(1).split("/").map(decodeURIComponent).slice(1);
  assert.deepEqual(readRoute(params), state);
  assert.deepEqual(readRoute(["p", "a", "docs"]), { productID: "p", assetID: "a", from: "", to: "", op: "", tab: "" });
  assert.equal(readRoute(["docs"]).assetID, "");
  assert.equal(writeRoute({ productID: "", assetID: "" }), "#contract");
});

test("the limits of fields and parameters are said, and a change of one marks its row", () => {
  const schema = (limits, type = "string") => bodyRows([field(0, "", "object"), field(1, "a", type, { limits })]).rows;
  const all = { format: "x", min_length: 1, max_length: 9, pattern: "<b>", minimum: 0, exclusive_maximum: 5, multiple_of: 2, min_items: 1,
    max_items: 3, unique_items: true, default: "", items: { format: "uuid", enum: ["p", "q"], minimum: 1, default: "p" } };
  assert.deepEqual(schema(all)[1].limits, ["最短 1", "最长 9", "正则 <b>", "≥ 0", "< 5", "2 的倍数", "至少 1 项", "至多 3 项", "元素不重复",
    '默认值 ""', "元素：格式 uuid", "元素：枚举值 p | q", "元素：≥ 1", "元素：默认值 p"]);
  for (const [before, after] of [[{ max_length: 4 }, { max_length: 5 }], [undefined, { pattern: "x" }], [{ items: { max_length: 1 } }, undefined],
    [{ pattern: "a…", digest: "1" }, { pattern: "a…", digest: "2" }], [{ items: { digest: "1" } }, { items: { digest: "2" } }]]) {
    const row = diffRows(schema(before), schema(after))[1];
    assert.equal(row.change, "changed", JSON.stringify([before, after]));
    assert.deepEqual(row.differences.map(item => item.label), ["限制"]);
  }
  assert.equal(diffRows(schema({ max_length: 4, digest: "1" }), schema({ max_length: 4, digest: "1" }))[1].change, "");
  const parameter = limits => operationSections(op("GET", "/a", { parameters: [{ name: "n", in: "query", type: "integer", minimum: 3, maximum: 8, limits }] }))[0].rows[0];
  assert.deepEqual(parameter({ exclusive_minimum: 3 }).limits, ["≤ 8", "> 3"]);
  assert.deepEqual(parameter(undefined).limits, ["≥ 3", "≤ 8"]);
});

test("a block of one release is said of the version, where it is not in effect too", () => {
  const entries = entriesOf(revisions, releases);
  const version = entries.find(entry => entry.label === "1.0.0");
  const shown = item([placed("gs", "1.1.0"), placed("ds", "1.1.0")]);
  shown.blocks = [{ target_id: "gs", release_id: version.releaseID }];
  const barred = barredFrom(version, shown, destinations, []);
  assert.deepEqual(barred.map(place => place.name), ["沙箱网关"]);
  assert.match(standingOf(version, [], [], barred).text, /这个版本在沙箱网关已停止提交/);
  assert.match(standingOf(version, [], [{ where: "沙箱网关", by: "1.1.0" }], barred).text, /这个版本在沙箱网关已停止提交/);
  assert.deepEqual(barredFrom(entries.find(entry => entry.label === "1.1.0"), shown, destinations, []), []);
});

test("drafts and versions are filtered by kind, name and time, and paged", () => {
  const entries = [
    { kind: "draft", label: "草稿 12", at: "2026-12-10T08:00:00Z" },
    { kind: "version", label: "2.1.0", at: "2026-12-01T08:00:00Z" },
    { kind: "version", label: "1.0.0", at: "2026-11-01T08:00:00Z" },
  ];
  assert.deepEqual(filterEntries(entries, { kind: "version" }).map(entry => entry.label), ["2.1.0", "1.0.0"]);
  assert.deepEqual(filterEntries(entries, { text: " 12 " }).map(entry => entry.label), ["草稿 12"]);
  assert.deepEqual(filterEntries(entries, { since: new Date("2026-12-01T08:00:00Z"), before: new Date("2026-12-10T08:00:00Z") })
    .map(entry => entry.label), ["2.1.0"]);
  assert.deepEqual(pageOf([1, 2, 3, 4, 5], 1, 2), { index: 1, items: [3, 4] });
  assert.deepEqual(pageOf([1, 2, 3], 9, 2), { index: 1, items: [3] });
  assert.deepEqual(pageOf([], 3, 2), { index: 0, items: [] });
});

test("operations are filtered and, when many, grouped by resource under the common path", () => {
  const item = (path, tag = "") => ({ key: "GET " + path, tag, operation: op("GET", path, { summary: "读" }) });
  const list = [item("/p/wanb/v1/whoami"), item("/p/wanb/v1/parcels", "add"), item("/p/wanb/v1/parcels/{id}", "edit")];
  assert.equal(filterOperations(list, "changed").length, 2);
  assert.equal(filterOperations(list, "add", "PARCELS").length, 1);
  assert.equal(filterOperations(list, "", "get").length, 3);
  const short = pathsOf(list);
  assert.equal(short.prefix, "/p/wanb/v1");
  assert.equal(short.grouped, false);
  assert.deepEqual(short.rows.map(row => row.path), ["/whoami", "/parcels", "/parcels/{id}"]);
  const many = pathsOf(Array.from({ length: 30 }, (_, i) => item("/v1/" + (i % 3 ? "orders" : "labels") + "/x" + i)));
  assert.equal(many.grouped, true);
  assert.deepEqual([...new Set(many.rows.map(row => row.group))], ["labels", "orders"]);
  assert.equal(pathsOf([item("/a")]).rows[0].path, "/a");
});

test("a page of the publication history is found from the generation, and a search stops where it says", () => {
  assert.deepEqual(historyWindow(34, 0, 10), { after: 24, size: 10 });
  assert.deepEqual(historyWindow(34, 3, 10), { after: 0, size: 4 });
  const read = [{ occurred_at: "2026-12-01T00:00:00Z" }];
  assert.equal(historyReached(read, 500, new Date("2026-12-02T00:00:00Z"), 500, 600), true);
  assert.equal(historyReached(read, 500, new Date("2026-11-01T00:00:00Z"), 500, 600), false);
  assert.equal(historyReached(read, 100, null, 500, 600), true);
  assert.equal(historyReached(read, 0, null, 500, 34), true);
});

test("a type is cut into runs of its families that join to the same words", () => {
  const cases = {
    string: [["string", "string"]],
    integer: [["number", "integer"]],
    "string (uuid)": [["string", "string"], ["mut", " (uuid)"]],
    "array of object": [["word", "array of object"]],
    "string | null": [["string", "string"], ["mut", " | "], ["word", "null"]],
    "one of": [["", "one of"]],
    any: [["", "any"]],
    constructor: [["", "constructor"]],
  };
  for (const [words, runs] of Object.entries(cases)) {
    assert.deepEqual(typeRuns(words), runs);
    assert.equal(typeRuns(words).map(run => run[1]).join(""), words);
  }
  assert.deepEqual(typeRuns(""), []);
});

test("a limit is taken apart into its name and its values", () => {
  assert.deepEqual(limitParts("枚举值 a | b"), { label: "枚举值", values: ["a", "b"], after: "" });
  assert.deepEqual(limitParts("元素：默认值 x y"), { label: "元素：默认值", values: ["x y"], after: "" });
  assert.deepEqual(limitParts("≥ 0"), { label: "≥", values: ["0"], after: "" });
  assert.deepEqual(limitParts("至少 1 项"), { label: "至少", values: ["1"], after: "项" });
  assert.deepEqual(limitParts("元素：5 的倍数"), { label: "元素", values: ["5"], after: "的倍数" });
  assert.deepEqual(limitParts("5 的倍数"), { label: "", values: ["5"], after: "的倍数" });
  assert.deepEqual(limitParts("只读"), { label: "只读", values: [], after: "" });
  assert.equal(valueFamily("枚举值", "200", "string"), "string");
  assert.equal(valueFamily("元素：枚举值", "1", "array of string"), "string");
  assert.equal(valueFamily("默认值", "20", "integer"), "number");
  assert.equal(valueFamily("默认值", "false", "boolean"), "word");
  assert.equal(valueFamily("最短", "3", "string"), "number");
  assert.equal(valueFamily("正则", "1", ""), "string");
});

test("a reader is shown what is in effect at a documentation destination, and why one hands out nothing", () => {
  const destinations = [
    { kind: "PORTAL", target_id: "s", environment: "sandbox", audience: "internal" },
    { kind: "PORTAL", target_id: "p", environment: "production", audience: "internal" },
    { kind: "PORTAL", target_id: "x", environment: "production", audience: "partner" },
    { kind: "GATEWAY_ROUTE", target_id: "g", environment: "production", api_asset_id: "a" },
  ];
  const slot = (target_id, release, extra = {}) => ({ kind: target_id === "g" ? "GATEWAY_ROUTE" : "PORTAL", target_id,
    active_release_id: release, visibility: "ACTIVE", generation: 1, blocked: false, ...extra });
  const entries = [1, 2, 3].map(n => ({ key: "release:r" + n, releaseID: "r" + n, label: "1." + n }));
  const item = placements => ({ asset: { api_asset_id: "a" }, placements });
  // One version in two environments is one entry, read from production; what
  // only a gateway or a partner portal serves is no documentation to read.
  assert.deepEqual(publishedEntries(entries, item([slot("s", "r2"), slot("p", "r2"), slot("x", "r1"), slot("g", "r3")]), destinations)
    .map(entry => [entry.label, entry.slot]), [["1.2", "p"]]);
  const stopped = item([slot("s", "r1", { visibility: "WITHDRAWN" }), slot("p", "r2", { blocked: true })]);
  assert.deepEqual(publishedEntries(entries, stopped, destinations), []);
  assert.deepEqual(documentationFaults(entries, stopped, destinations),
    ["沙箱文档：已撤下。", "生产文档：版本 1.2 的访问已阻断。"]);
  const removed = destinations.map(dest => dest.target_id === "s" ? { ...dest, disabled: true } : dest);
  assert.deepEqual(documentationFaults(entries, item([slot("s", "r1")]), removed), ["沙箱文档：受众已停用，没人能打开。"]);
  assert.deepEqual(publishedEntries(entries, { asset: { api_asset_id: "a" } }, destinations), []);
});

test("a field stands where the search index says it does", async () => {
  const cases = JSON.parse(await readFile(new URL("field_paths.json", import.meta.url), "utf8"));
  for (const { name, fields, paths } of cases) assert.deepEqual(fieldPaths(fields), paths, name);
});

test("an operation is found by its fields too, and says which", () => {
  const operation = {
    method: "POST", path: "/v1/shipments", summary: "创建运单", operation_id: "createShipment",
    parameters: [{ name: "X-Tenant", in: "header", type: "string", description: "租户" }],
    request_body: { contents: [{ media_type: "application/json", fields: [
      { depth: 0, type: "object" }, { depth: 1, name: "receiver", type: "object", description: "收件人" },
      { depth: 2, name: "name", type: "string", description: "收件人姓名" },
    ] }] },
    responses: [{ code: "201", contents: [{ media_type: "application/json", fields: [
      { depth: 0, type: "array of object" }, { depth: 1, name: "sku", type: "string", description: "货号 100%_" },
    ] }] }],
  };
  const why = text => findOperation(operation, text)?.map(field => field.at + "/" + field.path) ?? null;
  assert.deepEqual(why(""), []);
  assert.deepEqual(why("post 运单"), []);
  assert.deepEqual(why("createshipment"), []);
  assert.deepEqual(why("receiver.NAME"), ["body/receiver.name"]);
  assert.deepEqual(why("x-tenant"), ["header/X-Tenant"]);
  assert.deepEqual(why("运单 货号 %_"), ["201/[].sku"]);
  assert.deepEqual(why("姓名 sku"), ["201/[].sku", "body/receiver.name"]);
  assert.equal(why("运单 不存在"), null);
  assert.equal(why("rece_ver"), null);
  assert.equal(fieldsIn(operation).find(field => field.path === "receiver.name").section, "body:application/json");
});

test("the words sought are marked where they stand", () => {
  assert.deepEqual(markRuns("Receiver.name", ["receiver", "am"]), [[true, "Receiver"], [false, ".n"], [true, "am"], [false, "e"]]);
  assert.deepEqual(markRuns("abc", []), [[false, "abc"]]);
});

test("the address keeps the field a search led to", () => {
  const state = { productID: "p", assetID: "a", from: "", to: "release:1", op: "POST /v1/x", at: "body/receiver.name", tab: "" };
  const hash = writeRoute(state);
  assert.deepEqual(readRoute(hash.slice(1).split("/").map(decodeURIComponent).slice(1)), state);
});
