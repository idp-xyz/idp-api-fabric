// The release board: every API the caller sees, and which version of it is in
// effect where. A version or a draft is dragged, picked up by the keyboard or
// chosen from a menu onto a destination, and the panel then shows what would
// change before anything is sent.
import { readsProduct } from "./access.js";
import { endedWords, permittedOn, retired } from "./asset-model.js";
import { boardActions } from "./board-actions.js";
import {
  batchKinds, behind, blockedBy, canTake, changedAt, columns, connectable, destinationName, destinationsOf, draftCheckWords, draftOf,
  external, filters, inRange, isGateway, isIngress, itemDestinations, matches, needsAttention, pageOf, placementOf, presentTo, publishable,
  sandboxRelease, servedRelease, slotState, sortable,
  unreadableVersion, versionOf,
} from "./board-model.js";
import { agoText, resolveRange, readRange, writeRange } from "./date-model.js";
import { dateRange } from "./date-range.js";
import { filterBar, replaceRoute } from "./filters.js";
import { droppedFiles, hasFiles } from "./import-drop.js";
import { readQuery } from "./route-model.js";
import { readTableQuery, writeTableQuery } from "./table-model.js";
import { dataTable } from "./table.js";
import { badge, button, node, timeText } from "./workbench.js";

let actions;
const opens = { size: 25 };
// What the board was left at, kept while other views are on show.
const chosen = { filter: "all", product: "", query: "", range: null, sort: [], page: 0, size: opens.size, picked: new Set() };
// The instants of the range, taken once when it is chosen.
let bounds = resolveRange(null);

function setRange(range) {
  chosen.range = range;
  bounds = resolveRange(range);
}

const key = (productID, assetID) => productID + "/" + assetID;

// The APIs of the board; with kept "retired", those that were retired.
function rows(context, kept = "items") {
  return context.board.state().flatMap(ps => (ps[kept] || []).map(item => ({
    id: key(ps.product.product_id, item.asset.api_asset_id), ps, item, destinations: ps.destinations,
    permissions: permittedOn(context.roles(ps.product.product_id, item.asset.workspace_id), item.asset),
  })));
}

function setup(context) {
  actions = boardActions(context);
  // The other views open the same panels and drag by the same rules.
  context.actions = actions;
  // Other views publish through the board.
  context.publish = (productID, assetID) => {
    context.navigate("board");
    context.board.refresh(productID).then(() => actions.publishFrom(productID, assetID));
  };
  context.board.subscribe(() => context.renderRail());
  // Who owns a product with an ingress, or writes contracts in one, may publish
  // an application (publish-app.js). files were dropped on the board.
  context.canPublishApp = () => context.board.state().some(ps => ps.destinations.some(isIngress) &&
    (context.roles(ps.product.product_id).owner ||
      context.caller(ps.product.product_id)?.workspaces.some(one => one.roles.includes("internal_author"))));
  context.publishApp = files => {
    context.publishFiles = files;
    context.navigate("publish-app");
  };
  context.palette.register(() => {
    const items = [];
    for (const { ps, item, destinations, permissions } of rows(context)) {
      const { asset } = item;
      const at = [ps.product.product_id, asset.api_asset_id];
      items.push({
        title: asset.display_name, hint: ps.product.display_name, icon: "contract", keywords: asset.asset_key + " " + asset.domain_key,
        extra: true, run: () => context.navigate("contract/" + at.join("/")),
      });
      const draft = draftOf(item);
      if (draft && permissions.author && permissions.publisher) {
        items.push({ title: "发布 " + asset.display_name + " 草稿 " + draft.sequence, hint: "操作", icon: "publish",
          keywords: asset.asset_key + " fabu", run: () => actions.publishFrom(...at) });
      }
      if (!permissions.publisher) continue;
      const sandbox = sandboxRelease(item, destinations);
      const production = itemDestinations(destinations, item).find(dest => dest.environment === "production" && publishable(dest) &&
        sandbox && canTake(item, { releaseID: sandbox.active_release_id }, dest, permissions, destinations).ok);
      if (sandbox && production && behind(item, destinations)) {
        items.push({ title: "把 " + asset.display_name + " 升到生产", hint: "操作", icon: "right", keywords: asset.asset_key + " shengchan",
          run: () => actions.openPlan(...at, { releaseID: sandbox.active_release_id }, production) });
      }
      for (const dest of itemDestinations(destinations, item).filter(isGateway)) {
        const served = servedRelease(placementOf(item, dest));
        if (!served || blockedBy(item, dest, served)) continue;
        items.push({ title: "重新下发 " + asset.display_name + " " + destinationName(dest, destinations), hint: "操作", icon: "refresh",
          keywords: asset.asset_key, extra: true, run: () => actions.openSlot(...at, dest, { redeliver: true }) });
      }
    }
    if (context.canPublishApp()) {
      items.push({ title: "发布应用", hint: "操作", icon: "publish", keywords: "publish fabu yingyong", run: () => context.publishApp() });
    }
    if (rows(context).some(row => row.permissions.author || row.permissions.maintainer)) {
      items.push({ title: "导入契约", hint: "操作", icon: "import", keywords: "openapi import", run: () => actions.pickFiles() });
    }
    for (const filter of filters.slice(1)) {
      items.push({ title: "只看" + filter.label, hint: "筛选", icon: "filter", run: () => {
        chosen.filter = filter.id;
        chosen.page = 0;
        context.navigate("board");
      } });
    }
    return items;
  });
}

function create(context) {
  const element = node("div", "", "board-view");
  const top = node("div", "", "top");
  const heading = node("h1", "发布板");
  const productSelect = node("select");
  productSelect.setAttribute("aria-label", "产品");
  const search = node("input");
  search.type = "search";
  search.placeholder = "筛选 API";
  search.setAttribute("aria-label", "按名称、键或领域筛选 API");
  search.autocomplete = "off";
  search.dataset.f = "board-search";
  const publisher = button("发布应用", "go", "publish");
  publisher.dataset.f = "board-publish-app";
  publisher.onclick = () => context.publishApp();
  const importer = button("导入契约", "go", "import");
  importer.dataset.f = "board-import";
  importer.onclick = () => actions.pickFiles();
  const again = button("", "ib", "refresh");
  again.setAttribute("aria-label", "刷新发布板");
  again.title = "刷新";
  again.onclick = () => context.board.refresh();
  top.append(heading, productSelect, search, importer, publisher);
  const segments = node("div", "", "seg");
  segments.setAttribute("role", "group");
  segments.setAttribute("aria-label", "快速筛选");
  const hint = node("div", "", "hint-bar");
  const words = node("p");
  words.append(node("b", "拖动版本就能发布。"), "把草稿拖到沙箱，把沙箱的版本拖到生产，把旧版本拖回去就是退回。契约文件也可以直接拖进来。");
  const dismiss = button("", "ib", "close");
  dismiss.setAttribute("aria-label", "关掉这条提示");
  dismiss.onclick = () => {
    localStorage.setItem("fabric-board-hint", "off");
    hint.hidden = true;
  };
  hint.append(words, dismiss);
  const range = dateRange({ id: "board-range", label: "最近变化", change: value => {
    setRange(value);
    narrowed();
  } });
  const changedRange = node("div", "", "board-range");
  changedRange.append(node("span", "最近变化", "mut"), range.element);
  const regroup = button("按产品分组", "ghost", "board");
  regroup.dataset.f = "board-regroup";
  regroup.title = "取消排序，恢复按产品分组和登记顺序";
  const columnsSlot = node("div");
  // The range is the only field, so it stays where a search box would: it
  // does not fold behind a button on a phone.
  const filterRow = filterBar({ label: "筛选发布板", search: changedRange, tools: [regroup, columnsSlot, again], clear: () => clear() });
  const tools = node("div", "", "board-tools");
  tools.append(segments, filterRow.element);
  const notices = node("div", "", "board-notices");
  const content = node("div", "", "board-content");
  const startHere = node("div");
  const fresh = node("div", "放在这里，登记成一个新的 API", "new-zone");
  element.append(top, tools, hint, notices, startHere, content, fresh);
  const bar = document.getElementById("bar");
  let unsubscribe = [];
  let frame = 0;
  let dirty = false;
  let table;
  let built = ""; // the columns the table was made for
  let reveal = ""; // the row to turn to

  const rowNode = id => content.querySelector("tr[data-row=\"" + CSS.escape(id) + "\"]");

  // The address says what is on show, so that it comes back after a reload.
  function address() {
    if (!unsubscribe.length) return;
    replaceRoute(["board"], {
      filter: chosen.filter === "all" ? "" : chosen.filter, product: chosen.product, q: chosen.query,
      ...writeRange(chosen.range), ...writeTableQuery(chosen, opens),
    });
  }

  // A change of what is listed begins at the first page.
  function narrowed() {
    chosen.page = 0;
    draw();
    address();
  }

  function clear() {
    Object.assign(chosen, { filter: "all", product: "", query: "" });
    setRange(null);
    narrowed();
    search.focus();
  }

  regroup.onclick = () => {
    chosen.sort = [];
    search.focus();
    narrowed();
    context.announce("已恢复按产品分组");
  };

  function picked() {
    return rows(context).filter(row => chosen.picked.has(row.id));
  }

  function drawBar() {
    const rowsPicked = picked();
    const count = rowsPicked.length;
    bar.hidden = !count;
    if (!count) return bar.replaceChildren();
    const focused = bar.contains(document.activeElement) ? document.activeElement.dataset.f : "";
    const sandbox = button(batchKinds.sandbox);
    sandbox.dataset.f = "bar-sandbox";
    sandbox.onclick = () => actions.openBatch("sandbox", picked());
    const production = button(batchKinds.production);
    production.dataset.f = "bar-production";
    production.onclick = () => actions.openBatch("production", picked());
    const clear = button("", "ib", "close");
    clear.setAttribute("aria-label", "取消选择");
    clear.onclick = () => {
      chosen.picked.clear();
      draw();
    };
    const away = rowsPicked.filter(row => !rowNode(row.id)).length;
    bar.replaceChildren(node("span", "已选 " + count + " 个" + (away ? "（其中 " + away + " 个不在这一页）" : "")), sandbox, production, clear);
    if (focused) bar.querySelector("[data-f=\"" + focused + "\"]")?.focus();
  }

  // --- cells ---------------------------------------------------------------

  function chip(row, { releaseID, draft, label, kind, where = "", place, stopped = false }) {
    const { item, permissions, ps } = row;
    const movable = permissions.publisher && (!draft || permissions.author);
    const control = node("button", label, "chip" + (kind ? " " + kind : "") + (stopped ? " stop" : ""));
    control.type = "button";
    control.dataset.g = "";
    control.dataset.product = ps.product.product_id;
    control.dataset.asset = item.asset.api_asset_id;
    if (draft) control.dataset.draft = draft;
    else control.dataset.release = releaseID;
    if (movable) control.dataset.drag = "";
    control.dataset.f = ["chip", item.asset.api_asset_id, draft || releaseID, place].join("-");
    control.setAttribute("aria-label", item.asset.display_name + " " + label + (where ? "，" + where : "") + "。回车查看" +
      (movable ? "，空格拿起后可发到其他去向" : ""));
    return control;
  }

  function slot(row, dest, column) {
    const { item, ps } = row;
    const placement = placementOf(item, dest);
    const run = context.runs.at(item.asset.api_asset_id, dest.target_id);
    let state = slotState(placement, item);
    if (run?.busy()) {
      const bars = run.steps.filter(entry => entry.kind === "route" && entry.title).map(entry => entry.state === "done" ? "done" :
        entry.state === "failed" ? "failed" : "waiting");
      const doing = !isIngress(dest) ? "正在发布 " + run.version : run.data.action === "WITHDRAW" ? "正在撤下" : "正在换上 " + run.version;
      state = { ...state, state: "busy", text: doing, bars: dest.kind === "GATEWAY_ROUTE" ? bars : [] };
    } else if (run?.state === "unknown") state = { ...state, state: "failed", text: "发布结果未确认" };
    else if (run?.state === "refused") state = { ...state, text: "上一次没有发出去", note: true };
    const box = node("div", "", "slot " + (state.state === "empty" ? "vacant" : state.state));
    const name = destinationName(dest, ps.destinations);
    if (publishable(dest)) {
      box.dataset.drop = "";
      box.dataset.product = ps.product.product_id;
      box.dataset.asset = item.asset.api_asset_id;
      box.dataset.kind = dest.kind;
      box.dataset.target = dest.target_id;
      box.dataset.name = item.asset.display_name + " " + name;
    }
    const open = () => run && run.state !== "done" ? actions.openRun(run) : actions.openSlot(ps.product.product_id, item.asset.api_asset_id, dest);
    box.onclick = open;
    box.oncontextmenu = event => {
      event.preventDefault();
      event.stopPropagation();
      actions.slotMenu(ps.product.product_id, item.asset.api_asset_id, dest, { x: event.clientX, y: event.clientY, anchor: event.target.closest("button") || box.querySelector("button") });
    };
    const siblings = presentTo(item, destinationsOf(ps.destinations, item.asset, column));
    if (siblings.length > 1) box.append(node("small", dest.kind === "PORTAL" ? dest.portal_key : dest.gateway_pool, "slot-name"));
    const releaseID = placement?.active_release_id;
    // The security roles are told where an API is in effect but not which
    // version, so no version is shown to them.
    const shown = Boolean(releaseID) && versionOf(item, releaseID, placement) !== unreadableVersion;
    if (shown) {
      const draftRun = chip(row, {
        releaseID, label: versionOf(item, releaseID, placement), kind: isLatest(item, releaseID) ? "" : "old",
        where: name, place: dest.target_id, stopped: state.blocked || placement.disabled,
      });
      draftRun.onclick = event => {
        event.stopPropagation();
        open();
      };
      box.append(draftRun);
    }
    const status = button(state.text, "slot-state");
    status.dataset.f = "slot-" + item.asset.api_asset_id + "-" + dest.target_id;
    if (!shown) status.dataset.g = "";
    else status.tabIndex = -1;
    status.setAttribute("aria-label", name + "：" + state.text + "。查看");
    status.onclick = event => {
      event.stopPropagation();
      open();
    };
    box.append(status);
    if (state.bars.length) {
      const lines = node("span", "", "lines");
      lines.setAttribute("aria-hidden", "true");
      lines.append(...state.bars.map(bar => node("i", "", bar === "done" ? "" : bar === "failed" ? "x" : "w")));
      box.append(lines);
    }
    return box;
  }

  const isLatest = (item, releaseID) => (item.releases?.[0]?.release_id ?? item.asset.overview?.latest_release?.release_id) === releaseID;

  function cell(row, column) {
    const { item, permissions, ps, destinations } = row;
    const { asset } = item;
    const quiet = text => {
      const box = node("div", "", "slot na");
      box.append(node("small", text));
      return box;
    };
    if (column.kind === "PORTAL" && column.audience !== "internal" && external(asset)) return quiet("不适用");
    const found = presentTo(item, destinationsOf(destinations, asset, column));
    // An own API takes calls through an ingress, once it is connected to one.
    const own = column.kind === "GATEWAY" && !external(asset);
    if (!found.length) {
      if (own && !connectable(asset)) return quiet("不适用");
      if (!permissions.owner) return quiet(own ? "未接入口" : "未配置");
      const box = node("div", "", "slot none");
      const set = button(own ? "未接入口，点此接上" : "未配置，点此启用", "setup");
      set.dataset.g = "";
      set.dataset.f = "setup-" + asset.api_asset_id + "-" + column.key;
      set.setAttribute("aria-label", asset.display_name + (own ? " 在" + column.name + "这一列未接入口，点此接上" : " " + column.name + "未配置，点此启用"));
      set.onclick = () => actions.openSetup(ps.product.product_id, asset.api_asset_id, column);
      box.append(set);
      return box;
    }
    if (!item.placements) return quiet("无权查看发布状态");
    const group = node("div", "", "slots");
    group.append(...found.map(dest => slot(row, dest, column)));
    return group;
  }

  function draftCell(row) {
    const { item, ps } = row;
    const draft = draftOf(item);
    const id = item.asset.api_asset_id;
    const checking = actions.checking(id);
    if (!draft) {
      const box = node("div", "", "slot na");
      box.append(node("small", !item.asset.overview ? "无权查看" : item.asset.overview.latest_revision ? "没有新草稿" : "还没有导入"));
      return box;
    }
    const box = node("div", "", "slot");
    const control = chip(row, { draft: draft.revisionID, label: "草稿 " + draft.sequence, kind: "new", place: "draft" });
    control.onclick = () => actions.openDraft(ps.product.product_id, id);
    const failed = draft.check?.status === "FAIL";
    const words = checking ? "正在检查…" : draftCheckWords(draft.check);
    box.append(control, node("small", words, failed ? "bad" : ""));
    return box;
  }

  function versionsCell(row) {
    const { item, ps } = row;
    const box = node("div", "", "vers");
    const releases = item.releases;
    if (!releases) {
      const latest = item.asset.overview?.latest_release;
      box.append(node("small", latest ? latest.version : "无权查看", latest ? "" : "mut"));
      return box;
    }
    if (!releases.length) box.append(node("small", "还没有版本", "mut"));
    for (const [index, release] of releases.slice(0, 2).entries()) {
      const control = chip(row, { releaseID: release.release_id, label: release.version, kind: index ? "old" : "", place: "versions" });
      control.onclick = () => actions.versionMenu(ps.product.product_id, item.asset.api_asset_id, release.release_id, control);
      box.append(control);
    }
    const count = item.release_count ?? releases.length;
    if (count > 2) {
      const more = button("还有 " + (count - 2) + " 个", "more-versions");
      more.dataset.f = "more-" + item.asset.api_asset_id;
      more.dataset.g = "";
      more.onclick = () => actions.openVersions(ps.product.product_id, item.asset.api_asset_id);
      box.append(more);
    }
    return box;
  }

  function nameCell(row) {
    const { item, ps, permissions, id } = row;
    const { asset } = item;
    const inner = node("div", "", "nm-line");
    if (permissions.publisher) {
      const box = node("input");
      box.type = "checkbox";
      box.checked = chosen.picked.has(id);
      box.dataset.f = "pick-" + asset.api_asset_id;
      box.setAttribute("aria-label", "选择 " + asset.display_name);
      box.onchange = () => {
        if (box.checked) chosen.picked.add(id);
        else chosen.picked.delete(id);
        drawBar();
      };
      inner.append(box);
    }
    const name = node("button", asset.display_name, "name");
    name.type = "button";
    if (endedWords(asset)) name.append(" ", badge(asset.lifecycle, endedWords(asset)));
    name.dataset.g = "";
    name.dataset.f = "open-" + asset.api_asset_id;
    const under = node("span", asset.asset_key);
    // Said where the rows are not grouped by product.
    under.append(node("span", " · " + ps.product.display_name, "of-product"));
    name.append(under);
    name.onclick = () => context.navigate("contract/" + ps.product.product_id + "/" + asset.api_asset_id);
    const more = button("", "ib", "more");
    more.dataset.f = "menu-" + asset.api_asset_id;
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-label", asset.display_name + " 的操作");
    more.onclick = () => actions.rowMenu(ps.product.product_id, asset.api_asset_id, { anchor: more });
    inner.append(name);
    if (retired(asset) && (permissions.owner || permissions.maintainer)) {
      const restore = button("恢复", "small");
      restore.dataset.f = "restore-" + asset.api_asset_id;
      restore.setAttribute("aria-label", "恢复 " + asset.display_name);
      restore.onclick = () => context.assetInfo(ps.product.product_id, asset.api_asset_id);
      inner.append(restore);
    }
    inner.append(more);
    return inner;
  }

  function changedCell(row) {
    const at = changedAt(row.item);
    if (at === undefined) return node("span", "—", "mut");
    return timeText(at, agoText(at));
  }

  function rowProps(row, line) {
    const { item, ps } = row;
    line.className = "row";
    line.dataset.product = ps.product.product_id;
    line.dataset.asset = item.asset.api_asset_id;
    line.oncontextmenu = event => {
      event.preventDefault();
      actions.rowMenu(ps.product.product_id, item.asset.api_asset_id,
        { x: event.clientX, y: event.clientY, anchor: event.target.closest("button") || line.querySelector("[aria-haspopup=menu].ib") });
    };
  }

  function makeTable(shownColumns) {
    const environments = [...new Set(shownColumns.map(column => column.environment))];
    const destinationColumns = environments.map(environment => {
      const within = shownColumns.filter(column => column.environment === environment);
      return {
        id: "env-" + environment, header: within[0].name.slice(0, -within[0].label.length), className: "env",
        columns: within.map((column, index) => ({
          id: column.key, header: column.label, label: column.name, className: (index ? "" : "env ") + "c-dest", cell: row => cell(row, column),
        })),
      };
    });
    const made = dataTable({
      id: "board", caption: "每个 API 的草稿、版本，和各个去向上现在生效的版本", noun: "个",
      page: { size: chosen.size, sizes: [25, 50, 100] }, rowId: row => row.id, rowProps,
      // Narrower than its columns need, each API is a card.
      stack: 28 + 7 * shownColumns.length + "rem",
      group: (row, order) => order.length ? null : { key: row.ps.product.product_id, label: row.ps.product.display_name },
      onChange: (state, what) => {
        if (what === "columns") return;
        Object.assign(chosen, { sort: state.sort, page: state.page, size: state.size });
        sorted();
        address();
        drawBar();
      },
      columns: [
        { id: "name", header: "API", rowHeader: true, className: "nm", sort: sortable.name.kind, value: sortable.name.value, cell: nameCell },
        { id: "contract", header: "契约", className: "env", columns: [
          { id: "draft", header: "草稿", label: "草稿", className: "env c-draft", cell: draftCell },
          { id: "versions", header: "版本", label: "版本", className: "c-vers", cell: versionsCell },
        ] },
        ...destinationColumns,
        { id: "changed", header: "最近变化", className: "env c-changed", sort: sortable.changed.kind, value: sortable.changed.value,
          firstSort: "desc", hideable: true, cell: changedCell },
      ],
    });
    made.element.classList.add("board");
    columnsSlot.replaceChildren(made.columnsButton);
    return made;
  }

  function sorted() {
    regroup.hidden = !chosen.sort.length;
    table?.element.classList.toggle("sorted", chosen.sort.length > 0);
  }

  function show(parent, ...children) {
    // What stays is not taken out and put back: it keeps its place and focus.
    if (children.length !== parent.children.length || children.some((child, index) => child !== parent.children[index])) {
      parent.replaceChildren(...children);
    }
  }

  function draw() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (context.drag.active) {
      dirty = true;
      return;
    }
    const focused = element.contains(document.activeElement) ? document.activeElement.dataset.f : "";
    const states = context.board.state();
    const all = rows(context);
    const gone = rows(context, "retired");
    sorted();

    const options = [new Option("全部产品", ""), ...context.products().map(item => new Option(item.display_name, item.product_id))];
    if (productSelect.options.length !== options.length) productSelect.replaceChildren(...options);
    if (chosen.product && !context.products().some(item => item.product_id === chosen.product)) chosen.product = "";
    productSelect.value = chosen.product;
    productSelect.hidden = context.products().length < 2;
    const ofProduct = row => !chosen.product || row.ps.product.product_id === chosen.product;
    const inProduct = all.filter(ofProduct);
    const inRetired = gone.filter(ofProduct);
    const among = filter => filter.retired ? inRetired : inProduct;
    if (search.value !== chosen.query) search.value = chosen.query;
    range.set(chosen.range);
    filterRow.update([chosen.filter !== "all", chosen.product, chosen.query, chosen.range].filter(Boolean).length);
    // By the roles, which are known before the board is read: what comes later
    // would move what is on the page.
    const holds = (...roles) => context.products().some(item =>
      context.caller(item.product_id)?.workspaces.some(one => one.roles.some(role => roles.includes(role))));
    importer.hidden = !holds("internal_author", "workspace_maintainer");
    publisher.hidden = !context.canPublishApp();
    importer.classList.toggle("go", publisher.hidden);
    fresh.textContent = publisher.hidden ? "放在这里，登记成一个新的 API" : "放在这里，发布成应用或登记成新的 API";
    hint.hidden = localStorage.getItem("fabric-board-hint") === "off" || !holds("internal_publisher");

    // The filter of retired APIs is there once there is one.
    const shownFilters = filters.filter(filter => !filter.retired || inRetired.length || chosen.filter === filter.id);
    segments.replaceChildren(...shownFilters.map(filter => {
      const control = button(filter.label);
      control.dataset.f = "filter-" + filter.id;
      control.setAttribute("aria-pressed", String(chosen.filter === filter.id));
      control.append(node("b", String(among(filter).filter(row => filter.test(row.item, row.destinations)).length)));
      control.onclick = () => {
        chosen.filter = filter.id;
        narrowed();
      };
      return control;
    }));

    const filter = filters.find(one => one.id === chosen.filter);
    const listed = among(filter).filter(row => filter.test(row.item, row.destinations) && matches(row.item, chosen.query) &&
      inRange(changedAt(row.item), bounds));
    const shownColumns = columns(states.filter(ps => !chosen.product || ps.product.product_id === chosen.product)
      .flatMap(ps => ps.destinations));

    const said = [];
    for (const ps of states.filter(entry => entry.status === "error")) {
      const line = node("p", "", "notice error");
      const retry = button("再读一次", "", "refresh");
      retry.dataset.f = "board-retry-" + ps.product.product_id;
      retry.onclick = () => context.board.refresh(ps.product.product_id);
      line.append(node("span", ps.product.display_name + (ps.items.length ? " 没有读到最新情况，下面是上一次读到的。" : " 没有读到。") + ps.error), retry);
      said.push(line);
    }
    const denied = states.filter(ps => ps.status === "denied").map(ps => ps.product.display_name);
    if (denied.length) said.push(node("p", denied.join("、") + "：当前身份看不到这里的 API。", "notice"));
    notices.replaceChildren(...said);

    const readable = context.products().some(item => readsProduct(context.caller(item.product_id)));
    const loading = states.some(ps => ps.loading && !ps.read) || !states.length && readable;
    if (listed.length) {
      const signature = shownColumns.map(column => column.key + column.name).join();
      if (!table || signature !== built) {
        built = signature;
        table = makeTable(shownColumns);
      }
      if (reveal) {
        const page = pageOf(listed, chosen.sort, chosen.size, reveal);
        if (page >= 0) {
          chosen.page = page;
          reveal = "";
          address();
        } else if (!loading) reveal = "";
      }
      table.setRows(listed);
      const { sort, page, size } = table.state();
      if (JSON.stringify([sort, page, size]) !== JSON.stringify([chosen.sort, chosen.page, chosen.size])) {
        table.setState({ sort: chosen.sort, page: chosen.page, size: chosen.size });
      }
      // While products are still being read the page asked for may not be there yet.
      if (!loading) chosen.page = table.state().page;
      sorted();
      show(content, table.element);
    } else if (loading) {
      const wait = node("p", "正在读取发布板…", "loading");
      wait.setAttribute("role", "status");
      show(content, wait);
    } else {
      const none = node("div", "", "nothing");
      none.append(node("p", all.length || gone.length ? "没有符合条件的 API。" : readable ? "这里还没有你能看到的 API。"
        : context.products().length ? "当前身份看不到发布情况。需要产品负责人、安全角色或工作区里的角色。" : "当前身份没有可见的产品。"));
      if (all.length || gone.length) {
        const ways = node("div", "", "nothing-ways");
        const reset = button("清除筛选");
        reset.onclick = clear;
        ways.append(reset);
        // The box above looks at names only.
        if (chosen.query) {
          const elsewhere = button("在接口和字段里搜（Ctrl K）", "", "search");
          elsewhere.onclick = () => context.palette.open(chosen.query);
          ways.append(elsewhere);
        }
        none.append(ways);
      }
      show(content, none);
    }
    // While nothing is in effect anywhere, the first steps stand above.
    if (!loading && readable && all.every(row => row.item.placements?.every(placement => !placement.active_release_id)) &&
      !states.some(ps => ps.status !== "ready")) {
      import("./help-start.js").then(module => module.drawStart(startHere, context, { ingress: states.some(ps => ps.destinations.some(isIngress)) }));
    } else startHere.replaceChildren();
    drawBar();
    if (focused && document.activeElement === document.body) {
      element.querySelector("[data-f=\"" + CSS.escape(focused) + "\"]")?.focus({ preventScroll: true });
    }
  }
  const later = () => { frame ||= requestAnimationFrame(draw); };

  // A panel opened from elsewhere, as by search, brings the page of its API.
  context.reveal = (productID, assetID) => {
    const id = key(productID, assetID);
    if (!unsubscribe.length || rowNode(id)) return;
    reveal = id;
    draw();
  };

  productSelect.onchange = () => {
    chosen.product = productSelect.value;
    narrowed();
  };
  search.oninput = () => {
    chosen.query = search.value;
    narrowed();
  };

  // A version pointed at is marked wherever it is in effect.
  function mark(target) {
    const control = target.closest?.(".chip[data-release]");
    for (const item of content.querySelectorAll(".same")) item.classList.remove("same");
    if (!control) return;
    const same = content.querySelectorAll(".chip[data-release=\"" + CSS.escape(control.dataset.release) + "\"]");
    if (same.length > 1) same.forEach(item => item.classList.add("same"));
  }
  content.addEventListener("pointerover", event => mark(event.target));
  content.addEventListener("focusin", event => mark(event.target));

  // --- files dropped on the board ------------------------------------------

  let leaving;
  function fileOver(event) {
    if (!hasFiles(event)) return;
    event.preventDefault();
    element.classList.add("filing");
    content.querySelectorAll("tr.over").forEach(item => item.classList.remove("over"));
    event.target.closest?.("tr.row")?.classList.add("over");
    clearTimeout(leaving);
    leaving = setTimeout(() => element.classList.remove("filing"), 400);
  }
  function fileDrop(event) {
    if (!hasFiles(event)) return;
    event.preventDefault();
    clearTimeout(leaving);
    element.classList.remove("filing");
    const row = event.target.closest?.("tr.row");
    const zone = event.target.closest?.(".new-zone");
    droppedFiles(event.dataTransfer).then(dropped => {
      if (!dropped.files.length) return;
      if (row) actions.importTo(row.dataset.product, row.dataset.asset, dropped);
      else if (zone && !context.canPublishApp()) actions.registerNew(dropped);
      else actions.chooseImport(dropped);
    }, error => context.toast("没有读到拖进来的文件：" + error.message));
  }

  function toggle(id) {
    if (chosen.picked.has(id)) chosen.picked.delete(id);
    else chosen.picked.add(id);
    draw();
    context.announce(chosen.picked.has(id) ? "已选中" : "已取消选中");
  }

  // Arrows move to the nearest thing in that direction.
  function move(event) {
    const items = [...content.querySelectorAll("[data-g]")];
    if (!items.length) return false;
    const from = event.target;
    if (!items.includes(from)) {
      if (from !== document.body && from.id !== "main") return false;
      items[0].focus();
      return true;
    }
    const centre = item => {
      const box = item.getBoundingClientRect();
      return [box.left + box.width / 2, box.top + box.height / 2];
    };
    const [x, y] = centre(from);
    const across = event.key === "ArrowLeft" || event.key === "ArrowRight";
    const sign = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
    let best;
    let distance = Infinity;
    for (const item of items) {
      const [a, b] = centre(item);
      const along = (across ? a - x : b - y) * sign;
      const aside = Math.abs(across ? b - y : a - x);
      if (along < 8 || across && aside > 44) continue;
      if (along + aside * 3 < distance) [best, distance] = [item, along + aside * 3];
    }
    best?.focus();
    return true;
  }

  return {
    element,
    // An address that says nothing leaves the board as it was left.
    start(params) {
      const { query } = readQuery(params);
      if (Object.keys(query).length) {
        const state = readTableQuery(query, opens);
        Object.assign(chosen, {
          filter: filters.some(filter => filter.id === query.filter) ? query.filter : "all", product: query.product || "",
          query: query.q || "", sort: state.sort.filter(order => Object.hasOwn(sortable, order.id)), page: state.page, size: state.size,
        });
        setRange(readRange(query));
      }
      if (!unsubscribe.length) {
        unsubscribe = [
          context.board.subscribe(later), context.runs.subscribe(later), context.drag.register(actions.dragKind),
          context.drag.onEnd(() => {
            if (dirty) {
              dirty = false;
              later();
            }
          }),
          actions.onChange(later),
        ];
        addEventListener("dragover", fileOver);
        addEventListener("drop", fileDrop);
      }
      context.board.refresh();
      draw();
      address();
    },
    stop() {
      unsubscribe.forEach(leave => leave());
      unsubscribe = [];
      removeEventListener("dragover", fileOver);
      removeEventListener("drop", fileDrop);
      cancelAnimationFrame(frame);
      frame = 0;
      bar.hidden = true;
    },
    keydown(event) {
      const row = event.target.closest?.("tr.row");
      const letter = event.key.toLowerCase();
      if (event.key === "/") search.focus();
      else if (letter === "p" && row) actions.publishFrom(row.dataset.product, row.dataset.asset);
      else if (letter === "x" && row && context.roles(row.dataset.product, context.board.asset(row.dataset.product, row.dataset.asset)?.asset.workspace_id).publisher) {
        toggle(row.dataset.row);
      } else if (event.key.startsWith("Arrow")) {
        if (!move(event)) return false;
      } else return false;
      event.preventDefault();
      return true;
    },
  };
}

export const board = {
  id: "board", label: "发布板", icon: "board", key: "1", place: "main",
  available: context => context.products().length > 0,
  // A number to act on is for those who can act: who authors or publishes.
  badge: context => rows(context).filter(row => (row.permissions.author || row.permissions.publisher) &&
    needsAttention(row.item, row.destinations)).length,
  setup,
  create,
};
