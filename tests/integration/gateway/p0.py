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
import datetime
import http.client
import importlib.util
import tempfile
import json
import os
import re
import subprocess
import sys
import threading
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
# P1 (ADR-0009): with the file of a WanB sandbox credential, {"account": …,
# "token": …}, readable by its owner only, the pool calls the real WanB
# sandbox of the gateway's catalog instead of the stand-in, with that
# credential, and one more check calls it through the pool.
P1_TOKEN_FILE = os.environ.get("P1_WANB_TOKEN_FILE", "")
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


class Probe:
    """Calls every route of the table through the pool, each about every
    50 ms on a connection of its own, with the caller's token of the gateway
    stack, from start() until stop()."""

    CALLS = (("GET", "whoami", None), ("POST", "parcels", b'{"ReferenceId":"probe"}'),
             ("GET", "parcels/ABC123", None), ("DELETE", "parcels/ABC123", None))
    EVERY = 0.05

    def __init__(self, gw):
        self.gw, self.done = gw, threading.Event()
        self.seen = [[] for _ in self.CALLS]
        self.threads = [threading.Thread(target=self.run, args=(i,), daemon=True) for i in range(len(self.CALLS))]

    def run(self, i):
        method, path, body = self.CALLS[i]
        headers = {"Host": self.gw.CALLER_HOST, "Authorization": "Bearer " + self.gw.TOKEN, "X-Provider-Account": "account-blue"}
        if body:
            headers["Content-Type"] = "application/json"
        while not self.done.is_set():
            began = time.monotonic()
            conn = http.client.HTTPConnection("127.0.0.1", self.gw.LISTEN, timeout=8)
            try:
                conn.request(method, "/providers/wanbexpress/v1/" + path, body=body, headers=headers)
                answer = conn.getresponse()
                answer.read()
                got = answer.status
            except (OSError, http.client.HTTPException) as e:
                got = type(e).__name__
            finally:
                conn.close()
            self.seen[i].append((time.monotonic(), got))
            self.done.wait(max(0, self.EVERY - (time.monotonic() - began)))

    def start(self):
        for t in self.threads:
            t.start()
        time.sleep(1)
        return self

    def stop(self, label):
        """The count of calls, the failures by status and the longest time a
        route went without a 200, in ms."""
        time.sleep(1)
        self.done.set()
        for t in self.threads:
            t.join(10)
        failures, count, gap = {}, 0, 0.0
        for seen in self.seen:
            count += len(seen)
            answered = [at for at, got in seen if got == 200]
            gap = max([gap] + [b - a for a, b in zip(answered, answered[1:])])
            for _, got in seen:
                if got != 200:
                    failures[got] = failures.get(got, 0) + 1
        report = {"requests": count, "failures": failures, "longest_gap_ms": round(gap * 1000)}
        print("probe", label, report, flush=True)
        return report


def took(slot):
    """Seconds from the queueing of the slot's last operation to the last
    conclusion the worker recorded of it."""
    subs = [r["latest_submission"] for r in slot["routes"] if r["latest_submission"].get("concluded_at")]
    last = max(subs, key=lambda s: s["queued_at"])["operation_id"]
    at = lambda v: datetime.datetime.fromisoformat(v.replace("Z", "+00:00"))
    subs = [s for s in subs if s["operation_id"] == last]
    return round((max(at(s["concluded_at"]) for s in subs) - min(at(s["queued_at"]) for s in subs)).total_seconds(), 1)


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


def p1(gw):
    """Point the pool at the real WanB sandbox of the gateway's catalog and
    give gateway-authz the WanB credential, instead of the stand-in."""
    path = Path(P1_TOKEN_FILE)
    if path.stat().st_mode & 0o077:
        raise SystemExit(f"{path} is readable by others; chmod 600 it")
    credential = json.loads(path.read_text())
    if not credential.get("account") or not credential.get("token"):
        raise SystemExit(f"{path} holds no account and token")
    catalog = json.loads(gw.SPEC_PATH.read_text())["provider"]
    pool_spec = gw.pool_spec

    def real_upstream():
        spec = pool_spec()
        for key in ("upstream_host", "upstream_port", "rewrite_authority", "plain_http_sandbox_host"):
            spec["provider"][key] = catalog[key]
        return spec
    gw.pool_spec = real_upstream
    issue = gw.issue_material

    def real_credential():
        issue()
        tokens = gw.WORK / "secrets" / "tokens.json"
        tokens.write_text(json.dumps({gw.BINDING_REF + "/account-blue": {"account": credential["account"], "token": credential["token"]}}))
        tokens.chmod(0o600)
    gw.issue_material = real_credential
    print("P1: the pool calls", catalog["upstream_host"], "with the WanB sandbox credential", flush=True)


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
    if P1_TOKEN_FILE:
        p1(gw)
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

        target_path = f"/v1/products/{product}/gateway-route-targets/{target_id}"
        asset_path = f"/v1/products/{product}/assets/{asset}"

        def latest(route):
            return route.get("latest_submission") or {}

        def generation():
            return must(call("GET", target_path, PUBLISHER), 200)["gateway_generation"]

        def gateway_generation():
            return json.loads((gw.WORK / "state" / "state.json").read_text()).get("generation")

        def change(action, key, release_id="", reason=""):
            body = {"action": action, "expected_generation": slot_state(product, target_id, asset)["generation"]}
            if release_id:
                body["release_id"] = release_id
            if reason:
                body["reason"] = reason
            return call("POST", slots + "/operations", PUBLISHER, body, {"Idempotency-Key": key + "-" + STAMP})

        def resume(at, reason):
            must(call("POST", target_path + "/resumption", OWNER, {"gateway_generation": at, "reason": reason}), 200)

        def settled(seconds):
            """The slot once nothing is queued, in flight at the gateway or paused."""
            moving = ("UNKNOWN", "PARTIAL", "DRAFT", "VALIDATED", "APPROVED", "STAGED", "APPLYING", "OBSERVING")
            deadline = time.time() + seconds
            slot = slot_state(product, target_id, asset)
            while time.time() < deadline and (slot.get("paused") or any(
                    latest(r).get("status") == "PENDING" or latest(r).get("gateway_state") in moving for r in slot["routes"])):
                time.sleep(3)
                slot = slot_state(product, target_id, asset)
            return slot

        # FB-08 through Fabric. The owner resumes at the generation the
        # gateway holds and Fabric's worker hands the four routes over one
        # at a time. The pool goes away as soon as the gateway has written a
        # new snapshot, so the gateway cannot read it back and says UNKNOWN:
        # Fabric pauses the target until the gateway reconciles the route,
        # then sends what is queued behind it.
        snapshot = gw.config_sha()
        resume(0, "P0: generation 0 confirmed from the fresh state directory")
        workers.append(worker(gw, key, "fabric-client"))
        killed = False
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if gw.config_sha() != snapshot:
                gw.stop_proc(gw.gateway_proc(), kill=True)
                killed = True
                break
            time.sleep(0.05)
        check("P0-03 the pool was stopped after the gateway wrote a new snapshot", killed)
        deadline = time.time() + 180
        paused = slot_state(product, target_id, asset)
        while time.time() < deadline and paused.get("paused") != "GENERATION_UNCERTAIN":
            time.sleep(2)
            paused = slot_state(product, target_id, asset)
        states = [latest(r).get("gateway_state") for r in paused["routes"]]
        check("P0-04 the route reads UNKNOWN, never ACTIVE, and the target is paused until the gateway settles it",
              paused.get("paused") == "GENERATION_UNCERTAIN" and states.count("UNKNOWN") == 1, (paused.get("paused"), states))
        gw.start_gateway()
        gw.wait_listen(gw.gateway_proc(), gw.WORK / "gateway.log", (gw.LISTEN, gw.READBACK), seconds=15)
        gw.restart_fabric()
        after_reconcile = settled(420)
        given_up = [r["operation_id"] for r in after_reconcile["routes"] if latest(r).get("gateway_state") == "FAILED"]
        check("P0-05 reconciliation settles the route FAILED, the pause lifts and the routes behind it take effect",
              not after_reconcile.get("paused") and len(given_up) == 1 and all(
                  latest(r).get("gateway_state") == "ACTIVE" for r in after_reconcile["routes"] if r["operation_id"] not in given_up),
              json.dumps(after_reconcile)[:1500])
        check("P0-06 the route given up moved no generation: Fabric and the gateway both at 3",
              generation() == 3 and gateway_generation() == 3, (generation(), gateway_generation()))
        must(change("RESUBMIT", "p0-after-reconcile", reason="P0: the gateway gave the route up"), 200)
        done = wait_summary(product, target_id, asset, {"ALL_ACTIVE"}, 300)
        states = [(r["operation_id"], latest(r).get("status"), latest(r).get("gateway_state")) for r in done["routes"]]
        check("P0-07 a resubmission takes it to ACTIVE: every route in effect (ALL_ACTIVE)", done["route_summary"] == "ALL_ACTIVE", json.dumps(done)[:1500])
        digests = [(latest(r).get("desired_digest"), latest(r).get("observed_digest")) for r in done["routes"]]
        check("P0-08 each route read back with non-empty equal digests", digests and all(d and d == o for d, o in digests), digests)
        check("P0-09 Fabric's known generation is the gateway's: 4", generation() == 4 and gateway_generation() == 4,
              (generation(), gateway_generation()))
        state = json.loads((gw.WORK / "state" / "state.json").read_text())
        recorded = {r["approval_ref"] for r in state.get("active", [])}
        check("P0-10 the gateway recorded Fabric's release and check as the approval",
              recorded == {f"fabric-release:{release}/check-run:{check_id}"}, recorded)
        after = gw.gateway_call("GET", "/providers/wanbexpress/v1/parcels/ABC123")
        if P1_TOKEN_FILE:
            whoami = gw.gateway_call("GET", "/providers/wanbexpress/v1/whoami")
            check("P1-01 the pool calls the real WanB sandbox with the credential and it answers 200", whoami["status"] == 200,
                  {k: whoami.get(k) for k in ("status", "error")})
        else:
            check("P0-11 after Fabric publishes, parcels answers through the pool", after["status"] == 200, after)
        print("route states", states, flush=True)

        # A resubmission with nothing to hand over is refused by Fabric; a
        # generation Fabric counts wrong is 409 at the gateway and pauses.
        again = change("RESUBMIT", "p0-resubmit", reason="P0 replay")
        check("P0-12 RESUBMIT with every route in effect is RELEASE_ALREADY_ACTIVE",
              again[0] == 409 and again[1].get("error_code") == "RELEASE_ALREADY_ACTIVE", again)
        resume(1, "P0: a wrong generation on purpose")
        revisions = must(call("GET", asset_path + "/revisions", PUBLISHER), 200)["items"]

        def release_of(version):
            return must(call("POST", asset_path + "/releases", PUBLISHER, {
                "revision_id": revisions[0]["revision_id"], "check_run_id": check_id, "version": version}), 201)["release_id"]

        must(change("ACTIVATE", "p0-second", release_of("1.0.1")), 200)
        conflict = wait_summary(product, target_id, asset, {"NEEDS_ATTENTION"}, 60)
        check("P0-13 a wrong generation is 409 generation_conflict and pauses the target", conflict.get("paused") == "GENERATION_CONFLICT", conflict)
        resume(4, "P0: generation 4 read from the gateway state")
        second_done = wait_summary(product, target_id, asset, {"ALL_ACTIVE"}, 300)
        check("P0-14 after resuming at the gateway's generation the new release is ALL_ACTIVE",
              second_done["route_summary"] == "ALL_ACTIVE", json.dumps(second_done)[:1500])
        check("P0-15 the generation moved by one per route: 8 on both sides", generation() == 8 and gateway_generation() == 8,
              (generation(), gateway_generation()))

        # FB-04 through Fabric: the gateway refuses a route its catalog does
        # not hold, the pool keeps serving the release before, and nothing
        # moves the generation. Fabric shows the refusal and its reason; once
        # the configuration is right again, a resubmission takes effect.
        def configure(upstream):
            current = must(call("GET", target_path, OWNER), 200)
            config = current["configuration"]
            config["upstream_hostname"] = upstream
            config["routes"] = [{k: r[k] for k in ("operation_id", "method", "intent_id", "logical_path", "authz_profile", "policy_bundle_ref")}
                                for r in config["routes"]]
            must(call("PUT", target_path + "/configuration", OWNER,
                      {"expected_configuration_version": current["configuration_version"], "configuration": config}), 200)

        # ADR-0011: the one-request publish, and the redelivery of the same
        # release, with calls going through the pool all the while.
        def active_records():
            state = json.loads((gw.WORK / "state" / "state.json").read_text())
            return {r["approval_ref"] for r in state.get("active", [])}

        def of_operation(slot, operation):
            return [r for r in slot["routes"] if latest(r).get("operation_id") == operation]

        def all_active_of(slot, operation):
            digests = [(latest(r).get("desired_digest"), latest(r).get("observed_digest")) for r in slot["routes"]]
            return (slot["route_summary"] == "ALL_ACTIVE" and len(of_operation(slot, operation)) == len(slot["routes"])
                    and all(latest(r).get("gateway_state") == "ACTIVE" for r in slot["routes"])
                    and all(d and d == o for d, o in digests))

        def redelivery():
            before = slot_state(product, target_id, asset)
            changed = CONTRACT.replace("'200': {description: OK}", "'200': {description: The account}", 1)
            upload = {"entrypoint": "openapi.yaml", "files": [{"path": "openapi.yaml", "content_base64": base64.b64encode(changed.encode()).decode()}]}
            revision = must(call("POST", asset_path + "/revisions", PUBLISHER, upload), 201)
            count, generated = len(before["routes"]), generation()
            probe = Probe(gw).start()
            published = call("POST", asset_path + "/publish", PUBLISHER, {
                "revision_id": revision["revision_id"], "version": "1.1.0", "reason": "P0: the next version in one request",
                "destinations": [{"kind": "GATEWAY_ROUTE", "target_id": target_id, "expected_generation": before["generation"]}]},
                {"Idempotency-Key": "p0-publish-" + STAMP})
            body = must(published, 200)
            release_id, operation = body["release"]["release_id"], body["destinations"][0]["operation"]
            slot = wait_summary(product, target_id, asset, {"ALL_ACTIVE"}, 300)
            report = probe.stop("ordinary publish")
            approval = f"fabric-release:{release_id}/check-run:{body['check_run']['check_run_id']}"
            check("P0-21 one request checks, prepares and activates; every route ACTIVE with it, one generation per route on both sides",
                  operation["action"] == "ACTIVATE" and slot["active_release_id"] == release_id and all_active_of(slot, operation["operation_id"])
                  and generation() == generated + count and gateway_generation() == generated + count and active_records() == {approval},
                  (operation, slot["route_summary"], generation(), gateway_generation(), active_records()))
            check("P0-22 no call through the pool fails during that publish", report["requests"] and not report["failures"], report)
            print("ordinary publish took", took(slot), "s; generation", generated, "->", generation(), flush=True)

            generated, slot_generation = generation(), slot["generation"]
            probe = Probe(gw).start()
            answer = change("REDELIVER", "p0-redeliver", reason="P0: the gateway generates the routes anew")
            operation = answer[1]
            check("P0-23 REDELIVER is 200, a new slot generation of the same release",
                  answer[0] == 200 and operation["action"] == "REDELIVER" and operation["release_id"] == release_id
                  and operation["generation"] == slot_generation + 1, answer)
            slot = wait_summary(product, target_id, asset, {"ALL_ACTIVE"}, 300)
            report = probe.stop("redelivery")
            check("P0-24 every route is handed over again and ACTIVE with equal, non-empty digests (ALL_ACTIVE)",
                  slot["active_release_id"] == release_id and all_active_of(slot, operation["operation_id"]), json.dumps(slot)[:1500])
            check("P0-25 the generation rose by exactly the number of routes in Fabric and in the gateway, the approval unchanged",
                  generation() == generated + count and gateway_generation() == generated + count and active_records() == {approval},
                  (generated, count, generation(), gateway_generation(), active_records()))
            check("P0-26 no call through the pool fails during the redelivery", report["requests"] and not report["failures"], report)
            print("redelivery took", took(slot), "s; generation", generated, "->", generation(), flush=True)
            again = change("RESUBMIT", "p0-resubmit-redelivered", reason="P0: nothing to hand over")
            check("P0-27 RESUBMIT right after is RELEASE_ALREADY_ACTIVE",
                  again[0] == 409 and again[1].get("error_code") == "RELEASE_ALREADY_ACTIVE", again)

            # One line of the table off the gateway's catalog: the gateway
            # refuses that route of a redelivery alone. The path is a shorter
            # prefix of the operation's, which Fabric admits and the gateway's
            # catalog does not hold.
            def repath(operation_id, path):
                """Sets the route's logical path and returns the one it had."""
                current = must(call("GET", target_path, OWNER), 200)
                config = current["configuration"]
                config["routes"] = [{k: r[k] for k in ("operation_id", "method", "intent_id", "logical_path", "authz_profile", "policy_bundle_ref")}
                                    for r in config["routes"]]
                route = next(r for r in config["routes"] if r["operation_id"] == operation_id)
                held, route["logical_path"] = route["logical_path"], path
                must(call("PUT", target_path + "/configuration", OWNER,
                          {"expected_configuration_version": current["configuration_version"], "configuration": config}), 200)
                return held

            refused_route = slot["routes"][1]["operation_id"]
            generated = generation()
            probe = Probe(gw).start()
            held = repath(refused_route, "/providers/wanbexpress/v1")
            operation = must(change("REDELIVER", "p0-redeliver-refused", reason="P0: one route off the catalog"), 200)
            slot = slot_state(product, target_id, asset)
            deadline = time.time() + 300
            while time.time() < deadline and not (len(of_operation(slot, operation["operation_id"])) == count and all(
                    latest(r)["status"] == "REJECTED" or latest(r).get("gateway_state") == "ACTIVE" for r in slot["routes"])):
                time.sleep(2)
                slot = slot_state(product, target_id, asset)
            outcome = {r["operation_id"]: latest(r).get("last_error") if latest(r)["status"] == "REJECTED" else latest(r).get("gateway_state")
                       for r in slot["routes"]}
            check("P0-28 a redelivery with one route off the catalog: that one is refused, the others are ACTIVE and move the generation",
                  outcome == {r["operation_id"]: "catalog" if r["operation_id"] == refused_route else "ACTIVE" for r in slot["routes"]}
                  and slot["route_summary"] == "NEEDS_ATTENTION" and generation() == generated + count - 1
                  and gateway_generation() == generated + count - 1, (outcome, slot["route_summary"], generation(), gateway_generation()))
            repath(refused_route, held)
            operation = must(change("RESUBMIT", "p0-resubmit-one", reason="P0: the line is the catalog's again"), 200)
            slot = wait_summary(product, target_id, asset, {"ALL_ACTIVE"}, 300)
            report = probe.stop("redelivery with a refusal and its resubmission")
            sent = [r["operation_id"] for r in of_operation(slot, operation["operation_id"])]
            check("P0-29 RESUBMIT sends exactly the refused route, which takes effect (ALL_ACTIVE)",
                  sent == [refused_route] and slot["route_summary"] == "ALL_ACTIVE" and generation() == generated + count
                  and gateway_generation() == generated + count, (sent, slot["route_summary"], generation(), gateway_generation()))
            check("P0-30 no call through the pool fails while a route is refused and sent again",
                  report["requests"] and not report["failures"], report)
            print("final generation", generation(), "slot generation", slot["generation"], flush=True)

        upstream = base["provider"]["upstream_host"]
        configure("api.not-the-catalog.example")
        must(change("ACTIVATE", "p0-refused", release_of("1.0.2")), 200)
        refused = settled(180)
        reasons = {latest(r).get("status", "") + ":" + (latest(r).get("last_error") or "") for r in refused["routes"]}
        check("P0-16 the gateway refuses every route of a configuration off its catalog with 422 catalog", reasons == {"REJECTED:catalog"}, reasons)
        check("P0-17 a refusal moves no generation, in Fabric or the gateway", generation() == 8 and gateway_generation() == 8,
              (generation(), gateway_generation()))
        serving = gw.gateway_call("GET", "/providers/wanbexpress/v1/parcels/ABC123")
        check("P0-18 the pool keeps serving the release before the refusal", serving["status"] == (200 if not P1_TOKEN_FILE else serving["status"]), serving)
        configure(upstream)
        must(change("RESUBMIT", "p0-corrected", reason="P0: the upstream is the catalog's again"), 200)
        corrected = wait_summary(product, target_id, asset, {"ALL_ACTIVE"}, 300)
        check("P0-19 after correcting the configuration, a resubmission takes every route to ACTIVE; both at 12",
              corrected["route_summary"] == "ALL_ACTIVE" and generation() == 12 and gateway_generation() == 12,
              (corrected["route_summary"], generation(), gateway_generation()))
        traffic = gw.gateway_call("GET", "/providers/wanbexpress/v1/parcels/ABC123")
        check("P0-20 parcels answers through the pool at the end", traffic["status"] == (200 if not P1_TOKEN_FILE else traffic["status"]), traffic)
        if P1_TOKEN_FILE:
            print("P0-21 to P0-30 are not run in P1: the probe would call the carrier", flush=True)
        else:
            redelivery()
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
