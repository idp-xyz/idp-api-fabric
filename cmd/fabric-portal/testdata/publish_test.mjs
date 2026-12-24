// The choices and words of a publication that need no page to be decided.
// Run by TestPortalPageLogic, or: node --test cmd/fabric-portal/testdata/publish_test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  outcomeUnknown, publishBody, refusalWords, retryKey, routeProgress, suggestVersion, versionCheck,
} from "../web/publish.js";
import { waivableNow } from "../web/checks.js";

const release = (id, version, revision, day) => ({ release_id: id, version, revision_id: revision, prepared_at: "2026-12-" + day + "T00:00:00Z" });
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

test("a route is followed through the operations of this publish only", () => {
  const taken = { operation_id: "o1", release_id: "a", status: "SUBMITTED", gateway_state: "ACTIVE", desired_digest: "d", observed_digest: "d" };
  const progress = (latest, extra = {}, stopped = false) =>
    routeProgress({ latest_submission: latest, ...extra }, new Set(["o1"]), "a", stopped);
  assert.equal(progress(taken).state, "done");
  assert.equal(progress({ ...taken, operation_id: "o2" }).state, "replaced");
  assert.equal(progress({ ...taken, status: "PENDING", gateway_state: undefined, attempts: 0 }).state, "waiting");
  assert.equal(progress({ ...taken, status: "PENDING", attempts: 0 }, {}, true).state, "failed");
  const waiting = extra => progress({ ...taken, status: "PENDING", gateway_state: undefined, ...extra }).label;
  assert.equal(waiting({ attempts: 0 }), "排队中");
  assert.equal(waiting({ attempts: 1 }), "正在交给网关", "the first send is no retry");
  assert.equal(waiting({ attempts: 1, last_error: "no answer" }), "正在重试");
  assert.equal(progress({ ...taken, gateway_state: "STAGED" }).state, "running");
  assert.equal(progress({ ...taken, observed_digest: "e" }).state, "failed");
  const refused = progress({ ...taken, status: "REJECTED", gateway_state: undefined, last_error: "publish_in_progress" });
  assert.deepEqual([refused.state, refused.said], ["failed", "publish_in_progress"]);
  assert.doesNotMatch(refused.reason, /publish_in_progress/);
  assert.equal(progress({ ...taken, status: "UNSENT_SUPERSEDED" }, { in_effect_release_id: "a" }).state, "done");
});

test("a refusal is said in words, and an unknown one says so", () => {
  assert.ok(refusalWords("GATEWAY_TARGET_PAUSED").known);
  assert.ok(refusalWords("PUBLISH_REASON_REQUIRED").known);
  assert.match(refusalWords("PUBLICATION_TARGET_NOT_FOUND").text, /受众配置/);
  assert.match(refusalWords("AUDIENCE_CONFIG_NOT_FOUND").title, /停用/);
  assert.match(refusalWords("RELEASE_VERSION_CONFLICT", { version: "1.0.0" }).title, /1\.0\.0/);
  assert.equal(refusalWords("SOMETHING_NEW").known, false);
});

test("the reasons for rules are asked for before publishing where the check compared the same", () => {
  const rule = (rule_id, status, waivable = true) => ({ rule_id, status, waivable });
  const check = (outcomes, revision_id) => ({ outcomes, check_run: revision_id ? { compatibility: { baseline: { revision_id } } } : {} });
  const open = [rule("a", "PASS"), rule("b", "FAIL"), rule("c", "UNKNOWN")];
  const asked = (...given) => waivableNow(...given).map(item => item.rule_id);
  assert.deepEqual(asked(check(open, "r1"), "r1"), ["b", "c"]);
  assert.deepEqual(asked(check(open)), ["b", "c"], "nothing is served there yet");
  assert.deepEqual(asked(check(open), ""), ["b", "c"]);
  assert.deepEqual(asked(check(open, "r1"), "r2"), [], "another version is served since");
  assert.deepEqual(asked(check(open), "r2"), [], "the check compared with nothing");
  assert.deepEqual(asked(check(open, "r1")), [], "what it compared with is not served any more");
  assert.deepEqual(asked(check([...open, rule("d", "FAIL", false)], "r1"), "r1"), [], "a rule that nothing waives stops it");
  assert.deepEqual(asked(check([rule("a", "PASS")], "r1"), "r1"), []);
});
