import assert from "node:assert/strict";
import test from "node:test";
import {
  announcementDraft, changeBody, descriptionBody, endedWords, endNotice, goneReplacement, movesFrom, permittedOn, removable, replacements, responsibleChoices, today,
} from "../web/asset-model.js";
import { filters, placementOf, servedRelease, slotState } from "../web/board-model.js";

const who = subject => ({ issuer: "https://idp.test", subject });

test("moves offered are those the server allows, retiring apart", () => {
  assert.deepEqual(movesFrom("EXPERIMENTAL").map(move => move.to), ["STABLE", "DEPRECATED"]);
  assert.deepEqual(movesFrom("STABLE").map(move => move.to), ["EXPERIMENTAL", "DEPRECATED"]);
  assert.deepEqual(movesFrom("DEPRECATED").map(move => move.to), ["DEPRECATED", "STABLE"]);
  assert.deepEqual(movesFrom("RETIRED").map(move => move.to), ["STABLE", "EXPERIMENTAL", "DEPRECATED"]);
});

test("a change says only what its lifecycle takes, on one line", () => {
  const said = { reason: " 换了\n新接口 ", sunset: "2027-01-31", replacement: "b" };
  assert.deepEqual(changeBody("DEPRECATED", said),
    { lifecycle: "DEPRECATED", reason: "换了 新接口", sunset_date: "2027-01-31", replacement_api_asset_id: "b" });
  assert.deepEqual(changeBody("STABLE", said), { lifecycle: "STABLE" });
  assert.deepEqual(changeBody("RETIRED", { reason: "  " }), { lifecycle: "RETIRED" });
  assert.deepEqual(changeBody("RETIRED", { gatewayRemoved: true }), { lifecycle: "RETIRED", gateway_routes_removed: true });
  assert.deepEqual(changeBody("DEPRECATED", { gatewayRemoved: true }), { lifecycle: "DEPRECATED" });
  assert.equal(today(new Date("2026-12-23T23:59:00Z")), "2026-12-23");
});

test("a description drops what is empty", () => {
  assert.deepEqual(descriptionBody({ name: " 运单 ", domain: "shipping", responsible: null, contact: "  " }),
    { display_name: "运单", domain_key: "shipping" });
  assert.deepEqual(descriptionBody({ name: "运单", domain: "shipping", responsible: who("mia"), contact: "群：物流接口" }),
    { display_name: "运单", domain_key: "shipping", responsible: who("mia"), contact: "群：物流接口" });
});

test("an ended API is marked, and a retired one takes no new work", () => {
  assert.equal(endedWords({ lifecycle: "STABLE" }), "");
  assert.equal(endedWords({ lifecycle: "DEPRECATED" }), "已弃用");
  const all = { author: true, publisher: true, maintainer: true };
  assert.deepEqual(permittedOn(all, { lifecycle: "RETIRED" }), { author: false, publisher: false, maintainer: true });
  assert.equal(permittedOn(all, { lifecycle: "DEPRECATED" }), all);
  assert.equal(endNotice({ lifecycle: "STABLE" }), null);
  assert.deepEqual(endNotice({ lifecycle: "DEPRECATED", lifecycle_detail: { reason: "合并了。", sunset_date: "2027-01-31", replacement_api_asset_id: "b" } }),
    { text: "这个 API 已弃用，请不要再新接入。原因：合并了。计划 2027-01-31 下线。", replacement: "b" });
});

test("only an asset with no draft is offered for removal", () => {
  assert.equal(removable({ overview: {} }), true);
  assert.equal(removable({ overview: { latest_revision: {} } }), false);
  assert.equal(removable({}), false);
});

test("a replacement is another API that is not retired", () => {
  const asset = { api_asset_id: "a" };
  const items = ["a", "b", "c"].map(id => ({ asset: { api_asset_id: id, lifecycle: id === "c" ? "RETIRED" : "STABLE" } }));
  assert.deepEqual(replacements(items, asset).map(one => one.api_asset_id), ["b"]);
  // The one named already stays, retired since, and is said to be gone.
  const named = { ...asset, lifecycle_detail: { replacement_api_asset_id: "c" } };
  assert.deepEqual(replacements(items, named).map(one => one.api_asset_id), ["b", "c"]);
  assert.deepEqual(goneReplacement(items[2].asset), ["替代它的 ", " 也已下线。"]);
  assert.equal(goneReplacement(items[1].asset), null);
  assert.equal(goneReplacement(undefined), null);
});

test("who is responsible is chosen from the members, or named where they cannot be listed", () => {
  const [me, mia, bo] = [who("me"), who("mia"), who("bo")];
  assert.deepEqual(responsibleChoices({ self: me, current: bo, members: [mia, bo] }), { people: [bo, mia], typed: false });
  assert.deepEqual(responsibleChoices({ self: me, current: null, members: [me, mia] }), { people: [me, mia], typed: false });
  assert.deepEqual(responsibleChoices({ self: me, current: bo, members: null }), { people: [bo, me], typed: true });
});

test("the board lists retired APIs under their own filter", () => {
  assert.equal(filters.find(filter => filter.id === "retired").retired, true);
});

test("the announcement of an end says why, when and what instead", () => {
  const asset = { display_name: "订单 API", lifecycle: "DEPRECATED", lifecycle_detail: { reason: "并入新接口", sunset_date: "2027-03-31" } };
  assert.deepEqual(announcementDraft(asset, "交易 API"), {
    kind: "DEPRECATION", title: "计划 2027-03-31 下线", effectiveOn: "2027-03-31",
    body: "这个 API 已弃用，请不要再新接入；已经接入的请安排迁移。\n原因：并入新接口\n请改用：交易 API",
  });
  // The day it was planned for is not when a retirement took effect.
  assert.deepEqual(announcementDraft({ ...asset, lifecycle: "RETIRED" }), {
    kind: "RETIREMENT", title: "已下线", body: "这个 API 已下线，不再提供服务。\n原因：并入新接口",
  });
});

test("a gateway whose routes were confirmed gone serves nothing", () => {
  const dest = { kind: "GATEWAY_ROUTE", target_id: "g" };
  const placements = [{ kind: "GATEWAY_ROUTE", target_id: "g", generation: 3, visibility: "ACTIVE", active_release_id: "r", route_summary: "ALL_ACTIVE" }];
  const item = (lifecycle, removed) => ({ placements, asset: { lifecycle, lifecycle_detail: { gateway_routes_removed: removed } } });
  const gone = placementOf(item("RETIRED", true), dest);
  assert.equal(servedRelease(gone), "");
  assert.equal(slotState(gone).text, "已确认撤掉");
  assert.equal(slotState(placementOf(item("RETIRED", true), { kind: "GATEWAY_ROUTE", target_id: "never" })).text, "还没有发布");
  assert.equal(servedRelease(placementOf(item("STABLE", undefined), dest)), "r");
});
