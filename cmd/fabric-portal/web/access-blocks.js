// The access control of one product: every access block on its publication
// and gateway route targets in one table, paged and filtered by the server
// (listProductAccessBlocks). A security admin blocks a target, an API on it
// or one release, and a security reviewer clears the block, who may be the one
// who placed it (CR-0004). Loaded when first asked for.
import {
  blockLevel, filterCount, isID, readFilters, requestParams, servedReleases, statusFilters, writeFilters,
} from "./access-block-model.js";
import { blockWords, destinationName, isGateway, isIngress, servesAsset, targetName, versionOf, unreadableVersion } from "./board-model.js";
import { shortTime } from "./date-model.js";
import { dateRange } from "./date-range.js";
import { filterBar, filterField, nameBox, pickerLabels, replaceRoute } from "./filters.js";
import { cursorPages, readTableQuery } from "./table-model.js";
import { personName, fullName } from "./person-model.js";
import { person } from "./person.js";
import { dataTable, idText } from "./table.js";
import { announce } from "./ui.js";
import {
  api, assetPath, badge, button, confirmChange, facts, field, list, node, page, productPath, segment, timestamp, timeText,
} from "./workbench.js";

const sizes = [25, 50, 100];
const levels = [["target", "整个去向"], ["asset", "一个 API"], ["release", "一个版本"]];
const typed = "*";
const tooOld = "服务端版本太旧，不能按产品列出访问阻断。请升级 Fabric API 后再看。";

const stacked = (...children) => {
  const box = node("div", "", "dt-stacked");
  box.append(...children.filter(Boolean));
  return box;
};

// accessBlockPanel returns { element, start(query) }: query is what the
// address says of filters and page size. It reads nothing until it is started.
export function accessBlockPanel({ context, product, productName, canBlock, canClear, signal }) {
  const element = node("section", "", "access-blocks");
  const heading = node("h2", "访问阻断与解除", "visually-hidden");
  heading.id = "access-blocks-title";
  element.setAttribute("aria-labelledby", heading.id);
  let filters = readFilters({});
  let size = 25;
  let pages; // the pages of one search
  let request;
  let shown = 0; // the index of the page on show
  let people = []; // who set and lifted the blocks on show
  let targets = [];
  const releases = new Map(); // asset id → its releases, where they can be read
  signal.addEventListener("abort", () => {
    if (context.panel.key.startsWith("block")) context.closePanel();
  });

  // --- what the identifiers of a block stand for -----------------------------

  const board = () => context.board.product(product);
  const itemOf = assetID => context.board.asset(product, assetID);
  const apiName = assetID => itemOf(assetID)?.asset.display_name || "";
  const targetOf = id => targets.find(item => item.target_id === id);
  const removed = target => board()?.removed?.includes(target.target_id);

  // Where a block is, as the board names it, and with the key where the
  // operator has to tell targets apart.
  const whereWords = target => destinationName(target, targets) + (removed(target) ? "，受众已停用" : "");
  // A gateway route target is of one API, named first: the rest may be cut.
  const fullWhere = target => (target.kind === "GATEWAY_ROUTE" && apiName(target.api_asset_id)
    ? apiName(target.api_asset_id) + " · " : "") + targetName(target) + (removed(target) ? "，受众已停用" : "");

  function versionName(assetID, releaseID) {
    const listed = releases.get(assetID)?.find(item => item.release_id === releaseID)?.version;
    if (listed) return listed;
    const item = itemOf(assetID);
    const served = item ? versionOf(item, releaseID) : unreadableVersion;
    return served === unreadableVersion ? "" : served;
  }

  // The releases of an API are read by those with a role in its workspace,
  // which the security roles alone are not.
  async function readReleasesOf(assetID) {
    const item = itemOf(assetID);
    if (!item || releases.has(assetID)) return;
    const roles = context.roles(product, item.asset.workspace_id);
    if (!roles.owner && !roles.workspace.length) return;
    try {
      releases.set(assetID, await list(assetPath(product, assetID) + "/releases", signal));
    } catch {
      // The number of the release stands for it.
    }
  }

  const scopeName = block => {
    const target = targetOf(block.publication_target_id);
    const level = blockLevel(block);
    if (level === "target") return "整个" + (target ? destinationName(target, targets) : "发布目标");
    const version = level === "release" && (versionName(block.api_asset_id, block.release_id) || block.release_id.slice(0, 8));
    return (apiName(block.api_asset_id) || block.api_asset_id.slice(0, 8)) + (version ? " 版本 " + version : "");
  };

  function scopeCell(block) {
    const target = targetOf(block.publication_target_id);
    const level = blockLevel(block);
    if (level === "target") {
      return stacked(node("b", scopeName(block)),
        target?.kind === "GATEWAY_ROUTE" && node("small", apiName(target.api_asset_id)));
    }
    const name = apiName(block.api_asset_id);
    const version = level === "release" && versionName(block.api_asset_id, block.release_id);
    let under = node("small", "整个 API");
    if (version) under = node("small", "版本 " + version);
    else if (level === "release") {
      under = node("small", "版本 ");
      under.append(idText(block.release_id));
    }
    return stacked(name ? node("b", name) : idText(block.api_asset_id), under);
  }

  const gatewayAt = target => Boolean(target) && isGateway(target);
  const activeWords = block => gatewayAt(targetOf(block.publication_target_id))
    ? blockWords("GATEWAY_ROUTE").state : "生效中";

  function statusCell(block) {
    if (block.status === "BLOCK_ACTIVE") return badge(block.status, activeWords(block));
    const by = node("small", personName(block.cleared_by, undefined, people) + " · " + shortTime(block.cleared_at));
    const box = stacked(node("span", "已解除", "mut"), by);
    by.title = fullName(block.cleared_by) + "；解除理由：" + block.clear_reason;
    box.title = "解除理由：" + block.clear_reason;
    return box;
  }

  function actions(block) {
    const box = node("div", "", "act-buttons");
    const name = scopeName(block);
    if (canClear && block.status === "BLOCK_ACTIVE") {
      const gateway = gatewayAt(targetOf(block.publication_target_id));
      const lift = button(gateway ? blockWords("GATEWAY_ROUTE").lift.label : "解除", "small");
      lift.dataset.f = "block-lift-" + block.access_block_id;
      lift.setAttribute("aria-label", (gateway ? "恢复提交：" : "解除阻断：") + name);
      lift.onclick = () => openBlock(block, true);
      box.append(lift);
    }
    const more = button("详情", "small ghost");
    more.dataset.f = "block-show-" + block.access_block_id;
    more.setAttribute("aria-label", "详情：" + name);
    more.onclick = () => openBlock(block, false);
    box.append(more);
    return box;
  }

  // --- the controls -----------------------------------------------------------

  const status = node("select");
  for (const [value, words] of statusFilters) status.add(new Option(words, value));
  status.onchange = () => apply({ status: status.value });
  const where = node("select");
  where.onchange = () => apply({ target: where.value });

  const apiBox = nameBox({ id: "block-api", what: "API", announce, choose: id => apply({ api: id }) });

  const range = dateRange({ id: "block-range", label: "设置时间", change: value => apply({ range: value }) });

  const refresh = button("", "ib", "refresh");
  refresh.setAttribute("aria-label", "重新读取");
  refresh.title = "重新读取";
  refresh.dataset.f = "block-refresh";
  refresh.onclick = () => load();
  const add = button("阻断访问", "primary danger", "lock");
  add.dataset.f = "block-add";
  add.hidden = !canBlock;
  add.onclick = () => openNew();
  // Nothing to choose from until the targets are read.
  add.disabled = true;

  // --- the table ---------------------------------------------------------------

  const table = dataTable({
    id: "access-blocks", caption: "访问阻断", mode: "server", noun: "条", page: { size, sizes },
    stack: "40rem", rowId: block => block.access_block_id,
    empty: () => filterCount(filters)
      ? { text: "没有符合条件的访问阻断。", action: { label: "清除筛选", run: clear } }
      : { text: "现在没有生效中的访问阻断。", action: { label: "看已解除的", run: () => apply({ status: "cleared" }) } },
    onChange: (state, what) => {
      if (what === "size") {
        size = state.size;
        search(state.page);
      } else show(state.page);
    },
    columns: [
      { id: "at", header: "设置时间", className: "dt-nowrap block-at", card: "head", cell: block => timeText(block.created_at) },
      { id: "scope", header: "范围", card: "lead", className: "block-scope", cell: scopeCell },
      { id: "where", header: "去向", className: "block-where", cell: block => {
        const target = targetOf(block.publication_target_id);
        return target ? whereWords(target) : idText(block.publication_target_id);
      } },
      { id: "by", header: "设置人", className: "block-by", cell: block => person(block.created_by, people) },
      { id: "status", header: "状态", className: "block-status", card: "head", cell: statusCell },
      { id: "acts", header: "操作", className: "block-acts", card: "head", cell: actions },
      // Last, so that what is long takes the rest of the row.
      { id: "reason", header: "理由", cell: block => {
        const text = node("p", block.reason, "block-reason");
        text.title = block.reason;
        return text;
      } },
    ],
  });

  const bar = filterBar({
    label: "筛选访问阻断",
    filters: [filterField("状态", status), filterField("去向", where), filterField("API", apiBox.input, "block-api"), range.element],
    tools: [refresh, add],
    clear,
  });
  const note = node("p", "状态说的是源站；边缘节点是否已经跟上，目前读不到。解除后不会自动恢复发布。", "hint");
  element.append(heading, bar.element, apiBox.options, note, table.element);

  // --- reading ------------------------------------------------------------------

  function fillControls() {
    const options = [new Option("全部", ""), ...targets.map(item => new Option(fullWhere(item), item.target_id))];
    where.replaceChildren(...options);
    if (filters.target && !targetOf(filters.target)) where.add(new Option(filters.target.slice(0, 8), filters.target));
    where.value = filters.target;
    apiBox.offer((board()?.items || []).map(item => ({
      id: item.asset.api_asset_id, name: item.asset.display_name, key: item.asset.asset_key,
    })));
    apiBox.set(filters.api, filters.api.slice(0, 8));
  }

  function sync() {
    status.value = filters.status;
    range.set(filters.range);
    fillControls();
    bar.update(filterCount(filters));
  }

  function apply(change) {
    const next = { ...filters, ...change };
    if (JSON.stringify(next) === JSON.stringify(filters)) return;
    filters = next;
    search();
  }

  function clear() {
    filters = readFilters({});
    search();
  }

  const query = () => ({ ...writeFilters(filters), size: size === 25 ? "" : String(size) });

  // Only where the page is on show: the address is another page's by then.
  function writeAddress() {
    if (element.isConnected) replaceRoute(["settings", "security", product], query());
  }

  // search reads anew: page tokens belong to the filters and the page size
  // they were issued for.
  function search(index = 0) {
    sync();
    writeAddress();
    const params = requestParams(filters);
    pages = cursorPages((token, limit, current) =>
      page(productPath(product) + "/access-blocks?" + params, limit, token, current), size);
    table.setState({ page: 0 });
    show(index);
  }

  async function show(index) {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const current = AbortSignal.any([controller.signal, signal]);
    table.loading(true);
    try {
      const result = await pages.read(index, current);
      await Promise.all([...new Set(result.items.filter(block => block.release_id).map(block => block.api_asset_id))].map(readReleasesOf));
      if (current.aborted) return;
      shown = result.index;
      people = result.items.flatMap(block => [block.created_by, block.cleared_by]);
      table.setRows(result.items);
      table.setPage(result);
      // What a cell says of a target or an API may have been read since.
      table.refresh();
      announce(result.items.length ? "本页 " + result.items.length + " 条访问阻断" : "没有符合条件的访问阻断");
    } catch (error) {
      if (current.aborted) return;
      const old = error.status === 405 || error.status === 404 && error.code !== "PRODUCT_NOT_FOUND";
      table.error(old ? tooOld : error.message, old ? null : () => show(index));
    }
  }

  // load reads the targets and the names, then the blocks.
  async function load() {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const current = AbortSignal.any([controller.signal, signal]);
    table.loading(true);
    try {
      const [portals, gateways, ingresses] = await Promise.all([
        list(productPath(product) + "/publication-targets", current),
        list(productPath(product) + "/gateway-route-targets", current),
        list(productPath(product) + "/ingress-targets", current),
        board()?.read ? null : context.board.refresh(product),
      ]);
      if (current.aborted) return;
      targets = [
        ...portals.map(item => ({ ...item, kind: "PORTAL", target_id: item.publication_target_id })),
        ...gateways.map(item => ({ ...item, kind: "GATEWAY_ROUTE", target_id: item.gateway_route_target_id })),
        ...ingresses.map(item => ({ ...item, kind: "GATEWAY_INGRESS", target_id: item.ingress_target_id })),
      ];
    } catch (error) {
      if (!current.aborted) table.error(error.message, load);
      return;
    }
    add.disabled = !targets.length;
    add.title = targets.length ? "" : "此产品尚未登记发布目标";
    releases.clear();
    search();
  }

  // What changed is read again, and the board with it.
  function changed() {
    search(shown);
    context.board.refresh(product);
  }

  // --- one block ----------------------------------------------------------------

  const statusLine = () => {
    const line = node("p", "", "status-line");
    line.setAttribute("role", "status");
    return line;
  };
  const say = (line, text, error = false) => {
    line.textContent = text;
    line.classList.toggle("publication-error", error);
  };

  function scopeFacts(data) {
    const level = blockLevel(data);
    const values = [["影响范围", levels.find(([key]) => key === level)[1]]];
    if (data.api_asset_id) values.push(["API", apiName(data.api_asset_id) || data.api_asset_id]);
    if (data.release_id) values.push(["版本", versionName(data.api_asset_id, data.release_id) || data.release_id]);
    return values;
  }

  const targetFacts = id => [["产品", productName], ["发布目标", targetOf(id) ? fullWhere(targetOf(id)) : id]];

  // What is left to do once a block is lifted. A gateway route target needs no
  // withdrawal first (F05 §6.17), and nothing cancelled is handed over by
  // itself.
  const afterLifting = gateway => gateway
    ? "不需要先撤下。没送到网关的路由不会自动补上，要由发布人重试或发布新版本。"
    : "请先撤下受影响的发布。解除后由发布人单独恢复。";

  function blockFacts(block) {
    const who = principal => person(principal, [block.created_by, block.cleared_by]);
    const box = node("div", "", "block-detail");
    const technical = node("details", "", "technical");
    technical.append(node("summary", "技术详情"), facts([
      ["阻断编号", idText(block.access_block_id)], ["发布目标 ID", idText(block.publication_target_id)],
      ...block.api_asset_id ? [["API 资产 ID", idText(block.api_asset_id)]] : [],
      ...block.release_id ? [["版本 ID", idText(block.release_id)]] : [],
      ["生效代数", String(block.generation)], ["设置人主体", idText(block.created_by.subject)], ["设置人签发方", block.created_by.issuer],
      ...block.cleared_by ? [["解除代数", String(block.clear_generation)], ["解除人主体", idText(block.cleared_by.subject)],
        ["解除人签发方", block.cleared_by.issuer]] : [],
    ], "facts compact"));
    box.append(facts([
      ...targetFacts(block.publication_target_id), ...scopeFacts(block),
      ["状态", block.status === "BLOCK_ACTIVE" ? badge(block.status, activeWords(block)) : "已解除"],
      ["边缘传播", badge(block.edge_status)],
      ["设置人", who(block.created_by)], ["设置时间", timestamp(block.created_at)], ["阻断理由", block.reason],
      ...block.cleared_by ? [["解除人", who(block.cleared_by)], ["解除时间", timestamp(block.cleared_at)],
        ["解除理由", block.clear_reason]] : [],
    ], "facts compact"), technical);
    return box;
  }

  async function openBlock(block, lifting) {
    const gateway = gatewayAt(targetOf(block.publication_target_id));
    const words = blockWords(gateway ? "GATEWAY_ROUTE" : "PORTAL");
    const handle = context.openPanel({
      title: lifting ? words.lift.one : "阻断详情", subtitle: scopeName(block), key: "block-" + block.access_block_id,
    });
    const path = productPath(product) + "/publication-targets/" + segment(block.publication_target_id) +
      "/access-blocks/" + segment(block.access_block_id);
    const line = statusLine();
    say(line, "正在读取最新状态…");
    let detail = blockFacts(block);
    handle.body.append(detail, line);
    let latest = block;
    try {
      latest = await api(path, { signal: handle.signal });
      say(line, "");
    } catch (error) {
      if (handle.signal.aborted) return;
      say(line, "没有读到最新状态：" + error.message, true);
    }
    if (handle.signal.aborted) return;
    const fresh = blockFacts(latest);
    detail.replaceWith(fresh);
    detail = fresh;
    if (latest.status !== block.status) search(shown);
    if (!canClear || latest.status !== "BLOCK_ACTIVE") {
      if (lifting && latest.status !== "BLOCK_ACTIVE") say(line, "这条阻断已经解除了。");
      return;
    }

    const form = node("form", "", "form");
    form.id = "block-clear";
    form.noValidate = true;
    const reason = node("textarea");
    reason.required = true;
    reason.maxLength = 500;
    reason.rows = 3;
    form.append(node("p", afterLifting(gateway), "warn"), field("解除理由", reason, "block-clear-reason"));
    const submit = node("button", words.lift.submit, "primary");
    submit.type = "submit";
    submit.setAttribute("form", form.id);
    handle.body.insertBefore(form, line);
    handle.foot.append(submit);
    if (lifting) reason.focus();
    let working = false;
    form.onsubmit = async event => {
      event.preventDefault();
      if (working) return;
      const supplied = reason.value.trim();
      if (!supplied) {
        reason.focus();
        return say(line, "请填写解除理由。", true);
      }
      const values = [...targetFacts(latest.publication_target_id), ...scopeFacts(latest), ["阻断编号", latest.access_block_id],
        ["解除理由", supplied]];
      const title = gateway ? "确认恢复提交" : "确认解除阻断";
      if (!await confirmChange(title, values, words.lift.submit, handle.signal, afterLifting(gateway))) return;
      working = true;
      submit.disabled = true;
      say(line, gateway ? "正在恢复提交…" : "正在解除源站阻断…");
      try {
        // Closing the panel does not call off what was asked.
        await api(path + "/clearance", { signal, data: { reason: supplied } });
      } catch (error) {
        if (signal.aborted) return;
        working = false;
        submit.disabled = false;
        say(line, error.message, true);
        if (error.code === "ACCESS_BLOCK_CLEARED") search(shown);
        if (handle.signal.aborted) context.toast(error.message);
        return;
      }
      if (!handle.signal.aborted) context.closePanel();
      context.toast(gateway ? words.lift.done : "源站已解除阻断", "看已解除的", () => apply({ status: "cleared" }));
      changed();
    };
  }

  // --- a new block --------------------------------------------------------------

  function openNew() {
    const handle = context.openPanel({ title: "阻断访问", subtitle: productName, key: "block-new" });
    const form = node("form", "", "form");
    form.id = "block-new";
    form.noValidate = true;

    const target = node("select");
    target.add(new Option("请选择去向", ""));
    for (const item of targets) target.add(new Option(fullWhere(item), item.target_id));

    const scope = node("fieldset", "", "sec");
    const radios = levels.map(([value, words]) => {
      const radio = node("input");
      radio.type = "radio";
      radio.name = "block-level";
      radio.value = value;
      const label = node("label", "", "check-row");
      label.append(radio, node("span", words));
      scope.append(label);
      return radio;
    });
    scope.prepend(node("legend", "范围"));
    const level = () => radios.find(radio => radio.checked)?.value || "";

    const textInput = () => {
      const input = node("input");
      input.autocomplete = "off";
      input.spellcheck = false;
      return input;
    };
    // The API is found by its name; where the board could not be read, by its
    // number.
    const readable = Boolean(board()?.items.length);
    const assetBox = textInput();
    const assetChoices = node("datalist");
    assetChoices.id = "block-new-apis";
    if (readable) {
      assetBox.setAttribute("list", assetChoices.id);
      assetBox.placeholder = "输入名字查找";
    }
    const assetField = field(readable ? "API" : "API 资产 ID", assetBox, "block-new-api");
    assetField.append(assetChoices);
    let choices = new Map();

    const version = node("select");
    const versionField = field("版本", version, "block-new-version");
    const releaseBox = textInput();
    const releaseField = field("版本 ID", releaseBox, "block-new-release");
    releaseField.append(node("p",
      "生效版本的编号在发布板：点这个 API 的格子，看「技术详情」。更早的版本请向发布人要。", "hint"));

    const reason = node("textarea");
    reason.required = true;
    reason.maxLength = 500;
    reason.rows = 3;
    const consequence = node("p", "", "warn");
    consequence.setAttribute("aria-live", "polite");
    const line = statusLine();
    form.append(field("去向", target, "block-new-target"), scope, assetField, versionField, releaseField,
      field("阻断理由", reason, "block-new-reason"), consequence);
    handle.body.append(form, line);

    const submit = node("button", "", "primary danger");
    submit.type = "submit";
    submit.setAttribute("form", form.id);
    const cancel = button("取消");
    cancel.onclick = () => context.closePanel();
    handle.foot.append(submit, cancel);

    const chosenTarget = () => targetOf(target.value);
    const toGateway = () => gatewayAt(chosenTarget());
    // A gateway route target is of one API, an ingress of those connected to it.
    const ofOne = () => toGateway() && !isIngress(chosenTarget());
    const assetID = () => ofOne() ? chosenTarget().api_asset_id
      : readable ? choices.get(assetBox.value.trim()) || "" : assetBox.value.trim();
    const releaseID = () => version.value === typed ? releaseBox.value.trim() : version.value;

    function fillAssets() {
      const dest = chosenTarget();
      // An API of an external provider is never in a partner or public portal.
      const items = (board()?.items || []).filter(item => toGateway()
        ? servesAsset(dest, item.asset.api_asset_id)
        : !dest || dest.audience === "internal" || item.asset.origin !== "EXTERNAL_PROVIDER");
      choices = pickerLabels(items.map(item => ({
        id: item.asset.api_asset_id, name: item.asset.display_name, key: item.asset.asset_key,
      })));
      assetChoices.replaceChildren(...[...choices.keys()].map(label => new Option("", label)));
      assetBox.readOnly = ofOne();
      if (ofOne()) assetBox.value = [...choices.keys()][0] || (readable ? "" : dest.api_asset_id);
    }

    let versionsOf = null; // the API the versions on offer are of
    async function fillVersions() {
      const id = assetID();
      if (level() !== "release" || id === versionsOf) return;
      versionsOf = id;
      version.replaceChildren(new Option(id ? "正在读取版本…" : "请先选 API", ""));
      if (!id) return;
      await readReleasesOf(id);
      if (handle.signal.aborted || id !== versionsOf) return;
      const listed = releases.get(id);
      const offered = listed
        ? listed.toSorted((a, b) => Date.parse(b.prepared_at) - Date.parse(a.prepared_at)).map(item => [item.release_id, item.version])
        : servedReleases(itemOf(id), board()?.destinations || []).map(item =>
          [item.id, (item.version || item.id.slice(0, 8)) + (item.where.length ? "（在" + item.where.join("、") + "生效）" : "")]);
      version.replaceChildren(new Option(offered.length ? "请选择版本" : "没有可以列出的版本", ""),
        ...offered.map(([value, words]) => new Option(words, value)), new Option("手填版本编号…", typed));
      if (!offered.length) version.value = typed;
      sync();
    }

    function sync() {
      const gateway = toGateway();
      const words = blockWords(gateway ? chosenTarget().kind : "PORTAL");
      assetField.hidden = !level() || level() === "target";
      versionField.hidden = level() !== "release";
      releaseField.hidden = versionField.hidden || version.value !== typed;
      handle.setTitle(gateway ? words.stop.label : "阻断访问");
      submit.textContent = gateway ? words.stop.label : "阻断访问";
      const covered = { target: "这个去向上的全部内容", asset: "这个 API 在这里已发布的内容", release: "这个版本" }[level()];
      consequence.textContent = gateway ? "只让 Fabric 不再提交，网关上的流量不受影响。" + words.stop.about()
        : covered ? "确认后，源站立即拒绝读取" + covered + "。" +
          (level() === "release" ? "按版本下载制品也会被拒绝。" : "") + "解除要由安全评审人来做，解除后由发布人单独恢复发布。" : "";
      consequence.hidden = !consequence.textContent;
    }

    const redraw = () => {
      say(line, "");
      fillVersions();
      sync();
    };
    target.onchange = () => {
      assetBox.value = "";
      versionsOf = null;
      fillAssets();
      redraw();
    };
    for (const radio of radios) radio.onchange = redraw;
    assetBox.oninput = redraw;
    version.onchange = () => {
      sync();
      if (version.value === typed) releaseBox.focus();
    };
    fillAssets();
    sync();

    let working = false;
    form.onsubmit = async event => {
      event.preventDefault();
      if (working) return;
      for (const control of [target, assetBox, version, releaseBox, reason]) control.removeAttribute("aria-invalid");
      const wrong = (control, text) => {
        control.setAttribute("aria-invalid", "true");
        control.focus();
        say(line, text, true);
      };
      if (!target.value) return wrong(target, "请选择去向。");
      if (!level()) {
        radios[0].focus();
        return say(line, "请选择范围。", true);
      }
      const data = { reason: reason.value.trim() };
      if (level() !== "target") {
        data.api_asset_id = assetID();
        if (!isID(data.api_asset_id)) return wrong(assetBox, readable ? "请从列表里选一个 API。" : "API 资产 ID 是 36 位的编号。");
      }
      if (level() === "release") {
        data.release_id = releaseID();
        if (!isID(data.release_id)) {
          return version.value === typed ? wrong(releaseBox, "版本 ID 是 36 位的编号。") : wrong(version, "请选择版本。");
        }
      }
      if (!data.reason) return wrong(reason, "请填写阻断理由。");

      const gateway = toGateway();
      const words = blockWords(gateway ? "GATEWAY_ROUTE" : "PORTAL");
      const values = [...targetFacts(target.value), ...scopeFacts(data), ["阻断理由", data.reason]];
      if (!await confirmChange(gateway ? "确认停止向网关提交" : "确认阻断访问", values,
        gateway ? words.stop.submit : "确认阻断", handle.signal, consequence.textContent, { danger: true })) return;
      working = true;
      submit.disabled = true;
      say(line, gateway ? "正在停止提交…" : "正在建立源站阻断…");
      let result;
      try {
        result = await api(productPath(product) + "/publication-targets/" + segment(target.value) + "/access-blocks",
          { signal, data, withStatus: true });
      } catch (error) {
        if (signal.aborted) return;
        working = false;
        submit.disabled = false;
        say(line, error.message, true);
        if (handle.signal.aborted) context.toast(error.message);
        return;
      }
      if (!handle.signal.aborted) context.closePanel();
      // 200: the same block was in force already.
      context.toast(result.status === 200 ? "这个范围已经有一条生效中的阻断"
        : gateway ? "已停止向网关提交；网关上正在服务的流量不受影响" : "源站已阻断访问");
      // The new block is first among those in force, under no other filter.
      filters = readFilters({});
      shown = 0;
      changed();
    };
  }

  return {
    element,
    start(named = {}) {
      filters = readFilters(named);
      size = readTableQuery(named, { size: 25 }, sizes).size;
      table.setState({ size });
      load();
    },
  };
}
