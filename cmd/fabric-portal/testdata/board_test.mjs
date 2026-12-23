// What the release board, its batches and a publication under way decide
// without a page.
// Run by TestPortalPageLogic, or: node --test cmd/fabric-portal/testdata/board_test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { readsProduct } from "../web/access.js";
import { offersSettings, settingsPage } from "../web/settings-view.js";
import { describeError, describeSourceFault } from "../web/workbench.js";
import {
  draftCheckWords,
  restores,
  targetName,
  releaseName,
  blockedBy, blockWords, itemDestinations, offered, sandboxRelease, destinationName,
  changedAt, inRange, pageOf,
  baselineRevision, batchPlan, behind, canTake, columns, draftOf, needsAttention, placementOf, planDestinations, reasonRequired, nothingServed, slotState, suggestFor,
} from "../web/board-model.js";
import { changeWords } from "../web/compare.js";
import { agoText, shortTime } from "../web/date-model.js";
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
  // A destination that takes nothing is named, not silently left out.
  const held = batchPlan("production", [{ item: item([at(gateway("sandbox"), "r2"), at(portal("sandbox"), "r2"),
    at(portal("production"), "r1", { blocked: true })]), destinations, permissions: all }]);
  assert.deepEqual(held.take[0].unsent.map(one => [one.dest.kind, one.why]), [["PORTAL", "被访问阻断，需要安全评审人解除"]]);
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
  const summary = unknown => ({ pass: 1, warn: 0, fail: 0, unknown, not_run: 1 });
  assert.equal(draftCheckWords({ status: "FAIL", summary: summary(0) }), "检查没通过");
  assert.equal(draftCheckWords({ status: "UNKNOWN", summary: summary(0) }), "部分规则没执行，其余通过");
  assert.equal(draftCheckWords({ status: "UNKNOWN", summary: summary(2) }), "检查有 2 条没有结论");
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

test("a refused import says what is wrong, where and what to do", () => {
  assert.equal(describeSourceFault({ code: "yaml_alias", file: "openapi.yaml", line: 12, pointer: "/paths" }),
    "没法导入：openapi.yaml 第 12 行，用了 YAML 别名（*名称）。把被引用的内容直接写在这里，或改用 $ref。");
  assert.equal(describeSourceFault({ code: "reference_cycle", file: "a.yaml", pointer: "/components/schemas/A" }),
    "没法导入：a.yaml 位置 /components/schemas/A，引用绕成了没有尽头的循环。让这一圈经过某个字段、数组元素或映射值（树形结构就是这样），或者断开其中一处引用。");
  assert.match(describeSourceFault({ code: "something_new", file: "a.yaml", line: 3 }), /^没法导入：a\.yaml 第 3 行，有一处不符合导入要求。/);
  assert.match(describeSourceFault({ code: "constructor" }), /^没法导入：有一处不符合导入要求。/);
});

test("a release a slot served before, but not last, is restored", async () => {
  const history = ["r1", "r2", "r1"].map((release_id, index) => ({ generation: index + 1, release_id }));
  const read = async (after, size) => history.slice(after, after + size);
  const placement = { generation: 3, visibility: "ACTIVE", active_release_id: "r1" };
  assert.equal(await restores(read, placement, "r2"), true);
  assert.equal(await restores(read, placement, "r1"), false);
  assert.equal(await restores(read, placement, "r3"), false);
  assert.equal(await restores(read, { generation: 0 }, "r2"), false);
  // Withdrawn: the release served last goes back without a reason.
  const withdrawn = [...history, { generation: 4, action: "WITHDRAW", release_id: "r1" }];
  const gone = { generation: 4, visibility: "WITHDRAWN" };
  assert.equal(await restores(async (after, size) => withdrawn.slice(after, after + size), gone, "r1"), false);
  // A long history is read newest first and only as far as the limit.
  const long = Array.from({ length: 700 }, (unused, index) => ({ generation: index + 1, release_id: index === 0 ? "old" : index === 450 ? "mid" : "new" }));
  const reads = [];
  const page = async (after, size) => (reads.push(after), long.slice(after, after + size));
  const full = { generation: 700, visibility: "ACTIVE", active_release_id: "new" };
  assert.equal(await restores(page, full, "mid"), true);
  assert.deepEqual(reads, [600, 500, 400]);
  assert.equal(await restores(page, full, "old"), false);
});

test("operators' pages name a target as the board does, with its key", () => {
  assert.equal(targetName({ environment: "sandbox", audience: "internal", portal_key: "engineering" }), "沙箱文档（engineering）");
  assert.equal(targetName({ environment: "production", gateway_pool: "egress", gateway_key: "wanb" }), "生产网关（egress / wanb）");
});

test("a refused write is said in words, not only as a code", () => {
  for (const code of ["PRODUCT_KEY_TAKEN", "WORKSPACE_KEY_TAKEN", "AUDIENCE_CONFIG_EXISTS", "REQUEST_INVALID",
    "REQUEST_UNPROCESSABLE", "IDEMPOTENCY_CONFLICT", "INTERNAL_ERROR"]) {
    assert.doesNotMatch(describeError(400, code, "t"), /^请求失败/, code);
  }
});

test("a withdrawn destination that is also blocked says both", () => {
  assert.equal(slotState({ kind: "PORTAL", visibility: "WITHDRAWN", blocked: true }).text, "已撤下，并且已阻断访问");
  assert.equal(slotState({ kind: "PORTAL", visibility: "WITHDRAWN", blocked: false }).text, "已撤下");
});

test("a destination with nothing in effect says whether it was withdrawn", () => {
  assert.equal(nothingServed({ visibility: "WITHDRAWN" }), "已撤下");
  assert.equal(nothingServed({ visibility: "EMPTY" }), "还没有版本");
});

test("a contract that points at another file is told what to upload and what to remove", () => {
  assert.match(describeSourceFault({ code: "reference_file_missing", file: "openapi.yaml", line: 415 }),
    /第 415 行，.*没有一起上传。.*一起上传.*整个文件夹/);
  assert.match(describeSourceFault({ code: "reference_base_unsupported", file: "a.schema.json", line: 3 }),
    /a\.schema\.json 第 3 行，.*\$id.*副本里删掉这一行/);
});

test("a removed audience takes nothing, serves nothing and is left out where empty", () => {
  const off = { ...portal("sandbox"), disabled: true };
  const held = item([at(off, "r2")], { blocks: [] });
  assert.match(canTake(held, { releaseID: "r1" }, off, all, [off]).text, /受众已经停用.*设置/);
  assert.equal(canTake(held, { draft: true }, off, all, [off]).ok, false);
  assert.equal(slotState(placementOf(held, off)).text, "受众已停用，没人能打开");
  assert.equal(sandboxRelease(held, [off]), null);
  assert.equal(baselineRevision(held, [off], "v3"), "");
  const production = { ...portal("production"), disabled: true };
  assert.equal(behind(item([at(gateway("sandbox"), "r2")]), [gateway("sandbox"), production]), false);
  assert.equal(needsAttention(held, [off]), false);
  assert.deepEqual(offered([item([])], [off, gateway("sandbox")]).map(dest => dest.kind), ["GATEWAY_ROUTE"]);
  assert.equal(offered([held], [off]).length, 1);
});

test("an audience added again is told apart, and the new target is the one offered", () => {
  const off = { ...portal("sandbox"), portal_key: "old", disabled: true };
  const on = { ...portal("sandbox"), target_id: "new", portal_key: "new" };
  assert.equal(destinationName(off, [off, on]), "沙箱文档（old，已停用）");
  assert.equal(destinationName(on, [off, on]), "沙箱文档（new）");
  assert.deepEqual(itemDestinations([off, on], item([])).map(dest => dest.target_id), ["new"]);
  assert.equal(itemDestinations([off, on], item([at(off, "r1")])).length, 2);
  const plan = planDestinations(item([at(off, "r1")]), [off, on], { releaseID: "r2" }, on);
  assert.deepEqual(plan.filter(choice => choice.checked).map(choice => choice.dest.target_id), ["new"]);
});

test("an access block stops what it covers, also on an empty slot", () => {
  const dest = portal("sandbox");
  const whole = item([], { blocks: [{ target_id: dest.target_id }] });
  assert.match(blockedBy(whole, dest, ""), /访问阻断.*安全评审人/);
  assert.equal(slotState(placementOf(whole, dest)).text, "还没有版本，已阻断访问");
  assert.equal(needsAttention(whole, [dest]), true);
  assert.equal(planDestinations(whole, [dest], { releaseID: "r1" }, dest)[0].disabled, true);
  assert.deepEqual(batchPlan("sandbox", [{ item: whole, destinations: [dest], permissions: all }]).skip.map(one => one.why),
    ["被访问阻断，需要安全评审人解除"]);
  const one = item([at(dest, "r2")], { blocks: [{ target_id: dest.target_id, release_id: "r1" }] });
  assert.match(blockedBy(one, dest, "r1"), /这个版本/);
  assert.equal(blockedBy(one, dest, "r2"), "");
  assert.equal(blockedBy(one, dest, ""), "");
  // A server without blocks says only that the slot is blocked.
  assert.match(blockedBy(item([at(dest, "r2", { blocked: true })]), dest, "r1"), /访问阻断/);
  // A partner portal never takes an external provider API: a block there is nothing to do.
  const partner = portal("sandbox", "partner");
  assert.equal(needsAttention(item([], { blocks: [{ target_id: partner.target_id }] }), [partner]), false);
});

test("a block is said as what it does: access on a portal, submissions on a gateway", () => {
  const dest = gateway("sandbox");
  const page = portal("sandbox");
  const blocks = [{ target_id: dest.target_id }, { target_id: page.target_id }];
  assert.equal(slotState(placementOf(item([], { blocks }), dest)).text, "还没有版本，已停止提交");
  assert.equal(slotState(placementOf(item([], { blocks }), page)).text, "还没有版本，已阻断访问");
  assert.equal(slotState(at(dest, "r1", { blocked: true })).text, "已停止提交");
  assert.equal(slotState(at(page, "r1", { blocked: true })).text, "已阻断访问");
  assert.equal(blockedBy(item([], { blocks }), dest), "已停止向网关提交，需要安全评审人恢复");
  assert.equal(blockedBy(item([], { blocks }), page), "被访问阻断，需要安全评审人解除");
  const one = item([], { blocks: [{ target_id: dest.target_id, release_id: "r1" }] });
  assert.match(blockedBy(one, dest, "r1"), /这个版本.*停止向网关提交/);
  for (const text of Object.values(blockWords("GATEWAY_ROUTE")).filter(value => typeof value === "string")) {
    assert.doesNotMatch(text, /访问/);
  }
  assert.equal(blockWords("GATEWAY_ROUTE").stop.label, "停止向网关提交");
  assert.match(blockWords("GATEWAY_ROUTE").stop.about("A"), /还没送出的会取消，已经送出的照常完成；网关上正在服务的流量不受影响/);
  assert.equal(blockWords("GATEWAY_ROUTE").lift.label, "恢复提交");
  assert.equal(blockWords("PORTAL").stop.label, "紧急停止访问");
});

test("the latest change of an asset is the newest of its revision, releases and destinations", () => {
  const changed = item([{ ...at(portal("sandbox"), "r1"), changed_at: "2026-12-21T08:00:00Z" }]);
  changed.asset.overview.latest_revision.created_at = "2026-12-21T07:00:00Z";
  assert.equal(changedAt(changed), Date.parse("2026-12-21T08:00:00Z"));
  changed.asset.overview.latest_revision.created_at = "2026-12-22T07:00:00Z";
  assert.equal(changedAt(changed), Date.parse("2026-12-22T07:00:00Z"));
  assert.equal(changedAt({ asset: { ...asset, overview: {} }, placements: null }), undefined);
});

test("a time is said as how long ago for a day, then as the date, with the year of another one", () => {
  const now = new Date(2026, 11, 22, 12, 0);
  const ago = minutes => agoText(new Date(now - minutes * 60000), now);
  assert.deepEqual([ago(0), ago(5), ago(59), ago(60), ago(23 * 60)], ["刚刚", "5 分钟前", "59 分钟前", "1 小时前", "23 小时前"]);
  assert.equal(agoText(new Date(2026, 10, 22, 3, 30), now), "11-22 03:30");
  assert.equal(shortTime(new Date(2025, 0, 2, 3, 4), now), "2025-01-02 03:04");
});

test("a range keeps what happened in it, and nothing without a time once it has an end", () => {
  const all = { since: null, before: null };
  const day = { since: new Date(100), before: new Date(200) };
  assert.equal(inRange(undefined, all), true);
  assert.equal(inRange(undefined, day), false);
  assert.deepEqual([99, 100, 199, 200].map(time => inRange(time, day)), [false, true, true, false]);
});

test("the page of a row follows the order of the table, with what has no time last", () => {
  const row = (id, name, when) => ({ id, item: { asset: { display_name: name, overview: {} }, placements: when
    ? [{ changed_at: when }] : [] } });
  const rows = [row("a", "服务 10"), row("b", "服务 2", "2026-12-01T00:00:00Z"), row("c", "服务 1", "2026-12-02T00:00:00Z")];
  const pages = sort => rows.map(one => pageOf(rows, sort, 1, one.id));
  assert.deepEqual(pages([]), [0, 1, 2]);
  assert.deepEqual(pages([{ id: "name", desc: false }]), [2, 1, 0]);
  assert.deepEqual(pages([{ id: "changed", desc: true }]), [2, 1, 0]);
  assert.deepEqual(pages([{ id: "changed", desc: false }]), [2, 0, 1]);
  assert.equal(pageOf(rows, [], 25, "x"), -1);
});

test("each page of the settings is offered to the roles that can use it, and old addresses still lead there", () => {
  const of = extra => ({ product: true, ...extra });
  assert.deepEqual(settingsPage("management", of({ owner: true, readsContracts: true })),
    { offered: ["product", "workspaces", "audiences", "ingress", "history"], id: "product" });
  assert.deepEqual(settingsPage("audit", of({ auditor: true })), { offered: ["audit"], id: "audit" });
  assert.deepEqual(settingsPage("audit", of({ securityReviewer: true })), { offered: ["security"], id: "security" });
  assert.deepEqual(settingsPage(undefined, of({ administrator: true })), { offered: ["product", "register"], id: "product" });
  // Before there is a product, an administrator can only register one.
  assert.deepEqual(settingsPage("management", { administrator: true, product: false }), { offered: ["register"], id: "register" });
  assert.deepEqual(settingsPage("history", of({})), { offered: [], id: "" });
});

test("a check that skipped rules is not said to have passed like one that ran them all", () => {
  const summary = { pass: 3, warn: 1, fail: 0, unknown: 0, not_run: 1, finding_count: 1 };
  assert.equal(draftCheckWords({ status: "PASS", summary }), "检查通过");
  assert.equal(draftCheckWords({ status: "UNKNOWN", summary }), "部分规则没执行，有警告");
});
