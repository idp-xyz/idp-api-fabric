// The choices and words of the publish page that need no page to be decided.
// Run by TestPublishPageLogic, or: node --test cmd/fabric-portal/testdata/publish_test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buttonLabel, chooseDefaults, gatewayServes, outcomeUnknown, publishBody, refusalWords, retryKey, routeProgress, suggestVersion,
  versionCheck,
} from "../web/publish.js";

const release = (id, version, revision, day) => ({ release_id: id, version, revision_id: revision, prepared_at: "2026-12-" + day + "T00:00:00Z" });
const revisions = [{ revision_id: "r1", revision_sequence: 1 }, { revision_id: "r2", revision_sequence: 2 }];
const gateway = (releaseID, blocked = false) => ({ kind: "GATEWAY_ROUTE", releaseID, blocked, targetID: "g", generation: 3 });
const portal = releaseID => ({ kind: "PORTAL", releaseID, targetID: "p", generation: 1 });

test("the suggested version raises the last number of the latest release", () => {
  assert.equal(suggestVersion([]), "");
  assert.equal(suggestVersion([release("a", "1.0.0", "r1", "01"), release("b", "v2.3.9", "r1", "02")]), "v2.3.10");
  assert.equal(suggestVersion([release("a", "1.0.1", "r1", "01"), release("b", "1.0.0", "r1", "02")]), "1.0.2");
  assert.equal(suggestVersion([release("a", "2026-spring", "r1", "01")]), "");
});

test("a version is checked before it is sent", () => {
  const releases = [release("a", "1.0.0", "r1", "01")];
  assert.ok(versionCheck("", releases, "r2", "").error);
  assert.ok(versionCheck("-1", releases, "r2", "").error);
  assert.match(versionCheck("1.0.0", releases, "r2", "").error, /用过/);
  assert.match(versionCheck("1.0.0", releases, "r1", "").note, /沿用/);
  assert.equal(versionCheck("1.0.1", releases, "r2", "").error, undefined);
});

test("the form opens on a new contract unless what is served is the newest", () => {
  const releases = [release("a", "1.0.0", "r1", "01"), release("b", "1.0.1", "r2", "02")];
  const mode = (destinations, author = true) => chooseDefaults({ revisions, releases, destinations, author }).mode;
  assert.equal(chooseDefaults({ revisions, releases, destinations: [], author: true }).revisionID, "r2");
  assert.equal(mode([gateway("a"), portal("b")]), "new");
  assert.equal(mode([gateway("b"), portal("")]), "new");
  assert.equal(mode([gateway("b"), portal("b")]), "again");
  assert.equal(mode([portal("b")]), "new");
  assert.equal(mode([gateway("b", true)]), "new");
  assert.equal(mode([gateway("a")], false), "again");
  assert.equal(mode([gateway("")], false), "");
});

test("the request names each destination from the generation read", () => {
  assert.deepEqual(publishBody({ revisionID: "r2", version: " 1.0.1 ", reason: " ", destinations: [gateway("a"), portal("a")] }), {
    revision_id: "r2", version: "1.0.1",
    destinations: [{ kind: "GATEWAY_ROUTE", target_id: "g", expected_generation: 3 }, { kind: "PORTAL", target_id: "p", expected_generation: 1 }],
  });
  const waivers = [{ rule_id: "F04-GOV-013", reason: "agreed" }];
  assert.deepEqual(publishBody({ revisionID: "r2", version: "1", reason: "why", waivers, destinations: [] }),
    { revision_id: "r2", version: "1", destinations: [], reason: "why", waivers });
});

test("the key stays with the request and changes with it", () => {
  let next = 0;
  const key = () => String(++next);
  const first = retryKey(undefined, "/publish", { version: "1" }, key);
  assert.equal(retryKey(first, "/publish", { version: "1" }, key).key, "1");
  assert.equal(retryKey(first, "/publish", { version: "2" }, key).key, "2");
  assert.ok(outcomeUnknown(new Error("no answer")));
  assert.ok(outcomeUnknown({ status: 503 }));
  assert.ok(!outcomeUnknown({ status: 409 }));
});

test("the button follows the choice", () => {
  assert.equal(buttonLabel("new", [gateway(""), portal("")]), "发布到网关和文档门户");
  assert.equal(buttonLabel("new", [portal("")]), "发布到文档门户");
  assert.equal(buttonLabel("again", [gateway("a")]), "重新下发到网关");
  assert.equal(buttonLabel("new", []), "先选择发到哪里");
});

test("a route is followed through the operations of this publish only", () => {
  const taken = { operation_id: "o1", release_id: "a", status: "SUBMITTED", gateway_state: "ACTIVE", desired_digest: "d", observed_digest: "d" };
  const progress = (latest, extra = {}, stopped = false) =>
    routeProgress({ latest_submission: latest, ...extra }, new Set(["o1"]), "a", stopped);
  assert.equal(progress(taken).state, "done");
  assert.equal(progress({ ...taken, operation_id: "o2" }).state, "replaced");
  assert.equal(progress({ ...taken, status: "PENDING", gateway_state: undefined, attempts: 0 }).state, "waiting");
  assert.equal(progress({ ...taken, status: "PENDING", attempts: 0 }, {}, true).state, "failed");
  assert.equal(progress({ ...taken, gateway_state: "STAGED" }).state, "running");
  assert.equal(progress({ ...taken, observed_digest: "e" }).state, "failed");
  const refused = progress({ ...taken, status: "REJECTED", gateway_state: undefined, last_error: "publish_in_progress" });
  assert.deepEqual([refused.state, refused.said], ["failed", "publish_in_progress"]);
  assert.doesNotMatch(refused.reason, /publish_in_progress/);
  assert.equal(progress({ ...taken, status: "UNSENT_SUPERSEDED" }, { in_effect_release_id: "a" }).state, "done");
});

test("what a gateway serves counts the routes that did not take effect", () => {
  const ok = { in_effect_release_id: "a", latest_submission: { release_id: "a", gateway_state: "ACTIVE", desired_digest: "d", observed_digest: "d" } };
  const slot = (summary, routes) => ({ active_release_id: "a", route_summary: summary, routes });
  const version = () => "1.0.0";
  assert.equal(gatewayServes({ routes: [] }, version), "还没有发布过");
  assert.equal(gatewayServes(slot("ALL_ACTIVE", [ok, ok]), version), "版本 1.0.0，2 条路由全部生效");
  assert.match(gatewayServes(slot("NEEDS_ATTENTION", [ok, { in_effect_release_id: "a" }]), version), /1 条没有更新成功/);
  assert.match(gatewayServes(slot("NEEDS_ATTENTION", [ok]), version), /全部生效/);
});

test("a refusal is said in words, and an unknown one says so", () => {
  assert.ok(refusalWords("GATEWAY_TARGET_PAUSED").known);
  assert.match(refusalWords("RELEASE_VERSION_CONFLICT", { version: "1.0.0" }).title, /1\.0\.0/);
  assert.equal(refusalWords("SOMETHING_NEW").known, false);
});
