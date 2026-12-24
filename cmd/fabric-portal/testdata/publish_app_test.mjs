// Run by publish_test.go.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  applicationsOf, choose, countWords, covers, guess, mismatch, nameFrom, readingWords, rightsFor, runSteps, stepsOf, stepsWords,
} from "../web/publish-app-model.js";

const backend = (key, prefixes = ["/api"], more = {}) => ({
  backend_key: key, public_hostname: key + ".example.test", backend_service_ref: "service:apps/" + key,
  path_prefixes: prefixes, methods: [], handwritten_routes: [], ...more,
});
const description = (...backends) => ({ format: "idp-ingress-target/v1", gateway_pool: "ingress-test", gateway_environment: "TEST", backends });
const target = (backends, reading) => ({
  ingress_target_id: "t1", product_id: "p1", environment: "sandbox", configuration_version: 3, public_base_url: "https://api.example.test",
  backends, ...reading ? { gateway_reading: reading } : {},
});

test("the prefixes are those the server admits by", async () => {
  for (const item of JSON.parse(await readFile(new URL("prefix_cases.json", import.meta.url)))) {
    assert.equal(covers(item.prefixes, item.path), item.covered, item.prefixes + " " + item.path);
  }
});

test("the applications are those registered and those newly opened", () => {
  const registered = [backend("shop", ["/api"], { api_asset_id: "a1" }), backend("orders"), backend("gone")];
  const found = applicationsOf([target(registered, {
    differs: true, description: description(backend("shop"), backend("orders", ["/api", "/health"]), backend("pay")),
  })]);
  assert.deepEqual(found.map(item => [item.key, item.state, item.needsUpdate, item.closed]), [
    ["shop", "bound", false, false], ["orders", "unbound", true, false], ["gone", "unbound", false, true], ["pay", "new", true, false],
  ]);
  assert.equal(found[0].address, "https://api.example.test/shop");
  assert.deepEqual(found[1].scope.path_prefixes, ["/api", "/health"]);
  // Without a reading, what is registered is all there is.
  assert.deepEqual(applicationsOf([target(registered)]).map(item => item.needsUpdate || item.closed), [false, false, false]);
});

test("a gateway that was not read is said so", () => {
  assert.equal(readingWords(target([])), "");
  assert.match(readingWords(target([], { failure: { reason: "UNSUPPORTED" } })), /还不支持.*登记的内容/);
  assert.match(readingWords(target([], { description: description(), failure: { reason: "UNREACHABLE" } })), /读不到网关.*上次读到的/);
});

test("who may publish an application", () => {
  assert.equal(rightsFor({ state: "new" }, { owner: true }), "");
  assert.match(rightsFor({ state: "unbound" }, { author: true }), /产品负责人/);
  assert.equal(rightsFor({ state: "bound" }, { author: true }), "");
  assert.match(rightsFor({ state: "bound" }, {}), /契约作者/);
});

test("the application of a file is guessed only where it is plain", () => {
  const [shop, orders, all] = applicationsOf([target([backend("shop", ["/shop"]), backend("orders", ["/orders"]), backend("any", ["/"])])]);
  const paths = ["/shop/a", "/shop/b", "/shop/c"];
  assert.equal(guess([shop, orders], { paths }).entry, shop);
  assert.match(guess([shop, orders], { paths }).why, /3 个接口里有 3 个/);
  // A scope of everything holds any file; a name in the title decides.
  assert.equal(guess([shop, orders, all], { paths }).entry, shop);
  assert.equal(guess([orders, all], { paths, title: "Any API" }).entry, all);
  assert.match(guess([all], { paths, filename: "any.openapi.json" }).why, /文件名里有「any」/);
  const twins = applicationsOf([target([backend("shop")]), { ...target([backend("shop")]), ingress_target_id: "t2" }]);
  assert.equal(guess(twins, { paths: ["/api/a"], title: "shop" }), null);
  assert.equal(guess([orders], { paths, title: "orders" }), null);
  assert.equal(guess([shop], { paths: [] }), null);
});

test("what is said of the operations, and what a person chooses", () => {
  const outside = { method: "GET", path: "/x", published: false, why: "OUTSIDE_PATHS" };
  const inside = { method: "GET", path: "/api/a", published: true };
  const hidden = { method: "GET", path: "/api/_b", published: false, why: "INTERNAL" };
  assert.equal(countWords([outside, inside, hidden]), "读到 3 个接口：会发布 1 个，不发布 2 个");
  assert.equal(mismatch({ key: "shop" }, [outside, inside]), "");
  assert.match(mismatch({ key: "shop" }, [outside, outside, inside]), /3 个接口里有 2 个在它的开放范围之外/);
  let choices = choose({ leave_out: [], keep: [] }, inside, false);
  assert.deepEqual(choices, { leave_out: [{ method: "GET", path: "/api/a" }], keep: [] });
  choices = choose(choices, { ...inside, published: false, why: "CHOSEN" }, true);
  assert.deepEqual(choices, { leave_out: [], keep: [] });
  choices = choose(choices, hidden, true);
  assert.deepEqual(choices.keep, [{ method: "GET", path: "/api/_b" }]);
  // Left out again and put back, an internal one is kept again.
  choices = choose(choose(choices, { ...hidden, why: undefined }, false), { ...hidden, why: "CHOSEN" }, true);
  assert.deepEqual(choices, { leave_out: [], keep: [] });
  assert.equal(nameFrom("  Shop API ", "shop"), "Shop API");
  assert.equal(nameFrom("", "shop"), "shop");
});

// A Fabric of one product, answering what the steps ask.
function fabric({ backends, reading, fail = {} }) {
  const state = { target: target(backends, reading), assets: [], workspaces: [], memberships: [], revisions: [], checks: [], sent: [] };
  const refuse = (status, code) => Object.assign(new Error(code), { status, code });
  async function api(path, { data, method, post, withStatus } = {}) {
    const verb = method || (data || post ? "POST" : "GET");
    const [at] = path.split("?");
    const name = verb + " " + at.replace("/v1/products/p1", "");
    if (verb !== "GET") state.sent.push(name);
    const scripted = fail[name]?.shift();
    if (scripted) {
      scripted.before?.(state);
      throw refuse(scripted.status, scripted.code);
    }
    switch (name) {
      case "GET /ingress-targets/t1": return structuredClone(state.target);
      case "PUT /ingress-targets/t1/configuration":
        assert.equal(data.expected_version, state.target.configuration_version);
        state.target.backends = data.description.backends.map(item => ({
          ...item, api_asset_id: state.target.backends.find(old => old.backend_key === item.backend_key)?.api_asset_id,
        }));
        return state.target.configuration_version++;
      case "POST /workspaces": state.workspaces.push({ workspace_id: "w1", ...data }); return state.workspaces.at(-1);
      case "POST /workspaces/w1/memberships": return state.memberships.push(data);
      case "POST /assets":
        state.assets.push({ api_asset_id: "a1", origin: "IDP_OWNED", lifecycle: "TRIAL", ...data });
        return state.assets.at(-1);
      case "PUT /ingress-targets/t1/backends/shop/binding":
        assert.equal(data.expected_version, state.target.configuration_version);
        state.target.backends.find(item => item.backend_key === "shop").api_asset_id = data.api_asset_id;
        return state.target.configuration_version++;
      case "POST /assets/a1/revisions": {
        const content = data.files[0].content_base64;
        const status = state.revisions.includes(content) ? 200 : 201;
        if (status === 201) state.revisions.push(content);
        const body = { revision_id: "r" + (state.revisions.indexOf(content) + 1), revision_sequence: state.revisions.indexOf(content) + 1 };
        return withStatus ? { status, body } : body;
      }
      case "POST /assets/a1/revisions/r1/check-runs": return state.checks.push(1);
    }
    throw new Error("unexpected " + name);
  }
  const list = async path => {
    const name = path.replace("/v1/products/p1", "");
    if (name === "/assets") return state.assets;
    if (name === "/workspaces") return state.workspaces;
    if (name === "/workspaces/w1/memberships") return state.memberships;
    if (name === "/assets/a1/revisions/r1/check-runs") return state.checks;
    throw new Error("unexpected list " + name);
  };
  return { state, api, list };
}

const principal = { issuer: "https://id.example.test", subject: "me" };
const upload = { entrypoint: "openapi.json", files: [{ path: "openapi.json", content_base64: "e30=" }] };

async function publish(fake, entry) {
  const heard = [];
  const made = await runSteps({ ...fake, entry, owner: true, principal, name: "Shop", upload }, (step, state, note) => {
    if (state !== "running") heard.push([step.id, state, note]);
  });
  return { made, heard };
}

test("a new application is set up once, however often the steps are run", async () => {
  const reading = { differs: true, description: description(backend("shop")) };
  const fake = fabric({ backends: [], reading, fail: {
    "PUT /ingress-targets/t1/backends/shop/binding": [{ status: 503, code: "DEPENDENCY_UNAVAILABLE" }],
  } });
  const [entry] = applicationsOf([fake.state.target]);
  assert.deepEqual(stepsOf(entry, { owner: true }).map(step => step.id),
    ["update", "workspace", "roles", "asset", "bind", "import", "check"]);
  assert.match(stepsWords(entry, { owner: true }), /建工作区、给你维护人、作者、发布人三个角色、登记 API、接上应用、导入契约。/);

  const first = await publish(fake, entry);
  assert.equal(first.made, null);
  assert.deepEqual(first.heard.at(-1).slice(0, 2), ["bind", "failed"]);
  // As after the page was read again: the same entry, nothing kept.
  const second = await publish(fake, entry);
  assert.equal(second.made.assetID, "a1");
  assert.equal(second.made.revisionID, "r1");
  const third = await publish(fake, applicationsOf([fake.state.target])[0]);
  assert.equal(third.made.created, false);
  assert.equal(fake.state.workspaces.length, 1);
  assert.equal(fake.state.assets.length, 1);
  assert.equal(fake.state.memberships.length, 3);
  assert.equal(fake.state.revisions.length, 1);
  assert.equal(fake.state.checks.length, 1);
  assert.equal(fake.state.sent.filter(name => name.endsWith("/configuration")).length, 1);
});

test("what somebody else changed meanwhile is read and tried again, once", async () => {
  const moved = { status: 412, code: "PRECONDITION_FAILED", before: state => state.target.configuration_version++ };
  const fake = fabric({ backends: [backend("shop")], fail: {
    "PUT /ingress-targets/t1/backends/shop/binding": [moved],
    "POST /workspaces": [{ status: 409, code: "WORKSPACE_KEY_TAKEN", before: state => state.workspaces.push({ workspace_id: "w1", workspace_key: "shop" }) }],
  } });
  const { made, heard } = await publish(fake, applicationsOf([fake.state.target])[0]);
  assert.equal(made.assetID, "a1");
  assert.ok(heard.every(step => step[1] === "done"));

  const twice = fabric({ backends: [backend("shop")], fail: { "PUT /ingress-targets/t1/backends/shop/binding": [moved, { ...moved }] } });
  assert.equal((await publish(twice, applicationsOf([twice.state.target])[0])).made, null);
});

test("a key taken by another kind of API stops with what to do", async () => {
  const fake = fabric({ backends: [backend("shop")] });
  fake.state.assets.push({ api_asset_id: "x", asset_key: "shop", origin: "EXTERNAL_PROVIDER", api_kind: "HTTP" });
  const { made, heard } = await publish(fake, applicationsOf([fake.state.target])[0]);
  assert.equal(made, null);
  assert.match(heard.at(-1)[2], /不是自有的 HTTP API/);
  assert.deepEqual(fake.state.sent, []);
});

test("an API that is already registered is only joined", () => {
  const entry = { state: "unbound", assetID: "a1" };
  assert.deepEqual(stepsOf(entry, { owner: true }).map(step => step.id), ["roles", "bind", "import", "check"]);
});
