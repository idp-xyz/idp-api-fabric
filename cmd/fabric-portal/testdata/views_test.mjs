// What the map, the activity and the permission views decide without a page.
// Run by TestPortalViewLogic, or: node --test cmd/fabric-portal/testdata/views_test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { activityWords, canGoBack, dayLabel, mergeActivity, peopleOf } from "../web/activity-model.js";
import { mapGraph, mapLimit, related, takers } from "../web/map-model.js";
import { columnsOf, filterPeople, headcount, matches, poolOf, productRules, rowsOf } from "../web/people-model.js";

const at = (id, occurred_at, extra = {}) => ({ activity_id: id, occurred_at, ...extra });
const ids = items => items.map(item => item.activity_id);
const stream = (more, ...items) => ({ more, items });

test("nothing is shown that an unread item of another product could come before", () => {
  const a = stream(true, at("a3", "2026-12-20T00:00:00Z"), at("a2", "2026-12-18T00:00:00Z"));
  const b = stream(true, at("b3", "2026-12-21T00:00:00Z"), at("b2", "2026-12-10T00:00:00Z"));
  const merged = mergeActivity([a, b]);
  assert.deepEqual(ids(merged.items), ["b3", "a3", "a2"]);
  assert.deepEqual(merged.next, [0]);
  assert.equal(merged.held, 1);
});

test("a stream read to its end holds nothing back", () => {
  const merged = mergeActivity([stream(false, at("a", "2026-12-01T00:00:00Z")), stream(true, at("b", "2026-12-21T00:00:00Z"))]);
  assert.deepEqual(ids(merged.items), ["b"]);
  assert.deepEqual(merged.next, [1]);
  const done = mergeActivity([stream(false, at("a", "2026-12-01T00:00:00Z")), stream(false, at("b", "2026-12-21T00:00:00Z"))]);
  assert.deepEqual(ids(done.items), ["b", "a"]);
  assert.deepEqual([done.next, done.held], [[], 0]);
});

test("a stream with more and nothing read yet holds everything, and is read next", () => {
  const merged = mergeActivity([stream(true), stream(true, at("b", "2026-12-21T00:00:00Z"))]);
  assert.deepEqual([ids(merged.items), merged.next, merged.held], [[], [0], 1]);
});

test("reading page after page never puts an item above one already shown", () => {
  const day = n => "2026-12-" + String(n).padStart(2, "0") + "T00:00:00Z";
  const source = [[20, 19, 11, 10, 9, 2], [18, 17, 16, 15, 3], [21, 1]].map((days, s) => days.map(n => at(s + "-" + n, day(n))));
  const streams = source.map(all => ({ all, items: all.slice(0, 2), more: all.length > 2 }));
  let shown = [];
  for (let round = 0; round < 20; round++) {
    const merged = mergeActivity(streams);
    assert.deepEqual(ids(merged.items).slice(0, shown.length), shown);
    shown = ids(merged.items);
    if (!merged.next.length) break;
    for (const index of merged.next) {
      const one = streams[index];
      one.items = one.all.slice(0, one.items.length + 2);
      one.more = one.items.length < one.all.length;
    }
  }
  assert.equal(shown.length, source.flat().length);
});

test("entries read plain sentences", () => {
  const change = { kind: "PUBLICATION_CHANGED", action: "ACTIVATE", version: "1.4.0", destination: { kind: "GATEWAY_ROUTE", environment: "sandbox" } };
  assert.equal(activityWords(change).text, "把 1.4.0 发到沙箱网关");
  assert.equal(activityWords({ ...change, previous_version: "1.3.0", reason: "新接口" }).text, "把 1.4.0 发到沙箱网关，替换 1.3.0，原因：新接口");
  assert.equal(activityWords({ ...change, action: "WITHDRAW" }, "生产文档").text, "从生产文档撤下了 1.4.0");
  assert.deepEqual(activityWords({ kind: "CHECK_COMPLETED", check_status: "FAIL", revision_sequence: 3 }),
    { icon: "alert", text: "草稿 3 检查没通过", bad: true });
  assert.equal(activityWords({ kind: "REVISION_IMPORTED", revision_sequence: 4 }).text, "导入了草稿 4");
  assert.ok(activityWords({ ...change, kind: "ROUTE_FAILED", route_operation_id: "quote" }).bad);
});

test("only the newest change of a destination that is still in effect is gone back from", () => {
  const entry = (id, extra) => ({
    activity_id: id, kind: "PUBLICATION_CHANGED", action: "ACTIVATE", api_asset_id: "a", release_id: "r2", version: "2",
    previous_version: "1", destination: { target_id: "t" }, ...extra,
  });
  const items = [entry("new"), entry("old")];
  assert.ok(canGoBack(items[0], items, "r2"));
  assert.ok(!canGoBack(items[1], items, "r2"));
  assert.ok(!canGoBack(items[0], items, "r3"));
  for (const extra of [{ action: "WITHDRAW" }, { previous_version: undefined }, { previous_version: "2" }]) {
    const one = entry("x", extra);
    assert.ok(!canGoBack(one, [one], "r2"));
  }
});

test("people and days are named from what was read", () => {
  const person = { issuer: "i", subject: "lin" };
  assert.deepEqual(peopleOf([{ performed_by: person }, { performed_by: person }, {}]), [["i\nlin", "lin"]]);
  const now = new Date(2026, 11, 22, 12);
  assert.equal(dayLabel(new Date(2026, 11, 22, 1), now), "今天");
  assert.equal(dayLabel(new Date(2026, 11, 21, 23), now), "昨天");
  assert.equal(dayLabel(new Date(2026, 11, 18), now), "12 月 18 日");
  assert.equal(dayLabel(new Date(2025, 11, 18), now), "2025 年 12 月 18 日");
});

const releases = [3, 2, 1].map(n => ({ release_id: "r" + n, version: n + ".0.0", revision_id: "v" + n, prepared_at: "2026-12-0" + n + "T00:00:00Z" }));
const destinations = [
  { kind: "GATEWAY_ROUTE", target_id: "g1", environment: "sandbox", api_asset_id: "a" },
  { kind: "GATEWAY_ROUTE", target_id: "g2", environment: "sandbox", api_asset_id: "b" },
  { kind: "PORTAL", target_id: "p", environment: "sandbox", audience: "internal" },
];
const item = (id, extra = {}) => ({
  asset: { api_asset_id: id, workspace_id: "w", display_name: id, asset_key: id, domain_key: "d", origin: "EXTERNAL_PROVIDER" },
  releases, release_count: 3, placements: [], ...extra,
});
const place = (dest, release, extra = {}) => ({
  kind: dest.kind, target_id: dest.target_id, visibility: "ACTIVE", active_release_id: release, version: release[1] + ".0.0", ...extra,
});

test("the map shows the latest versions and every served one, and joins the gateways of an environment", () => {
  const items = [
    item("a", { placements: [place(destinations[0], "r1", { routes: [], route_summary: "NEEDS_ATTENTION" })] }),
    item("b", { placements: [place(destinations[1], "r3", { routes: [], route_summary: "ALL_ACTIVE" })] }),
  ];
  const graph = mapGraph({ items, destinations });
  const [team] = graph.teams;
  assert.equal(team.name, "工作区（名称读不到）");
  assert.equal(mapGraph({ items: items.map(one => ({ ...one, workspace_name: "工程组" })), destinations }).teams[0].name, "工程组");
  assert.deepEqual(team.apis.map(api => api.id), ["a", "b"]);
  assert.deepEqual(team.apis[0].versions.map(version => version.releaseID), ["r3", "r2", "r1"]);
  assert.deepEqual(team.apis[1].versions.map(version => version.releaseID), ["r3", "r2"]);
  assert.equal(team.apis[1].hidden, 1);
  assert.deepEqual(graph.destinations.map(column => [column.name, column.apis, column.bad]), [["沙箱网关", 2, 1], ["沙箱文档", 0, 0]]);
  assert.ok(graph.edges.some(edge => edge[0] === "v:a:r1" && edge[1] === "d:g:sandbox" && edge[2]));
  const open = mapGraph({ items, destinations }, { open: new Set(["b"]) });
  assert.equal(open.teams[0].apis[1].versions.length, 3);
});

test("a node leads only to what is above and below it", () => {
  const edges = [["t", "a"], ["t", "b"], ["a", "v1"], ["b", "v2"], ["v1", "d"], ["v2", "d"], ["v1", "e"]];
  assert.deepEqual([...related(edges, "a")].sort(), ["a", "d", "e", "t", "v1"]);
  assert.deepEqual([...related(edges, "d")].sort(), ["a", "b", "d", "t", "v1", "v2"]);
  assert.deepEqual([...related(edges, "v2")].sort(), ["b", "d", "t", "v2"]);
});

test("many APIs: those with something to see come first, and a search finds any", () => {
  const items = Array.from({ length: 40 }, (_, n) => item("api-" + String(n).padStart(2, "0")));
  items[33].asset.overview = { latest_revision: { revision_id: "v9", revision_sequence: 9 }, latest_check: { status: "FAIL" } };
  const graph = mapGraph({ items, destinations });
  assert.equal(graph.shown, mapLimit);
  assert.equal(graph.teams[0].apis[0].id, "api-33");
  assert.equal(mapGraph({ items, destinations }, { all: true }).shown, 40);
  assert.deepEqual(mapGraph({ items, destinations }, { query: "api-39" }).teams[0].apis.map(api => api.id), ["api-39"]);
});

test("a drop on a destination goes to the API's own targets by the rules of the board", () => {
  const column = { kind: "GATEWAY_ROUTE", environment: "sandbox", name: "沙箱网关" };
  const found = takers(item("a"), { assetID: "a", releaseID: "r2" }, column, { publisher: true }, destinations);
  assert.deepEqual(found.map(entry => [entry.dest.target_id, entry.answer.ok]), [["g1", true]]);
  const refused = takers(item("a"), { assetID: "a", releaseID: "r2" }, column, { publisher: false }, destinations);
  assert.equal(refused[0].answer.text, "需要发布人角色");
});

test("who may grant and revoke which product role", () => {
  const owner = { owner: true, administrator: true };
  assert.deepEqual(productRules("security_admin", owner), { grant: true, revoke: true, read: true });
  assert.deepEqual(productRules("internal_auditor", owner), { grant: false, revoke: false, read: true });
  const admin = { owner: false, administrator: true };
  assert.deepEqual(productRules("product_owner", admin), { grant: true, revoke: false, read: false });
  assert.deepEqual(productRules("internal_auditor", admin), { grant: true, revoke: true, read: true });
  assert.deepEqual(productRules("security_reviewer", admin), { grant: false, revoke: false, read: false });
});

test("the matrix and the pool are made of whom the product knows", () => {
  const p = subject => ({ issuer: "i", subject });
  const memberships = new Map([
    ["w1", [{ membership_id: "1", member: p("lin"), role: "internal_author" }, { membership_id: "2", member: p("lin"), role: "internal_publisher" }]],
    ["w2", [{ membership_id: "3", member: p("su"), role: "internal_reviewer" }]],
  ]);
  const roles = [{ principal: p("chen"), role: "product_owner" }, { principal: p("lin"), role: "security_admin" }];
  const rows = rowsOf(memberships.get("w1"), "member", "membership_id");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].held.get("internal_publisher"), "2");
  assert.ok(!columnsOf(rows).some(role => role.id === "internal_reviewer"));
  assert.ok(columnsOf(rowsOf(memberships.get("w2"), "member", "membership_id")).some(role => role.id === "internal_reviewer"));
  assert.deepEqual(poolOf(memberships, roles, "w1").map(person => person.principal.subject), ["chen", "su"]);
});

test("an entry names what was withdrawn and says a failed route in words", () => {
  const withdrawn = activityWords({ kind: "PUBLICATION_CHANGED", action: "WITHDRAW", previous_version: "1.0.0" }, "沙箱文档");
  assert.equal(withdrawn.text, "从沙箱文档撤下了 1.0.0");
  const failed = activityWords({ kind: "ROUTE_FAILED", version: "1.0.0", reason: "binding" }, "沙箱网关");
  assert.match(failed.text, /账号凭证设置/);
  assert.doesNotMatch(failed.text, /binding/);
});

test("an entry without a version reads as a sentence", () => {
  const words = activityWords({ kind: "PUBLICATION_CHANGED", action: "ACTIVATE" }, "沙箱网关");
  assert.equal(words.text, "把一个版本发到沙箱网关");
});

test("a member is there since the oldest role it holds, and is found by subject or issuer", () => {
  const member = (subject, issuer = "https://sso.example") => ({ issuer, subject });
  const items = [
    { member: member("Lin"), role: "internal_author", membership_id: "1", granted_at: "2026-12-05T00:00:00Z" },
    { member: member("Lin"), role: "internal_reader", membership_id: "2", granted_at: "2026-11-01T00:00:00Z" },
    { member: member("mia", "https://partner.example"), role: "internal_reader", membership_id: "3", granted_at: "2026-12-09T00:00:00Z" },
  ];
  const rows = rowsOf(items, "member", "membership_id");
  assert.deepEqual(rows.map(row => [row.principal.subject, row.since]),
    [["Lin", "2026-11-01T00:00:00Z"], ["mia", "2026-12-09T00:00:00Z"]]);
  assert.equal(headcount(items), 2);
  assert.equal(headcount(undefined), 0);
  assert.ok(matches(member("Lin"), " lin "));
  assert.ok(matches(member("Lin"), "SSO.example"));
  assert.ok(!matches(member("Lin"), "mia"));
  const found = filters => filterPeople(rows, filters).map(row => row.principal.subject);
  assert.deepEqual(found({}), ["Lin", "mia"]);
  assert.deepEqual(found({ q: "partner" }), ["mia"]);
  assert.deepEqual(found({ role: "internal_author" }), ["Lin"]);
  assert.deepEqual(found({ q: "mia", role: "internal_author" }), []);
});
