import {
  api, assetPath, badge, button, card, empty, field, icon, list, loading, methodTag, node, page, productPath, revisionPath, segment,
} from "./workbench.js";
import { targetName } from "./publication.js";
import { clock } from "./reference-debug.js";
import { revisionReference } from "./revision-reference.js";

const settle = promise => promise.then(value => ({ value }), error => ({ error }));

// versionsOf lists what of an asset can be read, the newest first: its
// releases, each with the publication targets it is in effect on, and then
// the revisions no release was prepared on. slots is null when the caller
// may not read where the asset is published. routed holds the slots of an
// external provider API on the egress gateway, each with its target, and
// is null when they could not be read: a release is in effect there once
// all its routes are active. left holds, by slot, the operation that last
// took each release off the slot: a release that is in effect nowhere and
// that no slot points at is told by it from one that was never published.
function versionsOf(revisions, releases, slots, targets, routed, left) {
  const sequences = new Map(revisions.map(item => [item.revision_id, item.revision_sequence]));
  const names = new Map(releases.map(item => [item.release_id, item.version]));
  const named = slot => {
    const target = targets.find(item => item.publication_target_id === slot.publication_target_id);
    return target ? targetName(target) : slot.publication_target_id;
  };
  const gateway = ({ target }) => "网关 " + target.gateway_pool + " / " + target.gateway_key;
  const versions = releases.toSorted((a, b) => Date.parse(b.prepared_at) - Date.parse(a.prepared_at)).map(release => {
    const active = (slots || []).filter(slot => slot.visibility === "ACTIVE" && slot.active_release_id === release.release_id);
    const routes = (routed || []).filter(({ slot }) => slot.active_release_id === release.release_id);
    // A blocked slot hands its release to nobody, so the release is not in effect there.
    const effective = [
      ...active.filter(slot => !slot.blocked).map(named),
      ...routes.filter(({ slot }) => !slot.blocked && slot.route_summary === "ALL_ACTIVE").map(gateway),
    ];
    // Where the release was published and is no more, the place it left last first.
    const gone = [
      ...(slots || []).map(slot => ({ where: named(slot), operation: left.get(slot)?.get(release.release_id) })),
      ...(routed || []).map(item => ({ where: gateway(item), operation: left.get(item.slot)?.get(release.release_id) })),
    ].filter(item => item.operation).sort((a, b) => Date.parse(b.operation.occurred_at) - Date.parse(a.operation.occurred_at));
    return {
      key: "release:" + release.release_id, revisionId: release.revision_id, sequence: sequences.get(release.revision_id),
      release: release.version, effective,
      blocked: [...active.filter(slot => slot.blocked).map(named), ...routes.filter(({ slot }) => slot.blocked).map(gateway)],
      unsettled: routes.filter(({ slot }) => !slot.blocked && slot.route_summary !== "ALL_ACTIVE").map(gateway),
      gone: gone.map(({ where, operation }) => "在 " + where +
        (operation.release_id ? " 被 " + (names.get(operation.release_id) || "另一个 Release") + " 替换" : " 被撤销")),
      state: effective.length ? "EFFECTIVE" : !slots || !routed ? "UNKNOWN" :
        active.length || routes.length || !gone.length ? "PREPARED" : gone[0].operation.release_id ? "REPLACED" : "WITHDRAWN",
    };
  });
  const released = new Set(releases.map(item => item.revision_id));
  for (const revision of revisions.toSorted((a, b) => b.revision_sequence - a.revision_sequence)) {
    if (!released.has(revision.revision_id)) {
      versions.push({
        key: "revision:" + revision.revision_id, revisionId: revision.revision_id, sequence: revision.revision_sequence,
        effective: [], blocked: [], unsettled: [], gone: [], state: "REVISION",
      });
    }
  }
  return versions;
}

const standing = {
  EFFECTIVE: "已生效", PREPARED: "已准备，未生效", REPLACED: "已被替换", WITHDRAWN: "已撤销", UNKNOWN: "发布状态未知",
  REVISION: "未准备 Release",
};

function versionLabel(version) {
  return [version.release, version.sequence ? "修订 #" + version.sequence : "", standing[version.state]].filter(Boolean).join(" · ");
}

// Only a release in effect is the documentation of the API. Anything else
// says so above what it shows.
function standingView(version) {
  const blocked = (version.blocked.length ? "在 " + version.blocked.join("、") + " 的发布被访问阻断。" : "") +
    (version.unsettled.length ? "在 " + version.unsettled.join("、") + " 的路由还没有全部生效。" : "");
  if (version.state === "EFFECTIVE") {
    return [badge("ACTIVE", "已生效"), node("span", "生效于 " + version.effective.join("、") + (blocked ? "；" + blocked : ""), "muted")];
  }
  const past = "这个 Release 发布过，后来" + version.gone.join("、") + "，不是当前的正式文档。";
  const notes = {
    PREPARED: [badge("RELEASE_PENDING", "未生效"), "这个 Release 没有在任何发布目标上生效，不是正式文档。" + blocked],
    REPLACED: [badge("SUPERSEDED", "已被替换"), past],
    WITHDRAWN: [badge("WITHDRAWN", "已撤销"), past],
    UNKNOWN: [badge("UNKNOWN", "发布状态未知"), "当前身份读不到此资产的发布状态，无法确认这个版本是否已生效。"],
    REVISION: [badge("DRAFT", "未发布"), "这是还没有准备 Release 的修订，内容可能还会变化，不是正式文档。"],
  };
  const [mark, text] = notes[version.state];
  return [mark, node("p", text, "notice")];
}

// A column of methods reads better with the longer ones cut short.
function briefMethod(method) {
  const tag = methodTag(method);
  tag.textContent = { DELETE: "DEL", OPTIONS: "OPT" }[method] || method;
  return tag;
}

// The debug requests of before that the page keeps, in its memory only.
const remembered = 20;

// How many of a slot's newest operations are read to learn what became of
// the releases that are no longer on it.
const recalled = 500;

// documentationPanel is the interface documentation of one workspace. On
// the left its HTTP API assets are folders, each holding the operations of
// the asset; folders open and close on their own. Beside them is the
// operation chosen, with its debug console. A folder holds the newest of
// its asset's releases that is in effect; the reader can change to another
// release or to an unreleased revision, which is marked as what it is, and
// the folder then holds that version's operations. openAsset shows an asset
// and a revision of it in the catalogue.
//
// The panel has a second page, history: the debug requests sent since the
// workspace was opened, each to be shown again in the documentation as it
// was typed and answered. They are kept without credentials, in this page
// alone, and go with it. show brings the documentation in front of the
// reader, and onHistory hears how many requests are kept.
export function documentationPanel({ product, workspace, signal, openAsset, show, onHistory = () => {} }) {
  const element = node("div", "", "documentation");
  const query = node("input");
  query.type = "search";
  query.maxLength = 120;
  query.autocomplete = "off";
  query.placeholder = "名称、键或领域";
  const form = node("form", "", "documentation-search");
  form.setAttribute("role", "search");
  form.setAttribute("aria-label", "查找 API 资产");
  form.append(field("查找 API 资产", query, "documentation-query"));
  const assets = node("ul", "", "documentation-assets");
  const status = node("p");
  status.setAttribute("role", "status");
  const more = button("加载更多", "secondary small more");
  more.hidden = true;
  const tree = card("API 资产", { level: "h2", iconName: "asset", className: "documentation-tree" });
  tree.append(form, assets, status, more);
  const forget = button("清空", "small secondary");
  const history = card("已发送的调试请求", { level: "h2", iconName: "history", className: "request-history", actions: [forget] });
  const requests = node("div");
  history.append(requests,
    node("p", "只保存在当前页面里，最多 " + remembered + " 条，不含凭据。刷新页面或切换工作区后清空。", "hint"));
  const reader = node("section", "", "card documentation-reader");
  reader.setAttribute("aria-label", "接口文档");
  reader.append(empty("从左侧选择一个 API 资产，阅读它的接口文档。"));
  element.append(tree, reader);

  // What a reader chose and typed for debugging, kept while the workspace is on show.
  const session = { credentials: {} };
  const entries = new Map();
  const past = [];
  let started = false;
  let listing;
  let viewing;
  let next = "";
  let filter = "";
  let wanted; // the folder whose asset the reader is to show
  let shown; // what the reader shows: a folder, what was read of its asset, and an operation

  function say(kind, text = "") {
    status.className = { loading: "loading", empty: "empty", error: "notice error" }[kind] || "";
    status.textContent = text;
  }

  // routesOf reads the slot of an external provider API on each of its
  // gateway route targets (ADR-0009). An asset of IDP's own has none.
  async function routesOf(asset) {
    if (asset.origin !== "EXTERNAL_PROVIDER") return [];
    const root = productPath(product) + "/gateway-route-targets";
    const targets = (await list(root, signal)).filter(item => item.api_asset_id === asset.api_asset_id);
    return Promise.all(targets.map(async target => ({
      target,
      slot: await api(root + "/" + segment(target.gateway_route_target_id) + "/assets/" + segment(asset.api_asset_id), { signal }),
    })));
  }

  // leftOf reads what last took each of the releases named off a slot: the
  // newest operation that changed the slot from that release to another or
  // to none. A release the slot points at has not left it, and one found in
  // no operation was never on the slot. The operations are read from the
  // newest, until each release is found or `recalled` of them are read; a
  // slot whose operations cannot be read tells nothing.
  async function leftOf(path, slot, ids) {
    const left = new Map();
    const sought = new Set(ids);
    sought.delete(slot.active_release_id);
    if (!Number.isSafeInteger(slot.generation)) return left;
    try {
      for (let end = slot.generation; end > Math.max(1, slot.generation - recalled) && sought.size;) {
        const after = Math.max(0, end - 100);
        const { items } = await api(path + "/operations?after_generation=" + after + "&page_size=" + (end - after), { signal });
        for (const operation of items.toReversed()) {
          const previous = operation.previous_release_id;
          if (previous && previous !== operation.release_id && sought.delete(previous)) left.set(previous, operation);
        }
        end = after;
      }
    } catch { /* told by what was read */ }
    return left;
  }

  // gather reads what there is to show of an asset: its versions, the one to
  // open on, and the contract of that one.
  async function gather(asset, revisionId) {
    const base = assetPath(product, asset.api_asset_id);
    const [revisions, releases, slots, targets, routed] = await Promise.all([
      settle(list(base + "/revisions", signal)), settle(list(base + "/releases", signal)),
      settle(list(base + "/publications", signal)), settle(list(productPath(product) + "/publication-targets", signal)),
      settle(routesOf(asset)),
    ]);
    const root = productPath(product);
    const ids = (releases.value || []).map(item => item.release_id);
    const places = [
      ...(slots.value || []).map(slot => [slot, root + "/publication-targets/" + segment(slot.publication_target_id)]),
      ...(routed.value || []).map(({ target, slot }) => [slot, root + "/gateway-route-targets/" + segment(target.gateway_route_target_id)]),
    ];
    const left = new Map(await Promise.all(places.map(async ([slot, place]) =>
      [slot, await leftOf(place + "/assets/" + segment(asset.api_asset_id), slot, ids)])));
    const versions = versionsOf(revisions.value || [], releases.value || [], slots.value || null, targets.value || [],
      routed.value || null, left);
    const version = versions.filter(item => item.revisionId === revisionId).sort((a, b) => b.effective.length - a.effective.length)[0] ||
      versions.find(item => item.state === "EFFECTIVE") || versions[0];
    if (!version) return { versions, failed: revisions.error || releases.error };
    return { versions, version, ...await contractOf(asset, version, signal) };
  }

  async function contractOf(asset, version, current) {
    const path = revisionPath(product, asset.api_asset_id, version.revisionId);
    const read = await settle(api(path + "/reference", { signal: current }));
    return { path, contract: read.value, failed: read.error };
  }

  // folder is the entry of an asset in the tree. What is read of the asset
  // is undefined until asked for, and null while it is being read.
  function folder(asset) {
    const item = node("li");
    const toggle = button("", "documentation-folder");
    const count = node("small");
    toggle.append(icon("open", "icon documentation-chevron"), icon("folder", "icon documentation-closed"),
      icon("folderOpen", "icon documentation-opened"), node("span", asset.display_name, "documentation-name"), count);
    toggle.title = asset.display_name + " · " + asset.asset_key;
    const children = node("div", "", "documentation-entries");
    item.append(toggle, children);
    const entry = { asset, item, toggle, count, children, expanded: false, read: undefined, turn: 0, rows: [], sought: "" };
    toggle.onclick = () => {
      entry.expanded = !entry.expanded;
      if (entry.expanded && entry.read === undefined) populate(entry);
      mark();
    };
    entries.set(asset.api_asset_id, entry);
    return entry;
  }

  // populate reads an asset into its folder, and tells whether nothing has
  // been asked of the folder since.
  async function populate(entry, revisionId = "") {
    const turn = ++entry.turn;
    entry.read = null;
    fill(entry);
    const read = await gather(entry.asset, revisionId);
    if (signal.aborted || turn !== entry.turn) return false;
    entry.read = read;
    fill(entry);
    mark();
    return true;
  }

  // fill lists in a folder the operations of the version read of its asset.
  function fill(entry) {
    const { read, children, asset } = entry;
    entry.rows = [];
    entry.count.textContent = "";
    if (!read) {
      children.replaceChildren(loading("正在读取接口…"));
      return;
    }
    const operations = read.contract?.operations || [];
    if (!operations.length) {
      children.replaceChildren(node("p", read.failed ? read.failed.message :
        read.version ? "这份契约没有定义接口。" : "还没有导入修订。", "muted"));
      return;
    }
    entry.count.textContent = String(operations.length);
    const rows = node("ul", "", "documentation-operations");
    for (const operation of operations) {
      const name = operation.summary || operation.path;
      const row = button("", "documentation-operation");
      row.append(briefMethod(operation.method), node("span", name, "documentation-name"));
      row.title = operation.method + " " + operation.path;
      row.setAttribute("aria-label", operation.method + " " + name);
      row.onclick = () => choose(entry, operation);
      const line = node("li");
      line.append(row);
      rows.append(line);
      entry.rows.push({ row, line, operation });
    }
    const seek = node("input", "", "documentation-filter");
    seek.type = "search";
    seek.placeholder = "筛选接口";
    seek.setAttribute("aria-label", "筛选 " + asset.display_name + " 的接口");
    seek.value = entry.sought;
    // A short list is taken in at a glance.
    seek.hidden = operations.length <= 8;
    const unmatched = node("p", "没有匹配的接口。", "muted");
    const narrow = () => {
      entry.sought = seek.value;
      const text = seek.value.trim().toLowerCase();
      let matches = 0;
      for (const { line, operation } of entry.rows) {
        line.hidden = ![operation.method, operation.path, operation.summary].join(" ").toLowerCase().includes(text);
        if (!line.hidden) matches++;
      }
      unmatched.hidden = matches > 0;
    };
    seek.oninput = narrow;
    children.replaceChildren(seek, rows, unmatched);
    narrow();
  }

  // mark opens and closes the folders and points out the operation on show.
  function mark() {
    for (const entry of entries.values()) {
      entry.toggle.setAttribute("aria-expanded", String(entry.expanded));
      entry.children.hidden = !entry.expanded;
      for (const { row, operation } of entry.rows) {
        if (shown?.entry === entry && shown.operation === operation) row.setAttribute("aria-current", "page");
        else row.removeAttribute("aria-current");
      }
    }
  }

  // A reader further down the page, or under the tree, is brought into view.
  function bring() {
    const { top } = reader.getBoundingClientRect();
    if (top < 0 || top > innerHeight * .6) reader.scrollIntoView({ block: "start" });
  }

  // choose shows an operation of a folder: in the reader as it stands when
  // that already shows this version of the asset, else by showing the asset.
  // past is a request of before to show in the operation's console.
  function choose(entry, operation, past) {
    if (shown?.entry === entry && shown.read === entry.read && shown.reference) {
      shown.operation = operation;
      shown.reference.show(operation, past);
      mark();
    } else display(entry, operation, false, past);
    bring();
  }

  // hold has a folder hold the revision named, or any version when none is
  // named, and opens it. The reader waits meanwhile. It tells whether the
  // folder is still the one the reader is to show.
  async function hold(entry, revisionId, { fresh = false, focus = false } = {}) {
    wanted = entry;
    entry.expanded = true;
    if (entry.read && !fresh && (!revisionId || entry.read.version?.revisionId === revisionId)) return true;
    viewing?.abort();
    shown = undefined;
    const title = node("h2", entry.asset.display_name, "documentation-title");
    title.tabIndex = -1;
    const pending = loading("正在读取版本和发布状态…");
    pending.setAttribute("role", "status");
    reader.replaceChildren(title, pending);
    if (focus) title.focus({ preventScroll: true });
    mark();
    return await populate(entry, revisionId) && wanted === entry;
  }

  // reveal opens a folder and shows its asset in the reader. A revision is
  // named when the reader came for it from elsewhere: it is read afresh and
  // focus moves to it. at names the operation of it to show.
  async function reveal(entry, revisionId = "", at) {
    const arriving = Boolean(revisionId);
    // An operation the reader is brought to is not left filtered out of its folder.
    if (at) entry.sought = "";
    if (!await hold(entry, revisionId, { fresh: arriving, focus: arriving })) return;
    display(entry, at && entry.read.contract?.operations?.find(item => item.method === at.method && item.path === at.path), arriving);
  }

  // display shows in the reader what was read of a folder's asset, on the
  // operation named or else the first. past is a request of before to show
  // in that operation's console.
  function display(entry, operation, focus = false, past) {
    viewing?.abort();
    viewing = new AbortController();
    const current = AbortSignal.any([viewing.signal, signal]);
    wanted = entry;
    const { asset } = entry;
    const title = node("h2", asset.display_name, "documentation-title");
    title.tabIndex = -1;
    const governed = button("在 API 目录中查看", "small ghost", "asset");
    governed.onclick = () => openAsset(asset, entry.read?.version?.revisionId);
    const naming = node("div", "", "documentation-naming");
    naming.append(title, node("code", asset.asset_key, "muted"), governed);
    if (!entry.read.version) {
      shown = { entry, read: entry.read };
      reader.replaceChildren(naming, entry.read.failed ? node("p", entry.read.failed.message, "notice error") :
        empty("此资产还没有导入修订，暂无接口文档。"));
      mark();
      if (focus) title.focus({ preventScroll: true });
      return;
    }
    const choice = node("select");
    for (const item of entry.read.versions) choice.add(new Option(versionLabel(item), item.key));
    const state = node("div", "", "documentation-standing");
    const bar = node("div", "", "documentation-version");
    bar.append(field("版本", choice, "documentation-version-choice"), state);
    const body = node("div", "", "documentation-body");
    let request;
    // put shows a version that was read, on the operation named or else its first.
    function put(read, chosen, restore) {
      request?.abort();
      request = new AbortController();
      shown = { entry, read };
      choice.value = read.version.key;
      state.replaceChildren(...standingView(read.version));
      if (read.contract) {
        const operations = read.contract.operations || [];
        shown.operation = operations.includes(chosen) ? chosen : operations[0];
        shown.reference = revisionReference(read.contract, {
          path: read.path, session, signal: AbortSignal.any([request.signal, current]), operation: shown.operation, restore,
          gateway: entry.asset.origin === "EXTERNAL_PROVIDER",
          onSent: (sentFor, sent) => remember(entry, read, sentFor, sent),
        });
        body.replaceChildren(shown.reference.element);
      } else body.replaceChildren(node("p", read.failed.message, "notice error"));
      mark();
    }
    // Another version brings its own operations to the folder; the reader
    // stays on the operation it was on where the version has it.
    choice.onchange = async () => {
      const version = entry.read.versions.find(item => item.key === choice.value);
      const turn = ++entry.turn;
      state.replaceChildren(...standingView(version));
      const fetching = loading("正在读取接口文档…");
      fetching.setAttribute("role", "status");
      body.replaceChildren(fetching);
      const read = { versions: entry.read.versions, version, ...await contractOf(asset, version, current) };
      if (current.aborted || turn !== entry.turn) return;
      const before = shown.operation;
      entry.read = read;
      fill(entry);
      put(read, before && read.contract?.operations?.find(item => item.method === before.method && item.path === before.path));
    };
    reader.replaceChildren(naming, bar, body);
    put(entry.read, operation, past);
    if (focus) title.focus({ preventScroll: true });
  }

  // remember keeps a debug request that was answered or refused, newest
  // first, for as long as the page is open.
  function remember(entry, read, operation, sent) {
    past.unshift({
      ...sent, entry, revisionId: read.version.revisionId, method: operation.method, path: operation.path,
      name: operation.summary || operation.path,
    });
    past.length = Math.min(past.length, remembered);
    listPast();
  }

  // listPast lists the requests kept, newest first: when each was sent, how
  // it ended, what it was and where it went.
  function listPast() {
    onHistory(past.length);
    forget.hidden = !past.length;
    if (!past.length) {
      requests.replaceChildren(empty("还没有发送过调试请求。在「接口文档」里打开一个接口的「调试」，发送后会记在这里。"));
      return;
    }
    const data = node("table", "", "data requests");
    data.append(node("caption", "已发送的调试请求"));
    const head = node("tr");
    for (const heading of ["时间", "结果", "接口", "API 资产", "调试环境", "耗时"]) {
      const cell = node("th", heading);
      cell.scope = "col";
      head.append(cell);
    }
    const header = node("thead");
    header.append(head);
    const body = node("tbody");
    for (const record of past) {
      const outcome = record.answer ? String(record.answer.status) : "失败";
      const code = node("span", outcome, "debug-status");
      code.dataset.class = record.answer ? outcome[0] : "5";
      const result = node("div", "", "request-outcome");
      result.append(code);
      if (record.failure) result.append(node("small", record.failure, "muted"));
      const open = button("", "row-link");
      open.append(briefMethod(record.method), node("span", record.name));
      open.setAttribute("aria-label", "查看 " + clock.format(record.at) + " 的 " + record.method + " " + record.name);
      open.onclick = () => recall(record);
      const operation = node("div", "", "request-operation");
      operation.append(open, node("small", record.path, "muted"));
      const row = node("tr");
      for (const value of [clock.format(record.at), result, operation, record.entry.asset.display_name, record.target,
        record.answer ? record.answer.duration_ms + " ms" : null]) {
        const cell = node("td");
        cell.append(value ?? "—");
        row.append(cell);
      }
      body.append(row);
    }
    data.append(header, body);
    const wrap = node("div", "", "table-wrap");
    wrap.append(data);
    requests.replaceChildren(wrap);
  }

  // recall brings the documentation in front and shows a request of before
  // as it was typed, with the answer it got then, in the console of its
  // operation. Nothing is sent.
  async function recall(record) {
    const { entry } = record;
    show();
    if (!await hold(entry, record.revisionId)) return;
    if (entry.sought) {
      entry.sought = "";
      fill(entry);
    }
    const operation = entry.read.contract?.operations?.find(item => item.method === record.method && item.path === record.path);
    if (operation) choose(entry, operation, record);
    else display(entry);
  }

  // A page token belongs to the search it was issued for. A folder keeps
  // what it holds from one search to the next.
  async function load(reset) {
    listing?.abort();
    const controller = new AbortController();
    listing = controller;
    const current = AbortSignal.any([controller.signal, signal]);
    if (reset) {
      assets.replaceChildren();
      next = "";
      filter = query.value.trim();
    }
    more.hidden = true;
    say("loading", "正在加载 API 资产…");
    try {
      // The reference reads OpenAPI, so event assets are not listed.
      const params = new URLSearchParams({ workspace_id: workspace, api_kind: "HTTP" });
      if (filter) params.set("q", filter);
      const result = await page(productPath(product) + "/assets?" + params, 50, next, current);
      if (current.aborted) return;
      for (const asset of result.items) assets.append((entries.get(asset.api_asset_id) || folder(asset)).item);
      next = result.next_page_token || "";
      more.hidden = !next;
      // The asset on show stays in the tree whichever page of the list it is on.
      if (wanted && !filter && !wanted.item.isConnected) assets.prepend(wanted.item);
      if (assets.childElementCount) say("");
      else say("empty", filter ? "没有匹配的 HTTP API 资产。" : "此工作区还没有 HTTP API 资产。");
      if (!wanted && reset && result.items.length) reveal(entries.get(result.items[0].api_asset_id));
      mark();
    } catch (error) {
      if (!current.aborted) say("error", error.message);
    }
  }

  form.onsubmit = event => {
    event.preventDefault();
    load(true);
  };
  query.addEventListener("search", () => {
    if (!query.value && filter) load(true);
  });
  more.onclick = () => load(false);
  forget.onclick = () => {
    past.length = 0;
    listPast();
  };
  listPast();

  function start() {
    if (started) return;
    started = true;
    load(true);
  }

  return {
    element,
    history,
    start,
    open(asset, revisionId, at) {
      start();
      const entry = entries.get(asset.api_asset_id) || folder(asset);
      if (!filter && !entry.item.isConnected) assets.prepend(entry.item);
      reveal(entry, revisionId, at);
    },
  };
}
