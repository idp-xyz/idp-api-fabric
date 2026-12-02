"""P0 of ADR-0009: Fabric's own worker in place of the stand-in client of the
gateway's loopback suite, against the real gateway-fabric, gateway-authz and
agentgateway 1.7.0 of gateway commit 2d86c43.

The gateway stack is brought up by the gateway's own run.py (prepare, boot),
unchanged except that the loopback upstream name of /etc/hosts is taken in
lower case, as DNS names compare without case. Fabric registers its gateway route target from
the pool-base that run.py writes, gateway-fabric is started with Fabric's
target_id, and the Fabric API and worker of this branch do the publishing.
Not an acceptance pass.
"""
import argparse
import base64
import importlib.util
import tempfile
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

FABRIC_ROOT = Path(__file__).resolve().parents[3]
BIN = Path(os.environ.get("FABRIC_BIN", FABRIC_ROOT / "bin"))
API = os.environ.get("FABRIC_API", "http://127.0.0.1:8080")
ISSUER = os.environ.get("FABRIC_ISSUER", "http://127.0.0.1:9450")
RUN_PY = Path(os.environ.get("GATEWAY_REPO", FABRIC_ROOT.parent / "idp-gateway")) / "tests/integration/fabric/run.py"
APP_DSN = os.environ.get("IDP_FABRIC_POSTGRES_DSN", "")
OWNER = os.environ.get("FABRIC_OWNER", "alice")
PUBLISHER = os.environ.get("FABRIC_PUBLISHER", "dana")
LOGS = Path(tempfile.mkdtemp(prefix="fabric-gateway-p0-"))
STAMP = str(int(time.time()))[-6:]
results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("PASS " if ok else "FAIL ") + name + (f" — {detail}" if detail and not ok else ""), flush=True)


def token(sub):
    return subprocess.check_output([str(BIN / "fabric-devidp"), "mint", "-sub", sub, "-issuer", ISSUER, "-ttl", "2h"], text=True).strip()


def call(method, path, sub, body=None, headers=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(API + path, data=data, method=method)
    req.add_header("Authorization", "Bearer " + token(sub))
    if data:
        req.add_header("Content-Type", "application/json")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def must(result, want):
    status, body = result
    if status != want:
        raise SystemExit(f"Fabric answered {status} {body}, want {want}")
    return body


CONTRACT = """openapi: 3.1.2
info: {title: WanB Express through the egress gateway, version: v1}
x-idp-provider-auth: {auth_scheme: API_KEY, credential_in: header, credential_name: Authorization, scheme_prefix: Hc-OweDeveloper}
security: [{token: []}]
paths:
  /providers/wanbexpress/v1/whoami:
    get:
      operationId: whoami.get
      responses:
        '200': {description: OK}
  /providers/wanbexpress/v1/parcels:
    post:
      operationId: parcels.create
      responses:
        '201': {description: Created}
  /providers/wanbexpress/v1/parcels/{parcel_id}:
    parameters:
      - {name: parcel_id, in: path, required: true, schema: {type: string}}
    get:
      operationId: parcels.get
      responses:
        '200': {description: OK}
    delete:
      operationId: parcels.delete
      responses:
        '204': {description: Deleted}
components:
  securitySchemes:
    token: {type: http, scheme: bearer}
"""


def fabric_release(product, workspace):
    asset = must(call("POST", f"/v1/products/{product}/assets", PUBLISHER, {
        "workspace_id": workspace, "asset_key": "wanb-p0-" + STAMP, "display_name": "WanB Express P0 " + STAMP,
        "domain_key": "carriers", "api_kind": "HTTP", "origin": "EXTERNAL_PROVIDER", "provider_id": "wanbexpress"}), 201)
    asset_path = f"/v1/products/{product}/assets/{asset['api_asset_id']}"
    upload = {"entrypoint": "openapi.yaml", "files": [{"path": "openapi.yaml", "content_base64": base64.b64encode(CONTRACT.encode()).decode()}]}
    revision = must(call("POST", asset_path + "/revisions", PUBLISHER, upload), 201)
    check_run = must(call("POST", asset_path + f"/revisions/{revision['revision_id']}/check-runs", PUBLISHER), 201)["check_run"]
    release = must(call("POST", asset_path + "/releases", PUBLISHER, {
        "revision_id": revision["revision_id"], "check_run_id": check_run["check_run_id"], "version": "1.0.0"}), 201)
    return asset["api_asset_id"], release["release_id"], check_run["check_run_id"]


def register_target(product, asset, base, key):
    routes = [{"operation_id": r["operation_id"], "method": r["method"], "intent_id": r["intent_id"], "logical_path": r["logical_path"],
               "authz_profile": r["authz_profile"], "policy_bundle_ref": r["policy_bundle_ref"]} for r in base["routes"]]
    provider = base["provider"]
    return must(call("POST", f"/v1/products/{product}/gateway-route-targets", OWNER, {
        "api_asset_id": asset, "gateway_key": key, "gateway_pool": base["pool"]["name"],
        "gateway_environment": base["pool"]["environment"], "environment": "sandbox", "provider_id": provider["provider_id"],
        "gateway_generation": 0, "configuration": {
            "credential_binding_ref": provider["credential_binding_ref"], "upstream_hostname": provider["upstream_host"],
            "upstream_port": provider["upstream_port"], "upstream_tls": base["routes"][0]["upstream_tls"], "routes": routes}}), 201)


def slot_state(product, target, asset):
    return must(call("GET", f"/v1/products/{product}/gateway-route-targets/{target}/assets/{asset}", PUBLISHER), 200)


def wait_summary(product, target, asset, wanted, seconds):
    deadline = time.time() + seconds
    while time.time() < deadline:
        slot = slot_state(product, target, asset)
        if slot["route_summary"] in wanted:
            return slot
        time.sleep(2)
    return slot_state(product, target, asset)


def worker(gw, key, cert):
    pki = gw.WORK / "pki"
    env = {k: v for k, v in os.environ.items() if "proxy" not in k.lower()}
    env.update({
        "IDP_FABRIC_POSTGRES_DSN": APP_DSN,
        "IDP_FABRIC_GATEWAYS": json.dumps({key: {"url": f"https://127.0.0.1:{gw.FABRIC}", "server_name": gw.FABRIC_NAME,
                                                 "ca_file": str(gw.WORK / "tls" / "ca.crt")}}),
        "IDP_FABRIC_GATEWAY_CLIENT_CERT": str(pki / f"{cert}.crt"), "IDP_FABRIC_GATEWAY_CLIENT_KEY": str(pki / f"{cert}.key"),
    })
    log = open(LOGS / f"worker-{cert}.log", "w")
    return subprocess.Popen([str(BIN / "fabric-worker")], env=env, stdout=log, stderr=subprocess.STDOUT)


def main():
    spec = importlib.util.spec_from_file_location("gateway_run", RUN_PY)
    gw = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(gw)
    found = gw.loopback_name
    gw.HOST_NAME = re.compile(gw.HOST_NAME.pattern, re.IGNORECASE)
    gw.loopback_name = lambda: (lambda name, ip: (name.lower(), ip))(*found())
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("product", help="a product whose owner is FABRIC_OWNER")
    parser.add_argument("workspace", help="a workspace of it where FABRIC_PUBLISHER is maintainer, author and publisher")
    args = parser.parse_args()
    if not APP_DSN:
        raise SystemExit("IDP_FABRIC_POSTGRES_DSN is the application role's DSN of the database fabric-api uses")
    product, workspace = args.product, args.workspace
    workers = []
    try:
        gw.prepare()
        base = json.loads((gw.WORK / "pool-base.json").read_text())
        asset, release, check_id = fabric_release(product, workspace)
        key = "egress-test-wanb-" + STAMP
        target = register_target(product, asset, base, key)
        target_id = target["gateway_route_target_id"]
        gw.TARGET = target["gateway_target_ref"]
        gw.boot(gw.WORK / "policy.json", gw.WORK / "policy.json", gw.WORK / "bindings.json")
        print("gateway stack up; target_id", gw.TARGET, flush=True)

        before = gw.gateway_call("GET", "/providers/wanbexpress/v1/parcels/ABC123")
        check("P0-01 before Fabric publishes, parcels is not routed", before["status"] == 404, before)

        # A worker whose identity the gateway does not know pauses the target.
        workers.append(worker(gw, key, "other"))
        slots = f"/v1/products/{product}/gateway-route-targets/{target_id}/assets/{asset}"
        op = must(call("POST", slots + "/operations", PUBLISHER, {"action": "ACTIVATE", "expected_generation": 0, "release_id": release},
                       {"Idempotency-Key": "p0-activate-" + STAMP}), 200)
        paused = wait_summary(product, target_id, asset, {"NEEDS_ATTENTION"}, 30)
        check("P0-02 a wrong workload identity is 401 and pauses the target", paused.get("paused") == "IDENTITY_REJECTED", paused)
        workers.pop().terminate()

        # The owner resumes at the generation the gateway holds; Fabric's
        # worker hands the four routes over one at a time.
        must(call("POST", f"/v1/products/{product}/gateway-route-targets/{target_id}/resumption", OWNER,
                  {"gateway_generation": 0, "reason": "P0: generation 0 confirmed from the fresh state directory"}), 200)
        workers.append(worker(gw, key, "fabric-client"))
        done = wait_summary(product, target_id, asset, {"ALL_ACTIVE", "NEEDS_ATTENTION"}, 300)
        states = [(r["operation_id"], r.get("latest_submission", {}).get("status"), r.get("latest_submission", {}).get("gateway_state"))
                  for r in done["routes"]]
        check("P0-03 every route ACTIVE with equal digests (ALL_ACTIVE)", done["route_summary"] == "ALL_ACTIVE", json.dumps(done)[:1500])
        digests = [(r["latest_submission"].get("desired_digest"), r["latest_submission"].get("observed_digest")) for r in done["routes"] if r.get("latest_submission")]
        check("P0-04 each route read back with non-empty equal digests", digests and all(d and d == o for d, o in digests), digests)
        tgt = must(call("GET", f"/v1/products/{product}/gateway-route-targets/{target_id}", PUBLISHER), 200)
        check("P0-05 Fabric's known generation is the gateway's: 4", tgt["gateway_generation"] == 4, tgt.get("gateway_generation"))
        state = json.loads((gw.WORK / "state" / "state.json").read_text())
        check("P0-06 gateway-fabric holds generation 4", state.get("generation") == 4, state.get("generation"))
        recorded = {r["approval_ref"] for r in state.get("active", [])}
        check("P0-06b the gateway recorded Fabric's release and check as the approval",
              recorded == {f"fabric-release:{release}/check-run:{check_id}"}, recorded)
        after = gw.gateway_call("GET", "/providers/wanbexpress/v1/parcels/ABC123")
        check("P0-07 after Fabric publishes, parcels answers through the pool", after["status"] == 200, after)
        print("route states", states, flush=True)

        # A resubmission with nothing to hand over is refused by Fabric; a
        # generation Fabric counts wrong is 409 at the gateway and pauses.
        again = call("POST", slots + "/operations", PUBLISHER, {"action": "RESUBMIT", "expected_generation": 1, "reason": "P0 replay"},
                     {"Idempotency-Key": "p0-resubmit-" + STAMP})
        check("P0-08 RESUBMIT with every route in effect is RELEASE_ALREADY_ACTIVE", again[0] == 409 and again[1].get("error_code") == "RELEASE_ALREADY_ACTIVE", again)
        must(call("POST", f"/v1/products/{product}/gateway-route-targets/{target_id}/resumption", OWNER,
                  {"gateway_generation": 1, "reason": "P0: a wrong generation on purpose"}), 200)
        version = must(call("GET", f"/v1/products/{product}/gateway-route-targets/{target_id}", OWNER), 200)
        config = version["configuration"]
        config["routes"] = [{k: r[k] for k in ("operation_id", "method", "intent_id", "logical_path", "authz_profile", "policy_bundle_ref")}
                            for r in config["routes"]]
        config["routes"][0]["authz_profile"] = "provider-account-allowlist-v2"
        must(call("PUT", f"/v1/products/{product}/gateway-route-targets/{target_id}/configuration", OWNER,
                  {"expected_configuration_version": version["configuration_version"], "configuration": config}), 200)
        # RESUBMIT queues nothing while every line is ACTIVE with the release;
        # a release of the same contract under a new version does.
        asset_path = f"/v1/products/{product}/assets/{asset}"
        revisions = must(call("GET", asset_path + "/revisions", PUBLISHER), 200)["items"]
        second = must(call("POST", asset_path + "/releases", PUBLISHER, {
            "revision_id": revisions[0]["revision_id"], "check_run_id": check_id, "version": "1.0.1"}), 201)["release_id"]
        must(call("POST", slots + "/operations", PUBLISHER, {"action": "ACTIVATE", "expected_generation": 1, "release_id": second},
                  {"Idempotency-Key": "p0-second-" + STAMP}), 200)
        conflict = wait_summary(product, target_id, asset, {"NEEDS_ATTENTION"}, 60)
        check("P0-09 a wrong generation is 409 generation_conflict and pauses the target", conflict.get("paused") == "GENERATION_CONFLICT", conflict)
        must(call("POST", f"/v1/products/{product}/gateway-route-targets/{target_id}/resumption", OWNER,
                  {"gateway_generation": 4, "reason": "P0: generation 4 read from the gateway state"}), 200)
        second_done = wait_summary(product, target_id, asset, {"ALL_ACTIVE"}, 300)
        check("P0-10 after resuming at the gateway's generation the new release is ALL_ACTIVE", second_done["route_summary"] == "ALL_ACTIVE", json.dumps(second_done)[:1500])
        tgt = must(call("GET", f"/v1/products/{product}/gateway-route-targets/{target_id}", PUBLISHER), 200)
        check("P0-11 the generation moved by one per route: 8", tgt["gateway_generation"] == 8, tgt.get("gateway_generation"))
        still = gw.gateway_call("GET", "/providers/wanbexpress/v1/parcels/ABC123")
        check("P0-12 parcels still answers after the second release", still["status"] == 200, still)
    finally:
        for w in workers:
            w.terminate()
        if gw.WORK is not None:
            for name in ("fabric.log", "gateway.log", "authz.log"):
                path = gw.WORK / name
                if path.exists():
                    (LOGS / name).write_text(path.read_text(errors="replace"))
        gw.cleanup()
    passed = sum(1 for _, ok in results if ok)
    print(f"P0 {passed}/{len(results)}; logs in {LOGS}", flush=True)
    sys.exit(0 if passed == len(results) and results else 1)


if __name__ == "__main__":
    main()
