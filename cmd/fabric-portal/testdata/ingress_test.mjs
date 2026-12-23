// Run by publish_test.go: what the pages of an ingress decide without a page.
import assert from "node:assert/strict";
import { test } from "node:test";

import { columns, destinationName, destinationsOf, planDestinations, slotState } from "../web/board-model.js";
import {
  closuresOf, excerptChanges, freeBackends, previewSummary, previewVerdict, problemWords, readExcerpt, splitClosure,
} from "../web/ingress-model.js";
import { takers } from "../web/map-model.js";
import { destinationBodies, setProgress } from "../web/publish.js";

const asset = { api_asset_id: "a", origin: "IDP", api_kind: "HTTP", display_name: "订单", asset_key: "orders" };
const ingress = {
  kind: "GATEWAY_INGRESS", target_id: "i", environment: "sandbox", gateway_pool: "ingress-test", gateway_key: "edge",
  backends: [{ backend_key: "orders", public_hostname: "o.test", api_asset_id: "a" }],
};
const releases = [
  { release_id: "r2", revision_id: "v2", version: "1.1.0", prepared_at: "2026-12-20T00:00:00Z" },
  { release_id: "r1", revision_id: "v1", version: "1.0.0", prepared_at: "2026-12-01T00:00:00Z" },
];
const submission = (release, extra = {}) => ({
  operation_id: "o", action: "ACTIVATE", release_id: release, status: "SUBMITTED", gateway_state: "ACTIVE", desired_digest: "d",
  observed_digest: "d", route_count: 3, problems: [], problem_count: 0, ...extra,
});
const at = (release, set = {}, extra = {}) => ({
  kind: "GATEWAY_INGRESS", target_id: "i", generation: 1, visibility: "ACTIVE", active_release_id: release, blocked: false,
  ingress: { backend_key: "orders", ...set }, ...extra,
});
const item = placements => ({ asset, releases, placements });
const refusal = [{ reason: "handwritten_route_would_close", method: "GET", path: "/a b" }];

test("an environment has one gateway column, for routes and ingress alike", () => {
  const [column] = columns([ingress]);
  assert.deepEqual([column.kind, column.name, destinationName(ingress)], ["GATEWAY", "沙箱网关", "沙箱入口"]);
  assert.deepEqual(destinationsOf([ingress], asset, column), [ingress]);
  assert.deepEqual(destinationsOf([ingress], { ...asset, api_asset_id: "b" }, column), []);
  const [only] = takers(item([]), { assetID: "a", releaseID: "r1" }, column, { publisher: true }, [ingress]);
  assert.equal(only.answer.ok, true);
});

test("a cell of an ingress says what serves callers", () => {
  const say = (placement, ...rest) => slotState(placement, item([placement], ...rest)).text;
  assert.equal(say(at("r2", { in_effect_release_id: "r2", route_count: 129, latest_submission: submission("r2", { route_count: 129 }) })), "已生效，129 条路由");
  assert.equal(say(at("r2", { in_effect_release_id: "r1", latest_submission: submission("r2", { status: "PENDING" }) })), "正在换上");
  assert.equal(say(at("r2", { in_effect_release_id: "r1", latest_submission: submission("r2", { status: "REJECTED" }) })), "没有换上，仍是 1.0.0");
  assert.equal(say(at("r2", { serving: { source: "HANDWRITTEN", route_count: 5 },
    latest_submission: submission("r2", { status: "REJECTED" }) })), "没有换上，仍是手写的路由");
  assert.equal(say(at("", { serving: { source: "HANDWRITTEN", route_count: 129 } }, { generation: 0, visibility: "EMPTY" })),
    "现在是网关上手写的 129 条");
  assert.equal(say(at("", { latest_submission: submission("r2", { action: "WITHDRAW", gateway_state: "REVOKED" }) },
    { visibility: "WITHDRAWN" })), "已撤下");
});

test("routes closed by a refusal are agreed to in a publication sent alone", () => {
  const placement = at("r2", { latest_submission: submission("r2", { status: "REJECTED", problems: refusal, problem_count: 1 }) });
  const [choice] = planDestinations(item([placement]), [ingress], { releaseID: "r2" }, ingress);
  assert.deepEqual([choice.again, choice.checked, choice.disabled], [true, true, false]);
});

test("a set is followed to the end of what the gateway did with it", () => {
  const ids = new Set(["o"]);
  const state = latest => setProgress(latest, ids, "r2").state;
  assert.equal(state(submission("r2")), "done");
  assert.equal(state(submission("r2", { status: "PENDING" })), "waiting");
  assert.equal(state(submission("r2", { gateway_state: "PUBLISHING" })), "running");
  assert.equal(state(submission("r2", { gateway_state: "FAILED" })), "failed");
  assert.equal(state(submission("r2", { operation_id: "later" })), "replaced");
  assert.equal(state(submission(undefined, { action: "WITHDRAW" })), "running");
  assert.equal(state(submission(undefined, { action: "WITHDRAW", gateway_state: "REVOKED" })), "done");
  assert.match(setProgress(submission("r2", { status: "REJECTED", last_error: "path_not_opened", problem_count: 1 }), ids, "r2").reason,
    /没有向这个应用开放这个路径/);
});

test("only an ingress is sent what was agreed to close", () => {
  assert.deepEqual(destinationBodies([{ kind: "PORTAL", targetID: "p", generation: 2 },
    { kind: "GATEWAY_INGRESS", targetID: "i", generation: 0, closures: ["GET /a"] }]), [
    { kind: "PORTAL", target_id: "p", expected_generation: 2 },
    { kind: "GATEWAY_INGRESS", target_id: "i", expected_generation: 0, acknowledged_closures: ["GET /a"] },
  ]);
});

test("what stands against a preview stops the publication until it is answered", () => {
  const preview = { problems: [], problem_count: 0, handwritten_closures: ["GET /a", "POST /a"] };
  assert.equal(previewVerdict(preview, new Set(["GET /a"])).why, "还有 1 条手写路由没有同意关掉");
  assert.equal(previewVerdict(preview, new Set(preview.handwritten_closures)).why, "");
  const broken = { problems: [...refusal, { reason: "no_routes" }], problem_count: 2, handwritten_closures: [] };
  assert.equal(previewVerdict(broken).count, 1);
  assert.deepEqual(closuresOf(refusal), ["GET /a b"]);
  assert.deepEqual(splitClosure("GET /a b"), { method: "GET", path: "/a b" });
  assert.equal(previewSummary({ opened: [1, 2, 3], closed: [1], kept_count: 125 }), "新开 3 个，关掉 1 个，其余 125 个不变。");
  assert.equal(problemWords("a_new_word").wrong, "网关没有接受：a_new_word");
});

const backend = {
  backend_key: "orders", public_hostname: "o.test", backend_service_ref: "svc", path_prefixes: ["/"], methods: [],
  handwritten_routes: [{ path: "/a", methods: ["GET"] }],
};
const excerpt = extra => JSON.stringify({
  format: "idp-ingress-target/v1", gateway_pool: "ingress-prod", gateway_environment: "PROD", backends: [backend], ...extra,
});

test("an excerpt is read before it is saved", () => {
  assert.equal(readExcerpt(excerpt()).environment, "production");
  for (const wrong of ["{", "{}", excerpt({ gateway_pool: "egress" }), excerpt({ backends: [] }), excerpt({ backends: [{}] })]) {
    assert.ok(readExcerpt(wrong).error, wrong);
  }
  assert.deepEqual(excerptChanges([{ ...backend, api_asset_id: "a" }], [{ ...backend, methods: ["GET"] }]), ["应用 orders 有变化"]);
  assert.deepEqual(excerptChanges([{ ...backend, api_asset_id: "a" }], []), ["去掉应用 orders（它接着 API，去不掉）"]);
  assert.deepEqual(freeBackends([{ environment: "production", backends: [backend, { api_asset_id: "a" }] }], "production")
    .map(entry => entry.backend.backend_key), ["orders"]);
});
