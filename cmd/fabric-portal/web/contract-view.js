// The contract of one API: its operations, what a revision asks and answers,
// what differs from another one, a console to try it, its source files, and
// the line of its drafts and versions.
//   #contract                      the API seen last, or the first
//   #contract/<product>/<asset>    one API; then from=, to=, op= and tab=
//   .../docs                       the same view, as old links name it
import { readsProduct } from "./access.js";
import { contactLine } from "./asset-info.js";
import { endedWords, endNotice, goneReplacement, permittedOn } from "./asset-model.js";
import { assetDestinations, destinationName, placementOf, draftCheckWords } from "./board-model.js";
import { changeWords } from "./compare.js";
import { fieldsView, placeNodes } from "./contract-fields.js";
import {
  addedAndRemoved, atWords, barredFrom, defaultPair, diffOperation, documentationFaults, entriesOf, fieldsIn, listOperations,
  operationKey, placeWords, placesOf, publishedEntries, readRoute, standingOf, wholeTabs, writeRoute,
} from "./contract-model.js";
import { consoleLinks } from "./console-link.js";
import { openChecks, openOrigin, technical } from "./contract-side.js";
import { shortTime } from "./date-model.js";
import { readsEvidence, saveFile, sourceFiles } from "./evidence.js";
import { personName } from "./person-model.js";
import { person } from "./person.js";
import { compareRevisions } from "./reads.js";
import { debugConsole } from "./reference-debug.js";
import { historyOf } from "./request-history.js";
import { roleHint } from "./role-hint.js";
import { onUsage } from "./usage.js";
import { api, assetPath, badge, button, icon, list, loading, node, productPath, revisionPath, segment, statuses, timeText, workspacePath } from "./workbench.js";

const settle = promise => promise.then(value => ({ value }), error => ({ error }));
const classifications = { COMPATIBLE: "兼容", RISKY: "有风险", UNKNOWN: "无法判断", BREAKING: "不兼容" };
const tabNames = { fields: "字段和改动", changes: "全部改动", try: "试调", source: "原文", history: "更新记录", users: "使用方" };
const checkWords = { PASS: "检查通过", WARN: "检查有警告", FAIL: "检查没通过", UNKNOWN: "检查没有全部得出结论" };
// How many of a slot's newest operations are read to learn what became of a
// version that is no longer on it.
const recalled = 500;
const remembered = "fabric.contract.last";

const lastSeen = () => {
  try {
    return (localStorage.getItem(remembered) || "").split("/");
  } catch {
    return [];
  }
};
const remember = (productID, assetID) => {
  try {
    localStorage.setItem(remembered, productID + "/" + assetID);
  } catch { /* the address still says it */ }
};

function create(context) {
  const history = historyOf(context);
  const element = node("div", "", "contract-view");
  let route = readRoute([]);
  let page = null; // what was read of the API on show
  let written = "";
  let leave = [];
  let running = false;
  let refocus = false; // the reader switched APIs and the header is read again
  // Not part of the first screen: read with the first API that is shown.
  let lists;
  let listing;
  const readLists = () => listing ||= import("./contract-lists.js").then(module => {
    lists = module;
  }, error => {
    listing = undefined;
    throw error;
  });

  const boardAssets = () => context.board.state().flatMap(ps => ps.items.map(item => ({ ps, item })));
  const productName = id => context.products().find(item => item.product_id === id)?.display_name || "";

  function write() {
    if (!running || !page) return;
    written = writeRoute(route);
    if (location.hash !== written) window.history.replaceState(null, "", written);
  }

  // --- the whole API: its history and who uses it ---------------------------

  // Not part of the first screen either: each is made when first shown, and
  // stays while the API is on show.
  const wholeModules = { history: () => import("./api-history.js"), users: () => import("./api-users.js") };
  const assetRef = () => ({ ...current().item.asset, product_id: page.productID });

  function whole(name, make) {
    if (!page.whole.has(name)) {
      const target = page;
      const box = node("div", "", "whole-" + name);
      const made = { box, view: null };
      page.whole.set(name, made);
      made.first = wholeModules[name === "users" ? "users" : "history"]().then(module => {
        if (page !== target) return;
        made.view = make(module);
        box.append(made.view.element);
        return made.view.first;
      }, () => {
        target.whole.delete(name);
        box.append(node("p", "这一页没有加载出来，刷新页面再试。", "notice error"));
      });
    }
    return page.whole.get(name);
  }

  const inForce = () => whole("banner", module => module.banner(context, assetRef(), openHistory));

  const chooseItem = key => {
    route.list = { ...route.list, item: key };
    write();
  };

  function openHistory(key) {
    show({ tab: "history", list: { ...route.list, item: key } });
    page.whole.get("history")?.view?.select(key);
  }

  // The fields of a released version, where this page can read them.
  function openVersion(releaseID) {
    const found = page.entries.find(item => item.releaseID === releaseID);
    if (!found) return false;
    page.byUser = true;
    show({ to: found.key, tab: "fields" });
    return true;
  }

  // --- what is read ---------------------------------------------------------

  const signature = item => JSON.stringify([item.asset.version, item.asset.overview?.latest_revision?.revision_id,
    item.asset.overview?.latest_check?.check_run_id, item.release_count, (item.releases || []).map(release => release.release_id),
    (item.placements || []).map(slot => [slot.target_id, slot.generation, slot.visibility, slot.blocked]), item.blocks]);

  // The board's item where the API is on it, else the asset as read alone.
  function current() {
    const item = context.board.asset(page.productID, page.assetID);
    if (item) return { item, destinations: context.board.product(page.productID).destinations };
    return page.direct ? { item: { asset: page.direct }, destinations: [] } : null;
  }

  function open(productID, assetID) {
    page?.controller.abort();
    const controller = new AbortController();
    page = {
      productID, assetID, controller, signal: controller.signal, direct: null, ready: false, revisions: [], releases: [], entries: [],
      activity: [], errors: [], references: new Map(), comparisons: new Map(), sources: new Map(), consoles: new Map(), gone: new Map(),
      parts: null, keys: {}, whole: new Map(), byUser: Boolean(route.from || route.to), restore: null, sourceSide: "to",
    };
    element.replaceChildren(loading("正在读取…"));
  }

  async function load() {
    const target = page;
    const found = current();
    if (!found) return;
    const { asset } = found.item;
    const permissions = context.roles(target.productID, asset.workspace_id);
    target.permissions = permissions;
    target.evidence = readsEvidence(permissions.workspace, permissions.owner);
    const base = assetPath(target.productID, target.assetID);
    // The board reads releases only for those who may; asking anyway is a 403.
    target.listed = !context.board.asset(target.productID, target.assetID) || Boolean(found.item.releases);
    const names = permissions.owner && !(permissions.publisher && permissions.author);
    const [read, releases, revisions, activity, members] = await Promise.all([
      settle(readLists()),
      target.listed ? settle(list(base + "/releases", target.signal)) : { value: [] },
      target.evidence ? settle(list(base + "/revisions", target.signal)) : { value: [] },
      settle(api(productPath(target.productID) + "/activity?page_size=100&api_asset_id=" + segment(target.assetID), { signal: target.signal })),
      names ? settle(list(workspacePath(target.productID, asset.workspace_id) + "/memberships", target.signal)) : {},
      // They stand above the rest, which would move down if they came later;
      // it is not held up long for them.
      Promise.race([inForce().first, new Promise(resolve => setTimeout(resolve, 800))]),
    ]);
    if (page !== target || target.signal.aborted) return;
    if (read.error) return message("这一页没有加载出来，刷新页面再试。");
    target.members = members.value;
    target.releases = releases.value || [];
    target.revisions = revisions.value || [];
    target.activity = activity.value?.items || [];
    target.errors = [releases.error && "读不到版本列表。" + releases.error.message,
      revisions.error && "读不到草稿列表。" + revisions.error.message].filter(Boolean);
    const before = target.entries;
    target.entries = entriesOf(target.revisions, target.releases, target.activity, asset.overview?.latest_check,
      asset.overview?.latest_revision?.revision_id);
    // Who reads no revision reads the published documentation instead.
    target.reading = !target.evidence && target.listed && !releases.error;
    if (target.reading) {
      const now = current();
      target.faults = documentationFaults(target.entries, now.item, now.destinations);
      target.entries = publishedEntries(target.entries, now.item, now.destinations);
    }
    target.ready = true;
    choose(before);
    takeRecall();
    render();
  }

  // resolve finds the entry a key names: itself, or, where a draft became a
  // version, the one of the same revision.
  function resolve(key, before = []) {
    if (!key) return null;
    const found = page.entries.find(item => item.key === key);
    if (found) return found;
    const [kind, id] = key.split(":");
    const revisionID = kind === "revision" ? id : before.find(item => item.key === key)?.revisionID;
    return page.entries.find(item => item.revisionID === revisionID) || null;
  }

  // choose settles the two sides: what was chosen stays, the rest is by rule.
  function choose(before) {
    const found = current();
    if (page.reading) {
      // There is nothing to compare: the version asked for, else what is in
      // effect in production.
      const production = page.entries.find(item => found.destinations.some(dest =>
        dest.target_id === item.slot && dest.environment === "production"));
      route.to = (page.byUser && resolve(route.to, before) || production || page.entries[0])?.key || "";
      route.from = "";
      return;
    }
    const pair = defaultPair(page.entries, found.item, found.destinations);
    const to = page.byUser ? resolve(route.to, before)?.key : "";
    const from = page.byUser ? resolve(route.from, before)?.key : "";
    route.to = to || pair.to || "";
    route.from = from || (pair.from !== route.to ? pair.from : "") || "";
  }

  function takeRecall() {
    const record = history.wanted(page.productID, page.assetID);
    if (!record) return;
    const found = page.entries.find(item => item.revisionID === record.revisionID);
    if (!found) return context.toast("当时的那个版本读不到了。");
    page.byUser = true;
    route.to = found.key;
    route.op = record.method + " " + record.path;
    route.tab = "try";
    page.restore = record;
    page.consoles.delete(record.revisionID + "|" + route.op);
    page.keys.panel = "";
  }

  const entry = key => page.entries.find(item => item.key === key) || null;

  // Each is read once; what failed stays until asked for again.
  function cached(map, key, read) {
    if (!map.has(key)) {
      const target = page;
      map.set(key, { pending: true });
      read(target.signal).then(value => {
        map.set(key, { value });
      }, error => {
        map.set(key, { error });
      }).then(() => {
        if (page === target && !target.signal.aborted) render();
      });
    }
    return map.get(key);
  }

  const readable = () => page.evidence || page.reading;
  // Where the contract of an entry is read: its revision, or, of published
  // documentation, the slot that serves it.
  const contractPath = item => page.reading
    ? productPath(page.productID) + "/publication-targets/" + segment(item.slot) + "/assets/" + segment(page.assetID)
    : revisionPath(page.productID, page.assetID, item.revisionID);
  const readKey = item => page.reading ? item.slot + "|" + item.revisionID : item.revisionID;
  const moved = () => new Error("这个去向刚换了版本，请刷新页面再看。");

  const referenceOf = item => cached(page.references, readKey(item), async signal => {
    const read = contractPath(item) + "/reference";
    const release = item.release;
    const reading = page.reading;
    const contract = await api(read, { signal });
    if (reading && contract.artifact_digest !== release.artifact_digest) throw moved();
    return contract;
  });
  const comparisonOf = (from, to) => cached(page.comparisons, from + ">" + to,
    signal => compareRevisions(page.productID, page.assetID, from, to, signal));
  const sourceOf = item => cached(page.sources, readKey(item), async signal => {
    if (!page.reading) return api(contractPath(item) + "/source", { signal });
    const release = item.release;
    const artifact = JSON.parse(await (await api(contractPath(item) + "/artifact", { signal, artifact: true })).text());
    if (artifact.ref_closure_digest !== release.ref_closure_digest) throw moved();
    return artifact;
  });

  // goneOf reads what last took a version off each place it is not on: the
  // newest operation that changed the place from it to another or to none.
  function goneOf(version) {
    const { item, destinations } = current();
    const target = page;
    return cached(page.gone, version.releaseID, async signal => {
      const places = assetDestinations(destinations, item.asset).map(dest => ({ dest, placement: placementOf(item, dest) }))
        .filter(place => place.placement?.generation > 0 && place.placement.active_release_id !== version.releaseID);
      const gone = await Promise.all(places.map(async ({ dest, placement }) => {
        const path = productPath(target.productID) + (dest.kind === "GATEWAY_ROUTE" ? "/gateway-route-targets/" : "/publication-targets/") +
          segment(dest.target_id) + "/assets/" + segment(target.assetID) + "/operations";
        try {
          for (let end = placement.generation; end > Math.max(0, placement.generation - recalled);) {
            const after = Math.max(0, end - 100);
            const { items } = await api(path + "?after_generation=" + after + "&page_size=" + (end - after), { signal });
            const operation = items.findLast(one => one.previous_release_id === version.releaseID && one.release_id !== version.releaseID);
            if (operation) {
              return {
                where: destinationName(dest, destinations), at: operation.occurred_at,
                by: operation.release_id ? target.releases.find(release => release.release_id === operation.release_id)?.version || "另一个版本" : "",
              };
            }
            end = after;
          }
        } catch { /* a place whose operations cannot be read tells nothing */ }
        return null;
      }));
      return gone.filter(Boolean).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    });
  }

  // --- the field a search or the list opened the view at ------------------

  const soughtFor = 4000;

  // forget lets the field of the address be pointed out again.
  function forget() {
    if (page) [page.pointed, page.until] = [null, 0];
  }

  const focusOf = operation => route.at ? fieldsIn(operation).find(field => field.at + "/" + field.path === route.at) : undefined;

  // pointOut scrolls to the row of the field and marks it for a moment. What
  // is read later draws the row anew, and it is pointed out again.
  function pointOut() {
    const row = page.parts.panel.querySelector("tr[data-found]");
    if (!row || row === page.pointed) return;
    if (page.until && Date.now() >= page.until) return row.removeAttribute("data-found");
    if (!page.until) {
      const [at, ...path] = route.at.split("/");
      context.announce("已定位到" + atWords(at) + " " + path.join("/"));
      page.until = Date.now() + soughtFor;
    }
    page.pointed = row;
    const name = row.querySelector("th");
    name.tabIndex = -1;
    name.dataset.f = "found";
    // After the dialog that led here has given the focus back.
    setTimeout(() => {
      if (!row.isConnected) return;
      name.focus({ preventScroll: true });
      row.scrollIntoView({ block: "center" });
    });
    setTimeout(() => row.removeAttribute("data-found"), page.until - Date.now());
  }

  // --- choosing -------------------------------------------------------------

  function show(change) {
    // The field stays with its operation, version and tab.
    if (change.at) forget();
    else if ("op" in change || "to" in change || "tab" in change) route.at = "";
    Object.assign(route, change);
    if (change.to !== undefined || change.from !== undefined) page.byUser = true;
    page.restore = null;
    render();
  }

  // Looking at the version that is being compared from turns the two round,
  // so that the sides stay different.
  const look = key => show(key === route.from ? { from: route.to, to: key } : { to: key });

  // --- drawing --------------------------------------------------------------

  // part redraws one part of the view when what it says changed, and keeps the
  // focus on the control of the same name.
  function part(name, key, draw) {
    const box = page.parts[name];
    if (page.keys[name] === key) return;
    page.keys[name] = key;
    const focused = box.contains(document.activeElement) ? document.activeElement.dataset.f : "";
    const caret = focused ? document.activeElement.selectionStart : null;
    box.replaceChildren(...[draw()].flat().filter(Boolean));
    if (!focused) return;
    const again = box.querySelector("[data-f=\"" + CSS.escape(focused) + "\"]");
    again?.focus({ preventScroll: true });
    if (again && typeof caret === "number") again.setSelectionRange?.(caret, caret);
  }

  // redraw asks a list to draw itself when what it says changed.
  function redraw(name, says, draw) {
    const key = JSON.stringify(says);
    if (page.keys[name] === key) return;
    page.keys[name] = key;
    draw();
  }

  function skeleton() {
    const panes = {
      ops: lists.opsPane({ choose: (key, at) => show(at ? { op: key, at, tab: "fields" } : { op: key }), change: narrowList }),
      line: lists.linePane({
        row: lineRow, change: narrowList,
        clear: () => narrowList({ kind: "", find: "", range: "", since: "", until: "", page: "" }),
      }),
    };
    const parts = {
      head: node("div", "", "top"), note: node("div"), current: node("div"), compare: node("div", "", "cmp"),
      standing: node("div", "", "standing"), tabs: node("div"), panel: node("div", "", "work-panel"), foot: node("div"),
    };
    parts.standing.setAttribute("aria-live", "polite");
    parts.panel.id = "contract-panel";
    parts.panel.setAttribute("role", "tabpanel");
    const middle = node("div", "", "work-middle");
    middle.append(parts.compare, parts.standing, parts.tabs, parts.panel);
    const work = node("div", "", "work");
    work.append(panes.ops.element, middle, panes.line.element);
    element.replaceChildren(parts.head, parts.note, parts.current, work, parts.foot);
    page.parts = parts;
    page.panes = panes;
    page.work = work;
    page.keys = {};
  }

  // What every reader is told of an API that is deprecated or retired.
  function drawEnd(asset, successor) {
    const notice = endNotice(asset);
    if (!notice) return null;
    const line = node("p", notice.text, "notice asset-end");
    if (notice.replacement) {
      const link = node("a", successor?.display_name || "查看替代 API");
      link.href = "#contract/" + page.productID + "/" + notice.replacement;
      const gone = goneReplacement(successor);
      line.append(...gone ? [gone[0], link, gone[1]] : [" 请改用 ", link, "。"]);
    }
    return line;
  }

  function narrowList(patch) {
    show({ list: { ...route.list, ...patch } });
  }

  function header(asset) {
    const back = button("", "ib", "back");
    back.setAttribute("aria-label", "回到发布板");
    back.dataset.f = "c-back";
    back.onclick = () => context.navigate("board");
    const switcher = button("", "api-switch");
    switcher.id = "contract-api";
    switcher.dataset.f = "c-api";
    switcher.append(node("span", "切换 API"), icon("sort"));
    const value = page.productID + "/" + page.assetID;
    const list = lists.picker(switcher, {
      title: "切换 API", placeholder: "按名称或资产键查找",
      groups: () => context.board.state().filter(ps => ps.items.length).map(ps => ({
        label: ps.product.display_name,
        items: ps.items.map(item => {
          const key = ps.product.product_id + "/" + item.asset.api_asset_id;
          const hint = [endedWords(item.asset), item.asset.asset_key].filter(Boolean).join(" · ");
          return { value: key, label: item.asset.display_name, hint, current: key === value };
        }),
      })),
      choose: key => {
        refocus = key !== value;
        context.navigate("contract/" + key);
      },
    });
    const info = button("API 信息", "", "asset");
    info.dataset.f = "c-info";
    info.onclick = () => context.assetInfo(page.productID, page.assetID);
    const items = [back, node("h1", asset.display_name)];
    if (endedWords(asset)) items.push(badge(asset.lifecycle, endedWords(asset)));
    items.push(info);
    if (asset.origin === "EXTERNAL_PROVIDER") items.push(node("span", "外部提供方 · " + asset.provider_id, "origin"));
    items.push(switcher, list, consoleLinks(asset.api_asset_id, current().destinations));
    if (page.permissions.author) {
      const load = button("导入新契约", "", "import");
      load.dataset.f = "c-import";
      load.onclick = () => context.importContract(page.productID, page.assetID);
      items.push(load);
    }
    if (page.permissions.publisher) {
      const publish = button("发布", "go", "publish");
      publish.dataset.f = "c-publish";
      publish.onclick = () => context.publishHere(page.productID, page.assetID);
      items.push(publish);
    }
    const contact = contactLine(asset);
    if (contact) items.push(contact);
    return items;
  }

  // The operations of the two sides, marked, and the one on show.
  function operations() {
    const to = entry(route.to);
    if (!to || !readable() || current().item.asset.api_kind !== "HTTP") return { none: true, list: [] };
    const after = referenceOf(to);
    if (after.error) return { error: after.error, list: [] };
    const from = entry(route.from);
    const before = from && referenceOf(from);
    if (after.pending || before?.pending) return { pending: true, list: [] };
    const comparison = from && from.revisionID !== to.revisionID ? comparisonOf(from.revisionID, to.revisionID) : null;
    const items = listOperations(before?.value ? before.value.operations || [] : null, after.value.operations || [], comparison?.value);
    const chosen = items.find(item => item.key === route.op) || items.find(item => item.tag) || items[0];
    return { list: items, chosen, contract: after.value, before: before?.value, beforeError: before?.error, comparison };
  }

  function chip(item, className, name) {
    const control = button("", "chip " + className);
    control.textContent = item.label;
    control.dataset.compare = item.key;
    control.dataset.drag = "";
    control.dataset.f = name;
    return control;
  }

  function picks(side, anchor, title) {
    return lists.picker(anchor, {
      title, placeholder: "版本号或草稿号",
      groups: () => [{
        label: "",
        items: page.entries.map(item => ({
          value: item.key, label: item.label, current: item.key === route[side],
          hint: [shortTime(item.at), personName(item.by, undefined, page.entries.map(one => one.by))].filter(Boolean).join(" · "),
        })),
      }],
      choose: key => show({ [side]: key }),
    });
  }

  function drawCompare() {
    const side = (name, title) => {
      const box = node("div", "", "cmp-box");
      box.dataset.drop = "";
      box.dataset.compareBox = name;
      box.dataset.name = title;
      box.append(node("p", title, "mut"));
      const item = entry(route[name]);
      const line = node("div", "", "cmp-line");
      if (item) {
        const control = chip(item, item.kind === "draft" ? "new" : name === "from" ? "old" : "", "cmp-" + name);
        control.setAttribute("aria-label", title + "：" + item.label + "，点按换一个");
        line.append(control, picks(name, control, title));
      } else line.append(node("span", "没有可对比的版本", "mut"));
      if (page.entries.length) {
        const change = button("换一个", "small ghost");
        change.setAttribute("aria-label", "换一个" + title);
        change.dataset.f = "cmp-pick-" + name;
        line.append(change, picks(name, change, title));
      }
      box.append(line);
      return box;
    };
    const turn = button("", "ib cmp-swap", "compare");
    turn.setAttribute("aria-label", "对调两边");
    turn.title = "对调两边";
    turn.dataset.f = "cmp-swap";
    turn.disabled = !route.from || !route.to;
    turn.onclick = () => show({ from: route.to, to: route.from });
    return [side("from", "从这个版本"), turn, side("to", "换到这个版本")];
  }

  function standingNow() {
    const item = entry(route.to);
    if (page.reading && !item) return { nothing: true };
    if (!item || !readable()) return null;
    const found = current();
    const places = placesOf(item, found.item, found.destinations);
    const gone = item.kind === "version" && places && !places.length ? goneOf(item).value || [] : [];
    return standingOf(item, places, gone, barredFrom(item, found.item, found.destinations, places));
  }

  function drawStanding(standing) {
    if (!standing) return [];
    if (standing.nothing) return [node("p", "现在没有可以读的文档：没有版本在文档去向上生效。", "notice")];
    const badge = node("span", standing.badge, "badge");
    badge.dataset.state = standing.state === "EFFECTIVE" ? "ACTIVE" : standing.state;
    const line = node("p");
    line.append(badge, " " + standing.text);
    return [line];
  }

  const offeredTabs = () => {
    if (!readable()) return [];
    if (!entry(route.to)) return wholeTabs;
    const http = current().item.asset.api_kind === "HTTP";
    if (page.reading) return [...http ? ["fields", "try", "source"] : ["source"], ...wholeTabs];
    return [...http ? ["fields", "changes", "try", "source"] : ["changes", "source"], ...wholeTabs];
  };

  function drawTabs(offered, tab, count) {
    if (!offered.length) return [];
    const box = node("div", "", "seg");
    box.setAttribute("role", "tablist");
    box.setAttribute("aria-label", "内容");
    for (const name of offered) {
      // Published documentation has nothing to mark as changed.
      const words = page.reading && name === "fields" ? "字段" : tabNames[name];
      const control = button(words + (name === "changes" && count !== null ? " " + count : ""));
      control.setAttribute("role", "tab");
      control.id = "contract-tab-" + name;
      control.setAttribute("aria-controls", "contract-panel");
      control.setAttribute("aria-selected", String(name === tab));
      control.tabIndex = name === tab ? 0 : -1;
      control.dataset.f = "tab-" + name;
      if (name === wholeTabs[0]) control.classList.add("whole-api");
      control.onclick = () => show({ tab: name });
      box.append(control);
    }
    box.addEventListener("keydown", event => {
      const at = offered.indexOf(tab);
      const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: offered.length - 1 }[event.key];
      if (to === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      const name = offered[(to + offered.length) % offered.length];
      show({ tab: name });
      page.parts.tabs.querySelector("#contract-tab-" + name)?.focus();
    });
    return [box];
  }

  function failure(text, map, key) {
    const again = button("再读一次", "", "refresh");
    again.dataset.f = "c-again";
    again.onclick = () => {
      map.delete(key);
      page.keys = {};
      render();
    };
    return [node("p", text, "notice error"), again];
  }

  // Every change from one side to the other, in words.
  function drawChanges(state) {
    const from = entry(route.from);
    const to = entry(route.to);
    if (!from) return [node("p", "没有可对比的版本。导入第二份契约后，这里列出改动。", "mut")];
    if (from.revisionID === to.revisionID) return [node("p", "两边是同一份契约，接口没有差别。", "mut")];
    const comparison = comparisonOf(from.revisionID, to.revisionID);
    if (comparison.pending || state.pending) return [loading("正在对比…")];
    if (comparison.error) {
      return failure("读不到两个版本的差别：" + comparison.error.message, page.comparisons, from.revisionID + ">" + to.revisionID);
    }
    const result = comparison.value;
    const verdict = node("p");
    verdict.append(node("strong", from.label + " → " + to.label + "：" + (classifications[result.classification] || result.classification)),
      " ", node("span", result.tool.name + " " + result.tool.version, "mut"));
    const rows = node("ul", "", "changes-list");
    const row = (tag, tone, text, where, operation) => {
      const item = node("li");
      const words = node("div");
      words.append(node("p", text));
      if (where) {
        const place = node("p", "", "mut where");
        place.append(...placeNodes(where));
        words.append(place);
      }
      item.append(node("span", tag, "tag " + tone), words);
      if (operation) {
        const see = button("看字段", "small");
        see.setAttribute("aria-label", "看字段：" + (where || text));
        see.dataset.f = "see-" + rows.children.length;
        see.onclick = () => show({ tab: "fields", op: operation });
        item.append(see);
      }
      rows.append(item);
    };
    for (const change of result.changes) {
      const words = changeWords(change);
      const operation = state.list.find(item => words.where && (words.where + " ").startsWith(operationKey(item.operation || item.before) + " "));
      row(words.tag, words.tone, words.text, words.where, operation?.key);
    }
    for (const item of addedAndRemoved(state.list, result)) {
      const added = item.tag === "add";
      row(added ? "新增" : "删除", added ? "add" : "break", added ? "新增接口" : "删掉接口", item.key, item.key);
    }
    return [verdict, rows.children.length ? rows : node("p", "没有影响调用方的变化。", "mut"),
      result.truncated ? node("p", "变化太多，只列出了一部分。", "hint") : null,
      node("p", "这里比较两个版本的契约，不是检查结论。发布时会再核对；可能影响现有调用方的改动，发布时要写明原因或逐条放行。", "hint")];
  }

  function drawFields(state) {
    if (state.pending) return [loading("正在读取契约…")];
    if (state.error) return failure("读不到这份契约。" + state.error.message, page.references, readKey(entry(route.to)));
    if (!state.chosen) return [node("p", "这份契约没有定义接口。", "mut")];
    const item = state.chosen;
    return [
      state.beforeError ? node("p", "读不到“从这个版本”的契约，下面没有标出改动。" + state.beforeError.message, "notice error") : null,
      state.comparison?.error ? node("p", "读不到兼容性比较，不兼容的接口没有标出。" + state.comparison.error.message, "notice error") : null,
      fieldsView({
        focus: focusOf(item.operation),
        entry: item, difference: diffOperation(state.before ? item.before : null, item.operation), contract: state.contract,
        gateway: current().item.asset.origin === "EXTERNAL_PROVIDER", against: state.before ? entry(route.from)?.label : "",
      }),
    ];
  }

  function drawTry(state) {
    const to = entry(route.to);
    if (state.pending) return [loading("正在读取契约…")];
    if (state.error) return failure("读不到这份契约。" + state.error.message, page.references, readKey(to));
    const item = state.chosen;
    if (!item?.operation) return [node("p", "“换到这个版本”里没有这个接口，不能试调。请选另一个接口。", "mut")];
    const { asset } = current().item;
    const { operation } = item;
    const key = readKey(to) + "|" + item.key;
    let view = page.consoles.get(key);
    if (!view) {
      const target = page;
      view = debugConsole({
        operation, targets: state.contract.debug_targets || [], path: contractPath(to),
        session: history.session(page.productID, asset.workspace_id), signal: page.signal,
        gateway: asset.origin === "EXTERNAL_PROVIDER", restore: page.restore || undefined,
        onSent: sent => history.add({
          ...sent, productID: target.productID, workspaceID: asset.workspace_id, assetID: target.assetID, assetName: asset.display_name,
          revisionID: to.revisionID, method: operation.method, path: operation.path, name: operation.summary || operation.path,
        }),
      });
      page.consoles.set(key, view);
    }
    if (!page.log) {
      page.log = node("details", "", "technical requests-of-api");
      page.log.append(node("summary", "这个 API 已发送的请求"),
        history.view(page.productID, asset.workspace_id, { assetID: page.assetID, signal: page.signal }));
    }
    const head = node("div", "", "operation-head");
    head.append(node("h2", operation.summary || operation.path), node("p", "按 " + to.label + " 的契约试调。", "mut"));
    return [head, view, page.log];
  }

  const sourceSide = () => page.sourceSide === "from" && entry(route.from) || entry(route.to);

  function drawSource() {
    const from = entry(route.from);
    const to = entry(route.to);
    const side = sourceSide();
    const parts = [];
    if (from && from.revisionID !== to.revisionID) {
      const box = node("div", "", "seg");
      box.setAttribute("role", "group");
      box.setAttribute("aria-label", "看哪一边的原文");
      for (const [name, item] of [["to", to], ["from", from]]) {
        const control = button(item.label);
        control.setAttribute("aria-pressed", String(item === side));
        control.dataset.f = "src-" + name;
        control.onclick = () => {
          page.sourceSide = name;
          render();
        };
        box.append(control);
      }
      parts.push(box);
    }
    const source = sourceOf(side);
    if (source.pending) parts.push(loading("正在读取原文…"));
    else if (source.error) parts.push(...failure("读不到原文。" + source.error.message, page.sources, readKey(side)));
    else parts.push(sourceFiles(source.value, "contract-source-file"));
    return parts;
  }

  // --- the line of drafts and versions --------------------------------------

  async function download(item) {
    const { asset } = current().item;
    try {
      // By its identifier a release is downloaded with the grant for its
      // evidence; a reader downloads what the slot serves.
      const from = page.reading ? contractPath(item) : assetPath(page.productID, page.assetID) + "/releases/" + segment(item.releaseID);
      const content = await api(from + "/artifact", { signal: page.signal, artifact: true });
      saveFile(content, asset.asset_key + "-" + item.label + ".json");
      context.toast("开始下载 " + item.label + " 的制品");
    } catch (error) {
      context.toast("没有下载：" + error.message);
    }
  }

  function sidePage() {
    const target = page;
    return {
      context, productID: page.productID, productName: productName(page.productID), asset: current().item.asset,
      revisions: page.revisions, releases: page.releases, permissions: page.permissions, evidence: page.evidence,
      names: revisionID => api(revisionPath(target.productID, target.assetID, revisionID) + "/reference")
        .then(contract => new Map((contract.operations || []).map(operation => [operationKey(operation), operation.summary])),
          () => new Map()),
      changed: () => {
        if (page !== target) return;
        context.board.refresh(target.productID).then(() => {
          if (page === target) load();
        });
      },
    };
  }

  function actions(item, anchor, at = {}) {
    const items = readable() ? [{ label: "查看这个版本", icon: "open", run: () => look(item.key) }] : [];
    if (page.permissions.publisher) {
      items.push({
        label: "发布到…", icon: "publish",
        run: () => context.publishEntry(page.productID, page.assetID,
          item.releaseID ? { releaseID: item.releaseID } : { draft: item.revisionID }, page.releases, anchor),
      });
    }
    if (page.evidence) items.push({ label: "设为对比起点", icon: "compare", run: () => show({ from: item.key }) },
      { label: "设为对比终点", icon: "right", run: () => show({ to: item.key }) });
    if (page.evidence) items.push({ label: "查看检查", icon: "check", run: () => openChecks(sidePage(), item.revisionID, item.label) });
    if (item.releaseID && readable()) items.push({ label: "下载制品", icon: "import", run: () => download(item) });
    items.push({ label: "出处", icon: "history", run: () => openOrigin(sidePage(), item) });
    context.menu(items, { anchor, ...at, title: item.label });
  }

  // One draft or version. role names the side of the comparison it is on.
  function lineRow(item, role) {
    const found = current();
    const row = node("li");
    const top = node("div", "", "tl-top");
    const shown = readable() && item.key === route.to;
    const control = chip(item, item.kind === "draft" ? "new" : shown ? "" : "old", "tl-" + item.key);
    if (shown) control.setAttribute("aria-current", "true");
    // Without the contract there is nothing to show but where it came from.
    if (!page.evidence) delete control.dataset.drag;
    control.setAttribute("aria-label", readable() ? "查看 " + item.label : item.label + " 的出处");
    control.onclick = readable() ? () => look(item.key) : () => openOrigin(sidePage(), item);
    const more = button("", "ib", "more");
    more.setAttribute("aria-label", item.label + " 能做的事");
    more.setAttribute("aria-haspopup", "menu");
    more.dataset.f = "tlm-" + item.key;
    more.onclick = () => actions(item, more);
    top.append(control, node("span", role, "tl-role"), more);
    const check = item.summary ? draftCheckWords({ status: item.check, summary: item.summary })
      : item.check ? checkWords[item.check] || statuses[item.check] || item.check : "";
    const waived = item.release?.review_id ? "旧审批"
      : item.release?.waivers?.length ? "放行 " + item.release.waivers.length + " 条规则" : "";
    const meta = node("p", "", "tl-meta");
    for (const part of [item.by && person(item.by, page.entries.map(one => one.by)), timeText(item.at), check && node("span", check, item.check === "FAIL" ? "bad" : ""), waived]) {
      if (part) meta.append(...meta.childNodes.length ? [" · "] : [], part);
    }
    row.append(top, meta);
    const places = placesOf(item, found.item, found.destinations);
    if (places?.length) row.append(node("p", places.map(placeWords).join("、"), "tl-places"));
    else if (places === null) row.append(node("p", "读不到生效位置", "mut"));
    row.addEventListener("contextmenu", event => {
      event.preventDefault();
      actions(item, more, event.clientX ? { x: event.clientX, y: event.clientY } : {});
    });
    return row;
  }

  // --- the whole ------------------------------------------------------------

  function render() {
    if (!running || !page?.ready || context.drag.active) return;
    const found = current();
    if (!found) return;
    const { item, destinations } = found;
    const { asset } = item;
    page.permissions = permittedOn(context.roles(page.productID, asset.workspace_id), asset);
    if (!page.parts || !element.contains(page.parts.head)) skeleton();
    const to = entry(route.to);
    const from = entry(route.from);
    const state = operations();
    if (state.chosen) route.op = state.chosen.key;
    const offered = offeredTabs();
    const tab = offered.includes(route.tab) ? route.tab : offered[0] || "";
    const placed = JSON.stringify([item.placements, destinations.length, asset.lifecycle]);
    const side = [route.from, route.to].join(">");
    const comparison = tab && from && from.revisionID !== to.revisionID ? comparisonOf(from.revisionID, to.revisionID) : null;
    const compared = comparison && Object.keys(comparison)[0];
    const read = [state.pending, Boolean(state.error), Boolean(state.beforeError), compared].join();
    const names = JSON.stringify(context.board.state().map(ps => ps.items.map(one => one.asset.display_name)));

    part("head", JSON.stringify([asset.display_name, asset.lifecycle, asset.responsible, asset.contact, names, page.permissions.author, page.permissions.publisher, destinations.length]),
      () => header(asset));
    if (refocus) {
      refocus = false;
      page.parts.head.querySelector("#contract-api")?.focus({ preventScroll: true });
    }
    const { author, publisher, owner } = page.permissions;
    const replaced = endNotice(asset)?.replacement;
    const successor = replaced ? context.board.asset(page.productID, replaced)?.asset : undefined;
    part("note", JSON.stringify([page.errors, page.evidence, page.listed, page.faults, author, publisher, owner, endNotice(asset), successor?.display_name, successor?.lifecycle]), () => [
      drawEnd(asset, successor),
      ...page.errors.map(text => node("p", text, "notice error")),
      ...(page.reading ? page.faults : []).map(text => node("p", text, "notice")),
      page.evidence || page.reading ? null : node("p",
        page.listed
          ? "当前身份不能读取这个 API 的契约内容（需要产品负责人，或这个工作区的作者、发布人、维护人或评审人）。下面只列出版本和生效位置。"
          : "当前身份不能读取这个 API 的版本和契约内容（需要产品负责人，或这个工作区里的角色）。", "notice"),
      // Who came to read the documentation is not told who publishes it.
      page.evidence ? roleHint(page.productID, asset.workspace_id, page.permissions, { signal: page.signal, members: page.members }) : null,
    ]);
    page.work.classList.toggle("no-ops", Boolean(state.none));
    page.work.classList.toggle("only-list", !readable());
    const ofAPI = wholeTabs.includes(tab);
    page.work.classList.toggle("whole", ofAPI);
    element.classList.toggle("of-api", ofAPI);
    page.panes.ops.element.hidden = Boolean(state.none) || ofAPI;
    page.panes.line.element.hidden = ofAPI;
    page.parts.foot.hidden = ofAPI;
    page.parts.standing.hidden = ofAPI;
    // The announcements in force, above whatever of the API is on show.
    const ref = assetRef();
    const { box } = inForce();
    if (page.parts.current.firstChild !== box) page.parts.current.replaceChildren(box);
    const query = route.list || {};
    redraw("ops", [side, read, state.chosen?.key, state.list.map(one => one.tag).join(), query.ops, query.seek], () => {
      if (!state.none) {
        page.panes.ops.draw({
          list: state.list, chosen: state.chosen, pending: state.pending, error: state.error, ops: query.ops, seek: query.seek,
        });
      }
    });
    page.parts.compare.hidden = !page.evidence || ofAPI;
    part("compare", JSON.stringify([side, page.entries.map(one => one.key)]), () => page.evidence ? drawCompare() : []);
    const standing = standingNow();
    part("standing", JSON.stringify(standing), () => drawStanding(standing));
    const count = comparison?.value && !state.pending
      ? comparison.value.changes.length + addedAndRemoved(state.list, comparison.value).length : null;
    part("tabs", JSON.stringify([offered, tab, count]), () => drawTabs(offered, tab, count));
    page.parts.panel.hidden = !tab;
    if (tab) page.parts.panel.setAttribute("aria-labelledby", "contract-tab-" + tab);
    const source = tab === "source" ? sourceOf(sourceSide()) : null;
    // What is typed in the console stays until another operation is chosen.
    const content = tab === "try" ? [tab, readKey(to), state.chosen?.key, state.pending, Boolean(state.error)]
      : [tab, side, state.chosen?.key, route.at, read, page.sourceSide, source && Object.keys(source)[0]];
    part("panel", ofAPI ? tab : content.join("|"), () => {
      if (ofAPI) {
        return whole(tab, module => tab === "users" ? module.usersTab(context, ref)
          : module.historyTab(context, ref, { selected: route.list?.item, onSelect: chooseItem, openVersion })).box;
      }
      if (tab === "fields") return drawFields(state);
      if (tab === "changes") return drawChanges(state);
      if (tab === "try") return drawTry(state);
      if (tab === "source") return drawSource();
      return [];
    });
    pointOut();
    redraw("line", [side, query, placed, page.entries.map(one => [one.key, one.check, one.by?.subject]),
      page.permissions.publisher, page.evidence, page.reading], () => page.panes.line.draw({
      entries: page.entries, to: route.to, from: route.from, evidence: page.evidence, reading: page.reading, query,
    }));
    if (!page.parts.foot.firstChild?.open) {
      part("foot", [route.to, page.releases.length, page.revisions.length].join(), () => technical(sidePage(), to, page.signal));
    }
    write();
  }

  // --- the route ------------------------------------------------------------

  function message(text, ...more) {
    page?.controller.abort();
    page = null;
    element.replaceChildren(node("h1", "契约"), node("p", text, "notice"), ...more);
  }

  // Without an API in the address: the one seen last, or the first.
  function pickFirst() {
    const states = context.board.state();
    const assets = boardAssets();
    const [productID, assetID] = lastSeen();
    const last = assets.find(one => one.ps.product.product_id === productID && one.item.asset.api_asset_id === assetID);
    const wanted = context.products().filter(product => readsProduct(context.caller(product.product_id)));
    const reading = states.length < wanted.length || states.some(ps => ps.loading && !ps.read);
    const found = last || !reading && assets[0];
    if (found) return [found.ps.product.product_id, found.item.asset.api_asset_id];
    if (wanted.length && reading) {
      element.replaceChildren(loading("正在读取…"));
      return null;
    }
    const failed = states.find(ps => ps.status === "error");
    if (failed) {
      const again = button("再读一次", "", "refresh");
      again.onclick = () => context.board.refresh();
      message(failed.error, again);
    } else if (!wanted.length) message("当前身份在这些产品里没有可以看的 API 契约。需要产品负责人或工作区里的角色。");
    else {
      const register = context.products().some(product => context.caller(product.product_id)?.workspaces
        .some(workspace => workspace.roles.includes("workspace_maintainer")));
      const fresh = button("登记新的 API", "go", "plus");
      fresh.onclick = () => context.registerNew();
      message("还没有 API。", ...register ? [fresh] : []);
    }
    return null;
  }

  function sync() {
    if (!running) return;
    let { productID, assetID } = route;
    if (!assetID) {
      const first = pickFirst();
      if (!first) return;
      [productID, assetID] = first;
      route = { ...route, productID, assetID };
    }
    if (!page || page.productID !== productID || page.assetID !== assetID) open(productID, assetID);
    const item = context.board.asset(productID, assetID);
    const state = context.board.product(productID);
    if (!item && !page.direct) {
      if (readsProduct(context.caller(productID)) && !state?.read) return;
      if (page.asking) return;
      page.asking = true;
      const target = page;
      api(assetPath(productID, assetID), { signal: target.signal }).then(asset => {
        if (page !== target) return;
        target.direct = asset;
        sync();
      }, error => {
        if (page === target && !target.signal.aborted) message(error.message);
      });
      return;
    }
    remember(productID, assetID);
    // What was imported or released since is read again.
    const now = item ? signature(item) : "";
    if (page.signature === undefined || now !== page.signature) {
      page.signature = now;
      load();
    } else render();
  }

  const dragKind = {
    source: control => control.dataset.compare ? { key: control.dataset.compare } : null,
    check(held, target) {
      const side = target.dataset.compareBox;
      return side ? { ok: true, text: side === "from" ? "从它开始对比" : "换到它" } : null;
    },
    drop(held, target) {
      show({ [target.dataset.compareBox]: held.key });
      context.announce(target.dataset.name + "：" + entry(held.key)?.label);
    },
  };

  return {
    element,
    start(params) {
      let next = readRoute(params);
      // Without an API named, what was on show stays.
      if (!next.assetID && page) next = { ...route };
      const same = page && next.productID === page.productID && next.assetID === page.assetID;
      if (!same) route = next;
      else if (location.hash !== written) {
        // Another address of the same API: a link, or back and forward.
        const named = Boolean(next.from || next.to);
        // A field is opened at with the sides its version takes by itself.
        route = { ...next, from: next.from || (next.at ? "" : route.from), to: next.to || route.to, op: next.op || route.op };
        page.byUser ||= named;
      }
      if (!running) {
        running = true;
        leave = [context.board.subscribe(sync), context.drag.register(dragKind), context.drag.onEnd(render),
          onUsage(() => page?.whole.forEach(made => made.view?.reload()))];
      }
      context.board.ensure();
      forget();
      if (same && page.ready) takeRecall();
      sync();
      // Coming back to the view, what others may have done is read again.
      if (same) page.whole.get("history")?.view?.select(route.list?.item);
    },
    stop() {
      running = false;
      leave.forEach(stop => stop());
      leave = [];
    },
    keydown(event) {
      if (!page?.ready) return false;
      if (event.key.toLowerCase() === "p" && page.permissions.publisher) {
        event.preventDefault();
        context.publishHere(page.productID, page.assetID);
        return true;
      }
      if (event.key === "/" && page.panes && !page.panes.ops.element.hidden && page.panes.ops.focusSearch()) {
        event.preventDefault();
        return true;
      }
      return false;
    },
  };
}

export const contractView = {
  id: "contract", label: "契约", icon: "contract", key: "3", place: "main",
  available: context => context.products().length > 0,
  create,
};
