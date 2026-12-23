// What the panel of an ingress destination shows of the application: its
// address, what serves there now and every interface that is open. Loaded with
// the first such panel.
import { backendOf, countWords, servedByHand, unreadableVersion, versionOf } from "./board-model.js";
import { readsEvidence } from "./evidence.js";
import { interfaceList, problemList } from "./ingress-changes.js";
import { addressOf } from "./ingress-model.js";
import { undecided } from "./publish.js";
import { section } from "./reads.js";
import { api, copyButton, facts, loading, node, productPath, revisionPath, segment, timeText } from "./workbench.js";

export function ingressSlot({ productID, assetID, dest, signal, redraw }) {
  const contracts = new Map(); // revision id → its operations, or the error
  let target; // the ingress target, once read
  let asked = false;
  let list; // {key, element}: kept, so that a search stays while the panel is drawn again

  function operationsOf(revisionID) {
    if (!contracts.has(revisionID)) {
      contracts.set(revisionID, null);
      api(revisionPath(productID, assetID, revisionID) + "/reference", { signal }).then(found => {
        contracts.set(revisionID, found.operations || []);
        redraw();
      }, error => {
        if (signal.aborted) return;
        contracts.set(revisionID, error);
        redraw();
      });
    }
    return contracts.get(revisionID);
  }

  // The routes written by hand are in the excerpt the target holds.
  function handwritten() {
    if (!asked) {
      asked = true;
      api(productPath(productID) + "/ingress-targets/" + segment(dest.target_id), { signal }).then(found => {
        target = found;
        redraw();
      }, () => {});
    }
    const routes = target?.backends.find(backend => backend.api_asset_id === assetID)?.handwritten_routes;
    return routes?.flatMap(route => route.methods.map(method => ({ method, path: route.path })));
  }

  // shown is what serves now: the release the gateway was read to hold, else
  // the routes written by hand, else nothing.
  return (row, placement, releases) => {
    const item = { ...row.item, releases };
    const backend = backendOf(dest, assetID);
    const set = placement.ingress || {};
    const latest = set.latest_submission;
    // While the gateway has not decided, what it serves is not known.
    const unsure = undecided(latest);
    const taken = unsure ? "" : set.in_effect_release_id;
    const version = taken ? versionOf(item, taken, placement) : "";
    const release = releases?.find(entry => entry.release_id === taken);
    const byHand = !taken && servedByHand(set);
    const readable = readsEvidence(row.permissions.workspace, row.permissions.owner);

    const address = addressOf(dest.public_base_url, backend.backend_key);
    const line = node("div", "", "address");
    if (address) {
      const code = node("code", address);
      const copy = copyButton("复制", () => address, code);
      copy.dataset.f = "copy-address";
      copy.setAttribute("aria-label", "复制地址");
      line.append(code, copy);
    } else {
      line.append(node("span", "没有填对外地址" + (row.permissions.owner ? "，在「设置」的「网关入口」里填" : ""), "mut"));
    }

    let open = null;
    // What Fabric counts, or the paths the gateway counts, until the list says.
    let count = set.in_effect_operation_count;
    let paths;
    if (byHand) {
      paths = set.serving.route_count;
      const routes = row.permissions.owner || row.permissions.publisher ? handwritten() : undefined;
      if (routes) {
        count = routes.length;
        open = { key: "hand " + routes.length, title: "网关上手写开放的接口", items: routes };
      }
    } else if (taken && release && readable) {
      const found = operationsOf(release.revision_id);
      if (Array.isArray(found)) {
        count = found.length;
        open = { key: release.revision_id, title: "开放的接口", items: found };
      } else open = { note: found ? "读不到这个版本的契约，列不出接口。" + found.message : "正在读取接口…", waiting: !found };
    } else if (taken && !readable) open = { note: "要看接口清单，需要能读这个工作区的契约。" };

    const served = unsure ? "还不知道（网关还没有定论）" : !taken && placement.ingress && !set.serving ? "还没读到" : !taken ? byHand ? "还没有发布过，网关上手写的路由在服务"
      : set.serving?.source === "HANDWRITTEN" ? "还没有发布" : "没有，地址访问不到任何接口"
      : version === unreadableVersion ? "版本号读不到" : version;
    const since = taken && latest?.release_id === taken && latest.action !== "WITHDRAW" ? latest.concluded_at || latest.read_at : "";
    const about = facts([
      ["地址", line],
      ["生效版本", taken ? node("strong", served, "mono") : served],
      ...count === undefined && paths === undefined ? [] : [["接口", count === undefined ? countWords(count, paths) : count + " 个"]],
      ...since ? [["生效时间", timeText(since)]] : [],
    ], "facts compact address-facts");

    let body = null;
    if (open?.items) {
      if (list?.key !== open.key) list = { key: open.key, element: interfaceList(open.items, open.title) };
      body = section(open.title + "（" + open.items.length + " 个）", list.element);
    } else if (open) {
      const note = open.waiting ? loading(open.note) : node("p", open.note, "mut");
      if (open.waiting) note.setAttribute("role", "status");
      body = section("开放的接口", note);
    }
    const problems = latest?.status === "REJECTED" && latest.action !== "WITHDRAW" && latest.problems.length
      ? problemList(latest.problems, latest.problem_count) : null;
    return { about, open: body, problems };
  };
}

