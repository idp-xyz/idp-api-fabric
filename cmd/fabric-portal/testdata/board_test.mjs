// What the release board, its batches and a publication under way decide
// without a page.
// Run by TestPortalPageLogic, or: node --test cmd/fabric-portal/testdata/board_test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { readsProduct } from "../web/access.js";
import { offersSettings } from "../web/settings-view.js";
import { queue } from "../web/pool.js";
import {
  draftCheckWords,
  releaseName,
  baselineRevision, batchPlan, behind, canTake, columns, draftOf, needsAttention, placementOf, planDestinations, reasonRequired, slotState, suggestFor,
} from "../web/board-model.js";
import { changeWords } from "../web/compare.js";
import { createRunner } from "../web/publish-run.js";

const asset = { api_asset_id: "a", origin: "EXTERNAL_PROVIDER", display_name: "WanB", asset_key: "wanb" };
const gateway = (environment, id = "g-" + environment) => ({ kind: "GATEWAY_ROUTE", target_id: id, environment, api_asset_id: "a" });
const portal = (environment, audience = "internal") => ({ kind: "PORTAL", target_id: "p-" + environment + "-" + audience, environment, audience });
const destinations = [portal("production"), gateway("production"), portal("sandbox", "partner"), portal("sandbox"), gateway("sandbox")];
const releases = [
  { release_id: "r2", revision_id: "v2", version: "1.1.0", prepared_at: "2026-12-20T00:00:00Z" },
  { release_id: "r1", revision_id: "v1", version: "1.0.0", prepared_at: "2026-12-01T00:00:00Z" },
];
const live = (release, extra = {}) => ({
  operation_id: "o", release_id: release, status: "SUBMITTED", gateway_state: "ACTIVE", desired_digest: "d", observed_digest: "d", ...extra,
});
const route = (release, extra) => ({ line: 1, operation_id: "x", method: "GET", in_effect_release_id: release, latest_submission: live(release, extra) });
const at = (dest, release, extra = {}) => ({
  kind: dest.kind, target_id: dest.target_id, generation: 1, visibility: "ACTIVE", active_release_id: release,
  revision_id: release.replace("r", "v"), blocked: false,
  ...dest.kind === "GATEWAY_ROUTE" ? { routes: [route(release)] } : {}, ...extra,
});
const item = (placements, extra = {}) => ({
  asset: { ...asset, overview: { latest_revision: { revision_id: "v3", revision_sequence: 3 }, latest_check: { status: "PASS" } } },
  releases, placements, ...extra,
});
const all = { publisher: true, author: true };

test("columns follow the environments and then the gateway before the audiences", () => {
  assert.deepEqual(columns(destinations).map(column => column.name),
    ["沙箱网关", "沙箱文档", "沙箱伙伴文档", "生产网关", "生产文档"]);
});

test("a route counts only once the gateway was read to hold the release", () => {
  const dest = gateway("sandbox");
  assert.equal(slotState(at(dest, "r1")).state, "live");
  assert.equal(slotState(at(dest, "r1", { routes: [route("r1", { gateway_state: "STAGED" })] })).state, "busy");
  assert.equal(slotState(at(dest, "r1", { routes: [route("r1", { observed_digest: "e" })] })).state, "failed");
  assert.equal(slotState(at(dest, "r1", { routes: [], route_summary: undefined })).text, "状态未确认");
  assert.equal(slotState(at(dest, "r1", { paused: true })).text, "发布已暂停");
  assert.equal(slotState({ ...at(portal("sandbox"), "r1"), visibility: "WITHDRAWN" }).state, "withdrawn");
  assert.equal(slotState(placementOf({ placements: [] }, portal("sandbox"))).state, "empty");
  assert.equal(slotState(null).state, "unreadable");
});

test("a draft is the newest revision no release was prepared from", () => {
  assert.equal(draftOf(item([])).sequence, 3);
  assert.equal(draftOf(item([], { releases: [{ ...releases[0], revision_id: "v3" }] })), null);
});

test("a drop says where it publishes, or why it cannot", () => {
  const dest = gateway("sandbox");
  const held = item([at(dest, "r2")]);
  assert.deepEqual(canTake(held, { releaseID: "r1" }, dest, all, destinations), { ok: true, back: true, text: "退回到沙箱网关" });
  assert.equal(canTake(held, { releaseID: "r2" }, dest, all, destinations).text, "已经是这个版本");
  assert.equal(canTake(held, { releaseID: "r2" }, gateway("production"), all, destinations).ok, true);
  assert.equal(canTake(held, { draft: "v3" }, dest, { publisher: true }, destinations).ok, false);
  assert.equal(canTake(held, { releaseID: "r1" }, dest, {}, destinations).text, "需要发布人角色");
  assert.equal(canTake(held, { releaseID: "r1" }, portal("sandbox", "partner"), all, destinations).ok, false);
  assert.match(canTake(item([at(dest, "r2", { paused: true })]), { releaseID: "r1" }, dest, all, destinations).text, /暂停/);
  assert.equal(canTake(held, { releaseID: "r1" }, dest, all, destinations, true).text, "正在发布");
});

test("a plan takes the destinations of one environment together", () => {
  const plan = planDestinations(item([at(gateway("sandbox"), "r2")]), destinations, { releaseID: "r2" }, gateway("production"));
  assert.deepEqual(plan.filter(choice => choice.checked).map(choice => choice.dest.target_id), ["g-production", "p-production-internal"]);
  assert.ok(plan.filter(choice => choice.dest.environment === "sandbox").every(choice => choice.why === "要分开发布"));
});

test("production is behind until it has what the sandbox hands out", () => {
  const sandbox = [at(gateway("sandbox"), "r2"), at(portal("sandbox"), "r2")];
  const production = release => [at(gateway("production"), release), at(portal("production"), release)];
  assert.equal(behind(item([...sandbox, ...production("r1")]), destinations), true);
  assert.equal(behind(item([...sandbox, ...production("r2")]), destinations), false);
  assert.equal(behind(item([]), destinations), false);
  assert.equal(needsAttention(item(sandbox), destinations), false);
});

test("an imported draft is compared with what the first environment served", () => {
  const placements = [at(gateway("sandbox"), "r2"), at(gateway("production"), "r1")];
  assert.equal(baselineRevision(item(placements), destinations, "v3"), "v2");
});

test("the next version follows what changed", () => {
  const change = (classification, code) => ({ classification, changes: [{ classification, code }] });
  assert.equal(suggestFor([], null), "1.0.0");
  assert.equal(suggestFor(releases, change("BREAKING", "PATH_REMOVED")), "2.0.0");
  assert.equal(suggestFor(releases, change("COMPATIBLE", "OPERATION_ADDED")), "1.2.0");
  assert.equal(suggestFor(releases, change("COMPATIBLE", "DESCRIPTION_CHANGED")), "1.1.1");
  assert.deepEqual(changeWords({ classification: "BREAKING", code: "PATH_REMOVED", pointer: "/paths/~1v1~1a" }),
    { tag: "不兼容", tone: "break", text: "删掉路径", where: "/v1/a" });
});

test("a batch takes what it can and says why it leaves the others", () => {
  const rows = [
    { item: item([at(gateway("sandbox"), "r2"), at(portal("sandbox"), "r2")]), destinations, permissions: all },
    { item: item([], { asset: { ...item([]).asset, display_name: "空" } }), destinations, permissions: all },
    { item: item([]), destinations, permissions: {} },
  ];
  const production = batchPlan("production", rows);
  assert.deepEqual(production.take.map(entry => [entry.version, entry.dests.length]), [["1.1.0", 2]]);
  assert.deepEqual(production.skip.map(entry => entry.why), ["沙箱还没有版本", "需要发布人角色"]);
  assert.equal(batchPlan("sandbox", rows).take[0].revisionID, "v3");
});

// A runner over a server that answers as told, with its own clock.
function runner(answers) {
  const sent = [];
  const timers = [];
  let time = 0;
  let key = 0;
  let hidden = false;
  const runs = createRunner({
    api: async (path, options) => {
      sent.push({ path, ...options });
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    },
    delay: work => timers.push(work), cancel: () => {}, now: () => time, hidden: () => hidden, newKey: () => "k" + ++key,
  });
  const advance = async () => {
    time += 1000;
    timers.splice(0).forEach(work => work());
    await new Promise(resolve => setImmediate(resolve));
  };
  return { runs, sent, advance, hide: value => { hidden = value; } };
}

const spec = () => ({
  productID: "p", assetID: "a", name: "WanB", path: "/publish", data: { version: "1.1.0" }, version: "1.1.0", versionOf: id => id,
  targets: ["g"], gateways: [{ target_id: "g", name: "沙箱网关", path: "/slot", routes: [route("r1")], names: new Map() }], portal: false,
});
const accepted = { release: { release_id: "r2", version: "1.1.0" }, destinations: [{ kind: "GATEWAY_ROUTE", operation: { operation_id: "n" } }] };
const slot = state => ({
  active_release_id: "r2", generation: 2,
  routes: [{ ...route("r2", { operation_id: "n", gateway_state: state }), in_effect_release_id: state === "ACTIVE" ? "r2" : "r1" }],
});

test("a lost answer is asked again under the same key", async () => {
  const server = runner([new Error("lost"), accepted, slot("ACTIVE")]);
  const run = server.runs.publish(spec());
  assert.equal(await run.settled, "unknown");
  run.again();
  assert.equal(await run.settled, "done");
  assert.deepEqual(server.sent.slice(0, 2).map(request => request.idempotencyKey), ["k1", "k1"]);
});

test("nothing is called done before every route was read active, and nothing is read while hidden", async () => {
  const server = runner([accepted, slot("STAGED"), slot("ACTIVE")]);
  const run = server.runs.publish(spec());
  await server.advance();
  assert.equal(run.state, "watching");
  server.hide(true);
  await server.advance();
  assert.equal(server.sent.length, 2);
  server.hide(false);
  await server.advance();
  assert.equal(run.state, "done");
});

test("a refusal and a stale read change nothing", async () => {
  for (const [status, state] of [[409, "refused"], [412, "stale"]]) {
    const server = runner([Object.assign(new Error("no"), { status, code: "RELEASE_ALREADY_ACTIVE" })]);
    const run = server.runs.publish({ ...spec(), portal: true });
    assert.equal(await run.settled, state);
    assert.deepEqual(run.steps.map(step => step.state), ["skipped"]);
  }
});

test("retrying sends the routes that did not take effect to the gateway again", async () => {
  const server = runner([accepted, slot("FAILED"), { operation_id: "again" }, slot("ACTIVE")]);
  const run = server.runs.publish(spec());
  await server.advance();
  assert.equal(run.state, "failed");
  assert.equal(run.retryable, 1);
  server.runs.retry(run);
  await server.advance();
  const retried = server.sent[2];
  assert.equal(retried.path, "/slot/operations");
  assert.deepEqual([retried.data.action, retried.data.expected_generation], ["RESUBMIT", 2]);
});

test("a reason is required to step back or to publish what may break callers", () => {
  const [sandbox, production] = [gateway("sandbox"), gateway("production")];
  const held = { assetID: "a", releaseID: "r2" };
  const old = { assetID: "a", releaseID: "r1" };
  const compared = classification => ({ revisionID: "v1", classification });
  const behindOne = item([at(sandbox, "r1"), at(production, "r2")]);
  const ahead = item([at(sandbox, "r2")]);

  assert.equal(reasonRequired(ahead, old, [sandbox], null), "back");
  assert.equal(reasonRequired(behindOne, held, [sandbox], compared("COMPATIBLE")), "");
  for (const classification of ["BREAKING", "RISKY", "UNKNOWN"]) {
    assert.equal(reasonRequired(behindOne, held, [sandbox], compared(classification)), "incompatible");
  }
  // Not compared yet, or not readable: the server says.
  assert.equal(reasonRequired(behindOne, held, [sandbox], null), "");
  assert.equal(reasonRequired(behindOne, held, [sandbox], null, true), "asked");
  // Nothing served, nothing to step back from or to break.
  assert.equal(reasonRequired(item([]), held, [sandbox], compared("BREAKING")), "");
  assert.equal(reasonRequired(behindOne, held, [], compared("BREAKING")), "");
  // Two destinations: either may require it, and the comparison speaks only of
  // those serving the revision it compared with.
  const portalDest = portal("sandbox");
  const two = item([at(sandbox, "r2"), at(portalDest, "r1")]);
  assert.equal(reasonRequired(two, old, [portalDest, sandbox], null), "back");
  assert.equal(reasonRequired(two, old, [portalDest], null), "");
  const third = { assetID: "a", releaseID: "r3" };
  const newer = item(two.placements, { releases: [{ release_id: "r3", revision_id: "v3", version: "1.2.0" }, ...releases] });
  assert.equal(reasonRequired(newer, third, [sandbox, portalDest], compared("BREAKING")), "incompatible");
  assert.equal(reasonRequired(newer, third, [sandbox], compared("BREAKING")), "");
  // A draft keeps the reason optional.
  assert.equal(reasonRequired(ahead, { assetID: "a", draft: "v3" }, [sandbox], compared("BREAKING"), true), "");
});

test("the board is read by those the server gives it to", () => {
  const caller = (roles, workspaces = []) => ({ roles, workspaces });
  for (const role of ["product_owner", "security_admin", "security_reviewer"]) assert.ok(readsProduct(caller([role])), role);
  assert.ok(readsProduct(caller([], [{ workspace_id: "w", roles: ["internal_reader"] }])));
  assert.equal(readsProduct(caller(["internal_auditor"])), false);
  assert.equal(readsProduct(caller([])), false);
  assert.equal(readsProduct(null), false);
});

test("a check without a comparison is not said to be unknown", () => {
  assert.equal(draftCheckWords(null), "还没检查");
  assert.equal(draftCheckWords({ status: "FAIL" }, "无失败"), "检查没通过");
  assert.equal(draftCheckWords({ status: "UNKNOWN" }, "无失败"), "检查无失败");
  assert.equal(draftCheckWords({ status: "UNKNOWN" }, "2 条无结论"), "检查有 2 条无结论");
  assert.equal(draftCheckWords({ status: "UNKNOWN" }), "检查没有全部得出结论");
});

test("a release whose version cannot be read is not named by the failure", () => {
  const item = { asset: {}, placements: [] };
  assert.equal(releaseName(item, "r1"), "生效版本");
  assert.equal(releaseName(item, "r1", { active_release_id: "r1", version: "1.2.0" }), "版本 1.2.0");
});

test("route names read after the answer was lost still reach the steps", async () => {
  const server = runner([new Error("lost")]);
  const names = new Map();
  let read;
  names.ready = new Promise(resolve => { read = resolve; });
  const given = spec();
  given.gateways[0].names = names;
  const run = server.runs.publish(given);
  assert.equal(await run.settled, "unknown");
  const [first] = given.gateways[0].routes;
  names.set(first.method + " " + first.operation_id, { summary: "核对账号", path: "/v1/whoami" });
  read();
  await new Promise(resolve => setImmediate(resolve));
  const step = run.steps.find(item => item.kind === "route");
  assert.equal(step.title, "沙箱网关：核对账号");
  assert.equal(step.sub, "/v1/whoami");
});

test("settings are offered to those a tab has something for", () => {
  const caller = (roles, workspaces = []) => ({ roles, workspaces });
  assert.equal(offersSettings(true, []), true);
  assert.equal(offersSettings(false, [caller([], [{ workspace_id: "w", roles: ["internal_reader"] }])]), false);
  assert.equal(offersSettings(false, [null]), false);
  for (const role of ["product_owner", "security_admin", "security_reviewer", "internal_auditor"]) {
    assert.equal(offersSettings(false, [caller([role])]), true, role);
  }
  assert.equal(offersSettings(false, [caller([], [{ workspace_id: "w", roles: ["internal_author"] }])]), true);
});

test("a queue runs no more than its limit at a time, in order", async () => {
  const run = queue(2);
  const started = [];
  const release = [];
  const all = [0, 1, 2].map(index => run(() => new Promise(resolve => {
    started.push(index);
    release.push(() => resolve(index));
  })));
  await new Promise(setImmediate);
  assert.deepEqual(started, [0, 1]);
  release[0]();
  await new Promise(setImmediate);
  assert.deepEqual(started, [0, 1, 2]);
  release[1]();
  release[2]();
  assert.deepEqual(await Promise.all(all), [0, 1, 2]);
  await assert.rejects(run(() => Promise.reject(new Error("no"))), /no/);
});
