// What the map, the activity and the permission views decide without a page.
// Run by TestPortalViewLogic, or: node --test cmd/fabric-portal/testdata/views_test.mjs
import { linksFor } from "../web/console-link.js";
import { whoDoes } from "../web/role-hint.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activityFeed, activityParts, activityWords, canGoBack, filterCount, peopleOf, readFilters, requestParams, writeFilters,
} from "../web/activity-model.js";
import * as blocks from "../web/access-block-model.js";
import { pickerLabels } from "../web/filters.js";
import { mapGraph, mapLimit, related, takers } from "../web/map-model.js";
import { columnsOf, filterPeople, headcount, matches, poolOf, productRules, rowsOf } from "../web/people-model.js";
import { choosable, findPerson, isMe, personName } from "../web/person-model.js";

// A small generator, so that a failing run can be had again.
function random(seed) {
  return () => (seed = (seed * 48271) % 2147483647) / 2147483647;
}

// Sources as the server pages them: newest first, some pages empty though more
// follow. Instants repeat across and within sources, some a microsecond apart.
function sources(next) {
  const some = n => Math.floor(next() * n);
  return Array.from({ length: 1 + some(4) }, (_, s) => {
    const items = Array.from({ length: some(60) }, (_, n) => ({
      activity_id: s + "-" + n,
      occurred_at: "2026-12-0" + (1 + some(3)) + "T0" + some(3) + ":00:00" + ["", ".000001", ".000002", ".5"][some(4)] + "Z",
    })).sort((a, b) => micros(b) - micros(a));
    const pages = [];
    for (let at = 0; at < items.length;) {
      const length = next() < .2 ? 0 : 1 + some(9);
      pages.push(items.slice(at, at += length));
    }
    return { pages };
  });
}

const micros = item => Date.parse(item.occurred_at) * 1000 + Number(/\.(\d+)/.exec(item.occurred_at)?.[1].padEnd(6, "0").slice(3) || 0);

const fetchPage = (source, token) => {
  const at = Number(token || 0);
  return Promise.resolve({ items: source.pages[at] || [], next_page_token: at + 1 < source.pages.length ? String(at + 1) : "" });
};

// The order the whole list has: by instant, then by source, then as sent.
const whole = list => list.flatMap((source, s) => source.pages.flat().map((item, n) => ({ item, s, n })))
  .sort((a, b) => micros(b.item) - micros(a.item) || a.s - b.s || a.n - b.n).map(entry => entry.item.activity_id);

async function readAll(feed, size) {
  const found = [];
  for (let index = 0; ; index++) {
    const page = await feed.page(index, size);
    assert.equal(page.index, index);
    assert.ok(page.items.length === size || !page.more, "a page with more after it is full");
    found.push(...ids(page.items));
    if (!page.more) return found;
  }
}

test("pages of several products neither repeat, skip nor turn back, however they are turned", async () => {
  for (let seed = 1; seed <= 300; seed++) {
    const next = random(seed);
    const list = sources(next);
    const size = 1 + Math.floor(next() * 30);
    const want = whole(list);
    assert.deepEqual(await readAll(activityFeed(list, fetchPage), size), want, "seed " + seed);
    // Any page first, then others and another size, on one feed.
    const feed = activityFeed(list, fetchPage);
    for (let turn = 0; turn < 6; turn++) {
      const index = Math.floor(next() * 8);
      const wide = next() < .5 ? size : 25;
      const page = await feed.page(index, wide);
      const at = Math.min(index, Math.max(0, Math.ceil(want.length / wide) - 1));
      assert.equal(page.index, at, "seed " + seed);
      assert.deepEqual(ids(page.items), want.slice(at * wide, (at + 1) * wide), "seed " + seed);
      assert.equal(page.more, want.length > (at + 1) * wide, "seed " + seed);
    }
  }
});

const stream = (...pages) => ({ pages });
const at = (id, day) => ({ activity_id: id, occurred_at: "2026-12-" + String(day).padStart(2, "0") + "T00:00:00Z" });
const ids = items => items.map(item => item.activity_id);
const failing = (broken, fails) => (source, token) => source === broken && fails(token)
  ? Promise.reject(Object.assign(new Error("读不到"), { status: 500 })) : fetchPage(source, token);

test("a product never read is left out, and comes back in its place when read again", async () => {
  const a = stream([at("a3", 20), at("a1", 2)]);
  const b = stream([at("b2", 10)]);
  let down = true;
  const feed = activityFeed([a, b], failing(b, () => down));
  assert.deepEqual(ids((await feed.page(0, 25)).items), ["a3", "a1"]);
  assert.deepEqual(feed.sources().map(source => [source.error, source.read]), [["", true], ["读不到", false]]);
  down = false;
  feed.retry();
  assert.deepEqual(ids((await feed.page(0, 25)).items), ["a3", "b2", "a1"]);
});

test("a product that fails later holds back what is older than what was read of it", async () => {
  const a = stream([at("a3", 20)], [at("a2", 18), at("a1", 2)]);
  const b = stream([at("b3", 19), at("b2", 10)]);
  let down = true;
  const feed = activityFeed([a, b], failing(a, token => down && Boolean(token)));
  const page = await feed.page(0, 2);
  assert.deepEqual([ids(page.items), page.more], [["a3"], false]);
  assert.equal(feed.sources()[0].error, "读不到");
  down = false;
  feed.retry();
  assert.deepEqual(ids((await feed.page(0, 2)).items), ["a3", "b3"]);
  assert.deepEqual(ids((await feed.page(2, 2)).items), ["a1"]);
});

test("a product the caller may not read is left out as a whole", async () => {
  const a = stream([at("a", 20)]);
  const b = stream([at("b", 10)]);
  const feed = activityFeed([a, b], (source, token) => source === b
    ? Promise.reject(Object.assign(new Error("no"), { status: 403 })) : fetchPage(source, token));
  assert.deepEqual(ids((await feed.page(0, 25)).items), ["a"]);
  assert.deepEqual(feed.sources().map(source => source.denied), [false, true]);
});

test("a page given up on changes nothing, and a list that does not move on says so", async () => {
  const a = stream([at("a2", 20)], [at("a1", 10)]);
  const feed = activityFeed([a], fetchPage);
  const given = new AbortController();
  const first = feed.page(0, 25, given.signal);
  given.abort();
  await assert.rejects(first);
  assert.deepEqual(ids((await feed.page(0, 25)).items), ["a2", "a1"]);
  const stuck = activityFeed([a], () => Promise.resolve({ items: [], next_page_token: "same" }));
  await stuck.page(0, 25);
  assert.match(stuck.sources()[0].error, /分页无法继续/);
});

test("the filters are kept in the address, the last 30 days unsaid", () => {
  assert.deepEqual(readFilters({}), { kind: "", by: "", issuer: "", range: { preset: "30d" } });
  assert.equal(readFilters({ range: "all" }).range, null);
  assert.deepEqual(readFilters({ range: "nonsense", kind: "nonsense", issuer: "i" }), readFilters({}));
  const written = writeFilters(readFilters({}));
  assert.ok(Object.values(written).every(value => !value));
  assert.equal(writeFilters(readFilters({ range: "all" })).range, "all");
  const some = { kind: "CHECK_COMPLETED", by: "a/b", issuer: "https://sso", range: { since: "2026-12-01T00:00", until: "" } };
  assert.deepEqual(readFilters(writeFilters(some)), some);
  assert.equal(filterCount(readFilters({}), ""), 0);
  assert.equal(filterCount(some, "asset"), 4);
});

test("the server is asked for a half-open range and the performer", () => {
  const params = requestParams(readFilters({ since: "2026-12-01T00:00", until: "2026-12-01T23:59", by: "bo", issuer: "i", kind: "ROUTE_FAILED" }), "a");
  assert.equal(params.get("api_asset_id"), "a");
  assert.equal(params.get("kind"), "ROUTE_FAILED");
  assert.equal(params.get("occurred_since"), new Date(2026, 11, 1).toISOString());
  assert.equal(params.get("occurred_before"), new Date(2026, 11, 2).toISOString());
  assert.deepEqual([params.get("performed_by_subject"), params.get("performed_by_issuer")], ["bo", "i"]);
  assert.equal(requestParams(readFilters({ range: "all" }), "").toString(), "");
});

test("a wide table gives each piece of an entry its own column", () => {
  const change = { kind: "PUBLICATION_CHANGED", action: "ACTIVATE", version: "1.4.0", previous_version: "1.3.0", reason: "新接口" };
  assert.deepEqual(activityParts(change), { did: "发布", ref: "1.4.0", note: "替换 1.3.0，原因：新接口" });
  assert.deepEqual(activityParts({ kind: "PUBLICATION_CHANGED", action: "WITHDRAW", previous_version: "1.3.0" }),
    { did: "撤下", ref: "1.3.0", note: "" });
  assert.deepEqual(activityParts({ kind: "REVISION_IMPORTED", revision_sequence: 3 }), { did: "导入", ref: "草稿 3", note: "" });
  const check = { kind: "CHECK_COMPLETED", revision_sequence: 3, check_status: "UNKNOWN" };
  assert.equal(activityParts(check).note, "有规则没有执行");
  assert.equal(activityParts(check, { unknown: 2 }).note, "2 条没有结论");
});

test("entries read plain sentences", () => {
  const change = { kind: "PUBLICATION_CHANGED", action: "ACTIVATE", version: "1.4.0", destination: { kind: "GATEWAY_ROUTE", environment: "sandbox" } };
  assert.equal(activityWords(change).text, "发布了 1.4.0");
  assert.equal(activityWords({ ...change, previous_version: "1.3.0", reason: "新接口" }).text, "发布了 1.4.0，替换 1.3.0，原因：新接口");
  assert.equal(activityWords({ ...change, action: "WITHDRAW" }).text, "撤下了 1.4.0");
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
  assert.deepEqual(peopleOf([person, person, null, undefined]), [["i\nlin", "lin"]]);
  assert.deepEqual(peopleOf([person, { issuer: "j", subject: "lin" }]).map(([, name]) => name), ["lin（i）", "lin（j）"]);
  assert.deepEqual([...pickerLabels([{ id: "1", name: "订单", key: "a" }, { id: "2", name: "订单", key: "b" }, { id: "3", name: "账单", key: "c" }])],
    [["订单（a）", "1"], ["订单（b）", "2"], ["账单", "3"]]);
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

test("many APIs: those with something to see come first, page by page, and a search finds any", () => {
  const items = Array.from({ length: 40 }, (_, n) => item("api-" + String(n).padStart(2, "0")));
  items[33].asset.overview = { latest_revision: { revision_id: "v9", revision_sequence: 9 }, latest_check: { status: "FAIL" } };
  const graph = mapGraph({ items, destinations });
  assert.equal(graph.shown, mapLimit);
  assert.equal(graph.teams[0].apis[0].id, "api-33");
  assert.equal(graph.teams[0].total, 40);
  const last = mapGraph({ items, destinations }, { page: 9 });
  assert.deepEqual([last.page, last.shown, last.found, last.teams[0].total], [3, 4, 40, 40]);
  assert.equal(mapGraph({ items, destinations }, { query: "api-", page: 1 }).shown, mapLimit);
  assert.deepEqual(mapGraph({ items, destinations }, { query: "api-39" }).teams[0].apis.map(api => api.id), ["api-39"]);
});

test("a drop on a destination goes to the API's own targets by the rules of the board", () => {
  const column = { kind: "GATEWAY", environment: "sandbox", name: "沙箱网关" };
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
  const withdrawn = activityWords({ kind: "PUBLICATION_CHANGED", action: "WITHDRAW", previous_version: "1.0.0" });
  assert.equal(withdrawn.text, "撤下了 1.0.0");
  const failed = activityWords({ kind: "ROUTE_FAILED", version: "1.0.0", reason: "binding" });
  assert.match(failed.text, /账号凭证设置/);
  assert.doesNotMatch(failed.text, /binding/);
});

test("an entry without a version reads as a sentence", () => {
  const words = activityWords({ kind: "PUBLICATION_CHANGED", action: "ACTIVATE" });
  assert.equal(words.text, "发布了一个版本");
});

test("the block filters open on those in force and are kept in the address", () => {
  const opens = blocks.readFilters({});
  assert.deepEqual(opens, { status: "active", target: "", api: "", range: null });
  assert.ok(Object.values(blocks.writeFilters(opens)).every(value => !value));
  assert.equal(blocks.requestParams(opens).toString(), "status=BLOCK_ACTIVE");
  assert.equal(blocks.requestParams(blocks.readFilters({ status: "all" })).toString(), "");
  const id = "0f0f0f0f-0f0f-0f0f-0f0f-0f0f0f0f0f0f";
  const some = blocks.readFilters({ status: "cleared", target: id, api: id, since: "2026-12-01T00:00" });
  assert.deepEqual(blocks.readFilters(blocks.writeFilters(some)), some);
  assert.equal(blocks.filterCount(some), 4);
  const params = blocks.requestParams(some);
  assert.deepEqual([params.get("status"), params.get("target_id"), params.get("api_asset_id")], ["CLEARED", id, id]);
  assert.equal(params.get("created_since"), new Date(2026, 11, 1).toISOString());
  assert.deepEqual(blocks.readFilters({ status: "x", target: "not-an-id", api: "x" }), opens);
  assert.deepEqual(["target", "asset", "release"], [{}, { api_asset_id: id }, { api_asset_id: id, release_id: id }].map(blocks.blockLevel));
});

test("the versions in effect are offered where the releases cannot be listed", () => {
  const one = item("a", { releases: undefined, placements: [
    place(destinations[0], "r1"), place(destinations[2], "r1"), { ...place(destinations[2], "r2"), visibility: "WITHDRAWN" },
  ] });
  assert.deepEqual(blocks.servedReleases(one, destinations), [{ id: "r1", version: "1.0.0", where: ["沙箱网关", "沙箱文档"] }]);
  assert.deepEqual(blocks.servedReleases(undefined, destinations), []);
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

const account = "52062d44-7c1e-4b0a-9f3d-2a1b6c8e9f10";

test("the caller is 「我」 and a long identifier is cut short", () => {
  const self = { issuer: "i", subject: account };
  assert.equal(personName(self, self), "我");
  assert.equal(personName({ issuer: "j", subject: account }, self), "52062d44");
  assert.equal(personName({ issuer: "i", subject: "alice" }, self), "alice");
  assert.equal(personName({ issuer: "i", subject: "a".repeat(24) }, self), "a".repeat(24));
  assert.equal(personName({ issuer: "i", subject: "service-account-billing-42" }, self), "service-acco…");
  assert.equal(personName(undefined, self), "");
  assert.equal(personName({ issuer: "i", subject: "" }, self), "");
});

test("two of a list that would be called the same are written out", () => {
  const one = { issuer: "i", subject: account };
  const other = { issuer: "i", subject: "52062d44-0000-4000-8000-000000000000" };
  const elsewhere = { issuer: "j", subject: account };
  assert.equal(personName(one, undefined, [one, one]), "52062d44");
  assert.equal(personName(one, undefined, [one, undefined, other]), account);
  assert.equal(personName(one, undefined, [one, elsewhere]), account + "（i）");
  // The caller is told apart already.
  assert.equal(personName(elsewhere, one, [one, elsewhere]), "52062d44");
  assert.deepEqual(peopleOf([elsewhere, { issuer: "i", subject: "alice" }, one], one).map(([, name]) => name), ["我", "52062d44", "alice"]);
});

test("「我」 and a short identifier find one of the known", () => {
  const self = { issuer: "i", subject: "owner" };
  const one = { issuer: "i", subject: account };
  const long = { issuer: "i", subject: "service-account-billing-42" };
  const known = [self, one, one, long, { issuer: "i", subject: "alice" }, undefined];
  assert.equal(findPerson(" 我 ", known, self), self);
  assert.equal(findPerson("52062D44", known, self), one);
  assert.equal(findPerson("service-acco", known, self), long);
  assert.equal(findPerson("service-acco…", known, self), long);
  // Typed in full, or naming nobody, it stands as typed.
  for (const words of ["alice", "Alice", account, "5206", "nobody", ""]) assert.equal(findPerson(words, known, self), undefined, words);
  const twin = { issuer: "i", subject: "52062d44-0000-4000-8000-000000000000" };
  assert.equal(findPerson("52062d44", [one, twin], self), undefined);
  assert.equal(matches(one, "52062d44", self), true);
  assert.equal(matches(long, "service-acco…", self), true);
  assert.equal(matches(self, "我", self), true);
  assert.equal(matches(one, "我", self), false);
});

test("who does what the caller may not is named where the members are read, and only that", () => {
  const who = subject => ({ issuer: "i", subject });
  const members = [{ member: who("pat"), role: "internal_publisher" }, { member: who("lin"), role: "internal_author" },
    { member: who("bo"), role: "internal_author" }];
  assert.deepEqual(whoDoes({ publisher: true, author: true }, members), []);
  assert.deepEqual(whoDoes({ publisher: false, author: true }, members), ["发布要由发布人来做", "：", who("pat"), "。"]);
  assert.deepEqual(whoDoes({}, members).filter(piece => typeof piece === "string").join(""),
    "发布要由发布人来做：；导入和运行检查要由契约作者来做：、。");
  assert.deepEqual(whoDoes({}, []), ["发布要由发布人来做", "（这个工作区还没有发布人）", "；导入和运行检查要由契约作者来做", "（这个工作区还没有契约作者）", "。"]);
  assert.deepEqual(whoDoes({ publisher: true }, null, { draft: true }),
    ["导入、运行检查和发布草稿要由契约作者来做。请找这个 API 所属工作区的负责人。"]);
});

test("the console is linked for the API itself, else for the pools of its gateway destinations", () => {
  const destinations = [
    { kind: "GATEWAY_ROUTE", api_asset_id: "a", gateway_pool: "sand", environment: "sandbox" },
    { kind: "GATEWAY_ROUTE", api_asset_id: "a", gateway_pool: "prod", environment: "production" },
    { kind: "GATEWAY_ROUTE", api_asset_id: "b", gateway_pool: "other", environment: "sandbox" },
  ];
  const links = [{ gateway_pool: "sand", url: "https://s" }, { gateway_pool: "prod", url: "https://p" },
    { gateway_pool: "other", url: "https://o" }, { api_asset_id: "c", url: "https://c" }];
  assert.deepEqual(linksFor(links, "a", destinations).map(link => link.url), ["https://s", "https://p"]);
  assert.deepEqual(linksFor(links, "c", destinations), [{ url: "https://c", environment: "" }]);
  assert.deepEqual(linksFor(links, "d", destinations), []);
});

test("a form that names somebody offers the caller first and nobody twice", () => {
  const one = subject => ({ issuer: "https://idp.test", subject });
  const [me, mia, bo] = [one("me"), one("mia"), one("bo")];
  assert.deepEqual(choosable({ self: me }), [me]);
  assert.deepEqual(choosable({ self: me, known: [mia, null, me, one("mia"), bo] }), [me, mia, bo]);
  assert.deepEqual(choosable({ self: me, known: [mia, bo], except: [me, one("bo")] }), [mia]);
  assert.deepEqual(choosable({ self: me, except: [me] }), [], "whoever is added to the caller is typed in");
  assert.ok(isMe(one("me"), me));
  assert.ok(!isMe({ ...me, issuer: "https://other.test" }, me));
  assert.ok(!isMe(null, me));
});
