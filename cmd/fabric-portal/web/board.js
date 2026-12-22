// The release board: every API the caller sees, and which version of it is in
// effect where. A version or a draft is dragged, picked up by the keyboard or
// chosen from a menu onto a destination, and the panel then shows what would
// change before anything is sent.
import { readsProduct } from "./access.js";
import { boardActions } from "./board-actions.js";
import {
  assetDestinations, batchKinds, behind, canTake, columns, destinationName, destinationsOf, draftCheckWords, draftOf, external,
  filters, matches, needsAttention, placementOf, publishable, sandboxRelease, slotState, unreadableVersion, versionOf,
} from "./board-model.js";
import { checkReading } from "./checks.js";
import { readsEvidence } from "./evidence.js";
import { droppedFiles, hasFiles } from "./import-drop.js";
import { button, icon, list, node, revisionPath } from "./workbench.js";
import { queue } from "./pool.js";

let actions;
// What the board was left at, kept while other views are on show.
const chosen = { filter: "all", product: "", query: "", picked: new Set() };

const key = (productID, assetID) => productID + "/" + assetID;

function rows(context) {
  return context.board.state().flatMap(ps => ps.items.map(item => ({
    ps, item, destinations: ps.destinations, permissions: context.roles(ps.product.product_id, item.asset.workspace_id),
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
      const production = assetDestinations(destinations, asset).find(dest => dest.environment === "production" && publishable(dest) &&
        sandbox && canTake(item, { releaseID: sandbox.active_release_id }, dest, permissions, destinations).ok);
      if (sandbox && production && behind(item, destinations)) {
        items.push({ title: "把 " + asset.display_name + " 升到生产", hint: "操作", icon: "right", keywords: asset.asset_key + " shengchan",
          run: () => actions.openPlan(...at, { releaseID: sandbox.active_release_id }, production) });
      }
      for (const dest of assetDestinations(destinations, asset).filter(entry => entry.kind === "GATEWAY_ROUTE")) {
        if (!placementOf(item, dest)?.active_release_id) continue;
        items.push({ title: "重新下发 " + asset.display_name + " " + destinationName(dest, destinations), hint: "操作", icon: "refresh",
          keywords: asset.asset_key, extra: true, run: () => actions.openSlot(...at, dest, { redeliver: true }) });
      }
    }
    if (rows(context).some(row => row.permissions.author || row.permissions.maintainer)) {
      items.push({ title: "导入契约", hint: "操作", icon: "import", keywords: "openapi import", run: () => actions.pickFiles() });
    }
    for (const filter of filters.slice(1)) {
      items.push({ title: "只看" + filter.label, hint: "筛选", icon: "filter", run: () => {
        chosen.filter = filter.id;
        context.navigate("board");
        redraw?.();
      } });
    }
    return items;
  });
}

let redraw;
const readings = new Map();
// The checks behind the drafts are read a few at a time, however many rows ask.
const reading = queue();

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
  const importer = button("导入契约", "go", "import");
  importer.dataset.f = "board-import";
  importer.onclick = () => actions.pickFiles();
  const again = button("", "ib", "refresh");
  again.setAttribute("aria-label", "刷新发布板");
  again.title = "刷新";
  again.onclick = () => context.board.refresh();
  top.append(heading, productSelect, search, importer, again);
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
  const content = node("div", "", "board-content");
  const fresh = node("div", "放在这里，登记成一个新的 API", "new-zone");
  element.append(top, segments, hint, content, fresh);
  const bar = document.getElementById("bar");
  let unsubscribe = [];
  let frame = 0;
  let dirty = false;

  function picked() {
    return rows(context).filter(row => chosen.picked.has(key(row.ps.product.product_id, row.item.asset.api_asset_id)));
  }

  function drawBar() {
    const count = picked().length;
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
    bar.replaceChildren(node("span", "选中 " + count + " 个"), sandbox, production, clear);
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
    const { item, ps, permissions } = row;
    const placement = placementOf(item, dest);
    const run = context.runs.at(item.asset.api_asset_id, dest.target_id);
    let state = slotState(placement);
    if (run?.busy()) {
      const bars = run.steps.filter(entry => entry.kind === "route" && entry.title).map(entry => entry.state === "done" ? "done" :
        entry.state === "failed" ? "failed" : "waiting");
      state = { ...state, state: "busy", text: "正在发布 " + run.version, bars: dest.kind === "GATEWAY_ROUTE" ? bars : [] };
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
    const siblings = destinationsOf(ps.destinations, item.asset, column);
    if (siblings.length > 1) box.append(node("small", dest.kind === "PORTAL" ? dest.portal_key : dest.gateway_pool, "slot-name"));
    const releaseID = placement?.active_release_id;
    // The security roles are told where an API is in effect but not which
    // version, so no version is shown to them.
    const shown = Boolean(releaseID) && versionOf(item, releaseID, placement) !== unreadableVersion;
    if (shown) {
      const draftRun = chip(row, {
        releaseID, label: versionOf(item, releaseID, placement), kind: isLatest(item, releaseID) ? "" : "old",
        where: name, place: dest.target_id, stopped: state.blocked,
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
    if (column.kind === "GATEWAY_ROUTE" && !external(asset)) return quiet("不经网关");
    if (column.kind === "PORTAL" && column.audience !== "internal" && external(asset)) return quiet("不适用");
    const found = destinationsOf(destinations, asset, column);
    if (!found.length) {
      if (!permissions.owner) return quiet("未配置");
      const box = node("div", "", "slot none");
      const set = button("未配置，点此启用", "setup");
      set.dataset.g = "";
      set.dataset.f = "setup-" + asset.api_asset_id + "-" + column.key;
      set.setAttribute("aria-label", asset.display_name + " " + column.name + "未配置，点此启用");
      set.onclick = () => actions.openSetup(ps.product.product_id, asset.api_asset_id, column);
      box.append(set);
      return box;
    }
    if (!item.placements) return quiet("无权查看发布状态");
    const group = node("div", "", "slots");
    group.append(...found.map(dest => slot(row, dest, column)));
    return group;
  }

  // The reading of a check whose status is UNKNOWN, read once for each check
  // where the caller can read it.
  function readingOf(row, draft) {
    const { item, ps, permissions } = row;
    const check = draft.check;
    if (check?.status !== "UNKNOWN" || !readsEvidence(permissions.workspace, permissions.owner)) return "";
    if (readings.has(check.check_run_id)) return readings.get(check.check_run_id);
    readings.set(check.check_run_id, "");
    reading(async () => {
      try {
        const runs = await list(revisionPath(ps.product.product_id, item.asset.api_asset_id, draft.revisionID) + "/check-runs", context.signal);
        const found = runs.find(run => run.check_run_id === check.check_run_id);
        if (!found) return;
        readings.set(check.check_run_id, checkReading(found).label);
        later();
      } catch {
        readings.delete(check.check_run_id);
      }
    });
    return "";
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
    const words = checking ? "正在检查…" : draftCheckWords(draft.check, readingOf(row, draft));
    box.append(control, node("small", words, failed ? "bad" : ""));
    return box;
  }

  function versionsCell(row) {
    const { item, ps } = row;
    const box = node("div", "", "vers");
    const releases = item.releases;
    if (!releases) {
      const latest = item.asset.overview?.latest_release;
      box.append(node("small", latest ? latest.version : "无权查看", "mut"));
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

  function assetRow(row, shownColumns) {
    const { item, ps, permissions } = row;
    const { asset } = item;
    const id = key(ps.product.product_id, asset.api_asset_id);
    const line = node("tr", "", "row");
    line.dataset.row = id;
    line.dataset.product = ps.product.product_id;
    line.dataset.asset = asset.api_asset_id;
    const head = node("th", "", "nm");
    head.scope = "row";
    const inner = node("div");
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
    name.dataset.g = "";
    name.dataset.f = "open-" + asset.api_asset_id;
    name.append(node("span", asset.asset_key));
    name.onclick = () => context.navigate("contract/" + ps.product.product_id + "/" + asset.api_asset_id);
    const more = button("", "ib", "more");
    more.dataset.f = "menu-" + asset.api_asset_id;
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-label", asset.display_name + " 的操作");
    more.onclick = () => actions.rowMenu(ps.product.product_id, asset.api_asset_id, { anchor: more });
    inner.append(name, more);
    head.append(inner);
    line.append(head);
    const data = (label, content, className = "") => {
      const item = node("td", "", className);
      item.dataset.l = label;
      item.append(content);
      return item;
    };
    line.append(data("草稿", draftCell(row), "env"), data("版本", versionsCell(row)));
    let environment;
    for (const column of shownColumns) {
      line.append(data(column.name, cell(row, column), column.environment !== environment ? "env" : ""));
      environment = column.environment;
    }
    line.oncontextmenu = event => {
      event.preventDefault();
      actions.rowMenu(ps.product.product_id, asset.api_asset_id, { x: event.clientX, y: event.clientY, anchor: event.target.closest("button") || more });
    };
    return line;
  }

  function table(groups, shownColumns) {
    const data = node("table", "", "board");
    const caption = node("caption", "每个 API 的草稿、版本，和各个去向上现在生效的版本", "visually-hidden");
    const group = node("colgroup");
    for (const name of ["c-name", "c-draft", "c-vers", ...shownColumns.map(() => "c-dest")]) group.append(node("col", "", name));
    const head = node("thead");
    const first = node("tr");
    const second = node("tr");
    const th = (parent, text, scope, span = 1, className = "") => {
      const item = node(text ? "th" : "td", text, className);
      if (text) item.scope = scope;
      if (span > 1) item.colSpan = span;
      parent.append(item);
    };
    th(first, "", "col");
    th(first, "契约", "colgroup", 2, "env");
    const environments = [...new Set(shownColumns.map(column => column.environment))];
    for (const environment of environments) {
      const within = shownColumns.filter(column => column.environment === environment);
      th(first, within[0].name.slice(0, -within[0].label.length), "colgroup", within.length, "env");
    }
    th(second, "API", "col");
    th(second, "草稿", "col", 1, "env");
    th(second, "版本", "col");
    let previous;
    for (const column of shownColumns) {
      th(second, column.label, "col", 1, column.environment !== previous ? "env" : "");
      previous = column.environment;
    }
    head.append(first, second);
    const body = node("tbody");
    for (const { ps, shown } of groups) {
      const line = node("tr", "", "prod");
      const title = node("th", ps.product.display_name);
      title.scope = "rowgroup";
      title.colSpan = 3 + shownColumns.length;
      line.append(title);
      body.append(line);
      body.append(...shown.map(row => assetRow(row, shownColumns)));
    }
    data.append(caption, group, head, body);
    return data;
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
    const inProduct = all.filter(row => !chosen.product || row.ps.product.product_id === chosen.product);

    const options = [new Option("全部产品", ""), ...context.products().map(item => new Option(item.display_name, item.product_id))];
    if (productSelect.options.length !== options.length) productSelect.replaceChildren(...options);
    if (chosen.product && !context.products().some(item => item.product_id === chosen.product)) chosen.product = "";
    productSelect.value = chosen.product;
    productSelect.hidden = context.products().length < 2;
    if (search.value !== chosen.query) search.value = chosen.query;
    // By the roles, which are known before the board is read: what comes later
    // would move what is on the page.
    const holds = (...roles) => context.products().some(item =>
      context.caller(item.product_id)?.workspaces.some(one => one.roles.some(role => roles.includes(role))));
    importer.hidden = !holds("internal_author", "workspace_maintainer");
    hint.hidden = localStorage.getItem("fabric-board-hint") === "off" || !holds("internal_publisher");

    segments.replaceChildren(...filters.map(filter => {
      const control = button(filter.label);
      control.dataset.f = "filter-" + filter.id;
      control.setAttribute("aria-pressed", String(chosen.filter === filter.id));
      control.append(node("b", String(inProduct.filter(row => filter.test(row.item, row.destinations)).length)));
      control.onclick = () => {
        chosen.filter = filter.id;
        draw();
      };
      return control;
    }));

    const test = filters.find(filter => filter.id === chosen.filter).test;
    const groups = states.filter(ps => !chosen.product || ps.product.product_id === chosen.product).map(ps => ({
      ps, shown: inProduct.filter(row => row.ps === ps && test(row.item, row.destinations) && matches(row.item, chosen.query)),
    })).filter(group => group.shown.length);
    const shownColumns = columns(states.filter(ps => !chosen.product || ps.product.product_id === chosen.product)
      .flatMap(ps => ps.destinations));

    const parts = [];
    for (const ps of states.filter(entry => entry.status === "error")) {
      const line = node("p", "", "notice error");
      const retry = button("再读一次", "", "refresh");
      retry.onclick = () => context.board.refresh(ps.product.product_id);
      line.append(node("span", ps.product.display_name + (ps.items.length ? " 没有读到最新情况，下面是上一次读到的。" : " 没有读到。") + ps.error), retry);
      parts.push(line);
    }
    const denied = states.filter(ps => ps.status === "denied").map(ps => ps.product.display_name);
    if (denied.length) parts.push(node("p", denied.join("、") + "：当前身份看不到这里的 API。", "notice"));
    const readable = context.products().some(item => readsProduct(context.caller(item.product_id)));
    const loading = states.some(ps => ps.loading && !ps.read) || !states.length && readable;
    if (groups.length) parts.push(table(groups, shownColumns));
    else if (loading) {
      const wait = node("p", "正在读取发布板…", "loading");
      wait.setAttribute("role", "status");
      parts.push(wait);
    } else {
      const none = node("div", "", "nothing");
      none.append(node("p", all.length ? "没有符合条件的 API。" : readable ? "这里还没有你能看到的 API。"
        : context.products().length ? "当前身份看不到发布情况。需要产品负责人、安全角色或工作区里的角色。" : "当前身份没有可见的产品。"));
      if (all.length) {
        const reset = button("清除筛选");
        reset.onclick = () => {
          Object.assign(chosen, { filter: "all", product: "", query: "" });
          draw();
          search.focus();
        };
        none.append(reset);
      }
      parts.push(none);
    }
    content.replaceChildren(...parts);
    drawBar();
    if (focused && document.activeElement === document.body) {
      element.querySelector("[data-f=\"" + CSS.escape(focused) + "\"]")?.focus({ preventScroll: true });
    }
  }
  const later = () => { frame ||= requestAnimationFrame(draw); };
  redraw = draw;

  productSelect.onchange = () => {
    chosen.product = productSelect.value;
    draw();
  };
  search.oninput = () => {
    chosen.query = search.value;
    draw();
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
      else if (zone) actions.registerNew(dropped);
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
    start() {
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
  badge: context => rows(context).filter(row => needsAttention(row.item, row.destinations)).length,
  setup,
  create,
};
