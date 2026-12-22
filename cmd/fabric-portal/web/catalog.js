import {
  api, assetPath, badge, button, card, disclosure, empty, facts, field, fill, icon, list, loading, methodTag, node, page,
  productPath, revisionPath, segment, statuses, timestamp, workspacePath,
} from "./workbench.js";
import { assetProgress } from "./asset-progress.js";
import { checkBadge, checkDetail, checkReading } from "./checks.js";
import { compareSection } from "./compare.js";
import { readDetails, readsEvidence, releaseEvidence, reviewDetails, revisionSource } from "./evidence.js";
import { assetForm, importForm } from "./imports.js";
import { publicationPanel } from "./publication.js";
import { gatewayPanel } from "./gateway.js";
import { publishPanel, servedCard } from "./publish.js";
import { releaseForm } from "./releases.js";

const kinds = { HTTP: "HTTP", EVENT: "事件" };
const lifecycles = { EXPERIMENTAL: "试验", STABLE: "稳定", DEPRECATED: "已弃用", RETIRED: "已退役" };
const sources = { UPLOAD: "上传", GIT: "Git" };
const releaseStates = { READY: "可发布" };

// An external provider API is documented for IDP's engineers only and
// reaches IDP workloads through the egress gateway (ADR-0009 §1).
const providerBadge = asset => badge("EXTERNAL_PROVIDER", "外部提供方 · " + asset.provider_id);

const settle = promise => promise.then(value => ({ value }), error => ({ error }));
const short = digest => digest.length > 19 ? digest.slice(0, 19) + "…" : digest;
const newestFirst = (a, b) => Date.parse(b.completed_at) - Date.parse(a.completed_at);
const revisionLabel = item => "#" + item.revision_sequence + " · " + (statuses[item.status] || item.status);
const specificationLabel = item => (item.specification === "ASYNCAPI" ? "AsyncAPI " : "OpenAPI ") + item.spec_version;
const lifecycle = value => badge(value, lifecycles[value] || value);

function code(text) {
  return node("code", text, "digest");
}

function table(caption, headings, rows) {
  const wrap = node("div", "", "table-wrap");
  const data = node("table", "", "data");
  data.append(node("caption", caption));
  const head = node("tr");
  for (const heading of headings) {
    const cell = node("th", heading);
    cell.scope = "col";
    head.append(cell);
  }
  const body = node("tbody");
  for (const cells of rows) {
    const row = node("tr");
    for (const value of cells) {
      const cell = node("td");
      cell.append(value ?? "—");
      row.append(cell);
    }
    body.append(row);
  }
  const header = node("thead");
  header.append(head);
  data.append(header, body);
  wrap.append(data);
  return wrap;
}

// A release prepared under an approval of before CR-0001 has its waivers in
// that review, not in the release.
function waiversOf(release) {
  if (release.review_id) return badge("LEGACY", "旧审批");
  if (!release.waivers?.length) return "无";
  const lines = node("div", "", "waiver-lines");
  for (const waiver of release.waivers) {
    const line = node("small");
    line.append(node("span", waiver.rule_id, "rule"), " " + waiver.reason);
    lines.append(line);
  }
  return lines;
}

function releaseTable(items, { product, asset, evidence, signal }) {
  const content = node("div", "", "evidence-grid");
  const selected = node("div");
  selected.id = "selected-release";
  const rows = items.map(item => {
    const open = button("查看", "small secondary");
    open.setAttribute("aria-label", "查看 Release " + item.version);
    open.setAttribute("aria-controls", selected.id);
    open.onclick = () => {
      const detail = releaseEvidence(product, asset, item, evidence, signal);
      selected.replaceChildren(detail);
      detail.open = true;
      detail.querySelector("summary").focus({ preventScroll: true });
    };
    return [node("strong", item.version, "version"), badge(item.status, releaseStates[item.status] || item.status),
      code(item.artifact_digest), timestamp(item.prepared_at), waiversOf(item), open];
  });
  content.append(table("Release", ["版本", "状态", "制品摘要", "准备时间", "豁免", "详情"], rows), selected);
  return content;
}

// catalogPanel lists the API assets of one workspace with the filters the
// server applies before paging, and opens an asset in their place: the
// operations it holds, its revisions, a revision's checks, releases and past
// reviews, and where the asset is published. A maintainer registers assets; there an author imports
// revisions and runs checks, and a publisher prepares releases and publishes
// them. onDetail hears the name of the open asset,
// or nothing once the list is back. onReference, where the caller may read
// contracts, opens the interface documentation of a revision of an asset,
// on the operation named when there is one.
export function catalogPanel({ product, productName, workspace, roles, owner, signal, onDetail = () => {}, onReference }) {
  const author = roles.includes("internal_author");
  const publisher = roles.includes("internal_publisher");
  const maintainer = roles.includes("workspace_maintainer");
  const evidence = readsEvidence(roles, owner);
  const element = node("div", "", "catalog");

  const query = node("input");
  query.type = "search";
  query.maxLength = 120;
  query.autocomplete = "off";
  query.placeholder = "名称、键或领域";
  const domain = node("input");
  domain.maxLength = 63;
  domain.autocomplete = "off";
  domain.placeholder = "如 transport";
  const kind = node("select");
  kind.add(new Option("全部", ""));
  for (const [value, label] of Object.entries(kinds)) kind.add(new Option(label, value));
  const check = node("select");
  check.add(new Option("不限", ""));
  // The server filters by the status Fabric concludes. What it concludes
  // UNKNOWN the cards read as without failures or without a conclusion.
  for (const value of ["PASS", "WARN", "FAIL", "UNKNOWN"]) {
    check.add(new Option(value === "UNKNOWN" ? "未知（无失败或无结论）" : statuses[value], value));
  }
  const pending = node("input");
  pending.type = "checkbox";
  pending.id = "catalog-pending";
  const pendingLabel = node("label", "", "inline-check");
  pendingLabel.htmlFor = pending.id;
  pendingLabel.append(pending, node("span", "只看已检查、未准备 Release"));
  const apply = node("button", "", "primary");
  apply.type = "submit";
  apply.append(icon("filter"), node("span", "筛选"));
  const clear = button("清空筛选", "ghost");
  const search = field("关键字", query, "catalog-query");
  search.classList.add("search-field");
  search.append(icon("search", "icon field-icon"));
  const actions = node("div", "", "filter-actions");
  actions.append(apply, clear);
  const form = node("form", "", "filter-bar");
  form.setAttribute("role", "search");
  form.setAttribute("aria-label", "筛选 API 资产");
  form.append(search, field("领域键", domain, "catalog-domain"), field("类型", kind, "catalog-kind"),
    field("最近检查", check, "catalog-check"), pendingLabel, actions);

  const status = node("p");
  status.setAttribute("role", "status");
  // An API asset is a group of operations that are versioned, checked and
  // published together, and the list shows each as a card of its own.
  const rows = node("ul", "", "asset-groups");
  rows.setAttribute("aria-label", "API 资产");
  rows.hidden = true;
  const more = button("加载更多", "secondary more");
  more.hidden = true;
  const register = maintainer ? button("登记 API 资产", "primary", "asset") : null;
  const listCard = card("API 资产", { level: "h2", iconName: "asset", className: "asset-list", actions: register ? [register] : [] });
  const listHeading = listCard.querySelector(".card-title");
  listHeading.id = "catalog-title";
  listHeading.tabIndex = -1;
  listCard.setAttribute("aria-labelledby", listHeading.id);
  listCard.append(form);
  let showRegistration;
  if (register) {
    const box = node("div", "", "tool-box");
    box.id = "asset-register";
    box.hidden = true;
    box.append(assetForm({ product, workspace, signal, onRegistered: registered }));
    showRegistration = disclosure(register, box, () => box.querySelector("input").focus());
    listCard.append(box);
  }
  listCard.append(rows, status, more);
  const listView = node("div", "", "catalog-list");
  listView.append(listCard);
  if (evidence) {
    listView.append(readDetails("工作区历史评审", current => list(workspacePath(product, workspace) + "/reviews", current),
      (items, current) => items.length ? table("工作区历史评审", ["资产 ID", "状态", "提交时间", "详情"], items.map(item => [
        code(item.api_asset_id), badge(item.status), timestamp(item.requested_at), reviewDetails(product, item, current),
      ])) : empty("此工作区没有历史评审。"), signal));
  }
  const detail = node("div", "", "asset-detail");
  detail.hidden = true;
  // The publish page stands in place of the asset it publishes.
  const publishing = node("div");
  publishing.hidden = true;
  element.append(listView, detail, publishing);

  let started = false;
  let request;
  let detailRequest;
  let publishRequest;
  let next = "";
  let filters;
  let opened = "";
  const rowReads = new WeakMap();

  function say(kind, text = "") {
    status.className = { loading: "loading", empty: "empty", error: "notice error" }[kind] || "";
    status.textContent = text;
  }

  function currentFilters() {
    const params = new URLSearchParams({ workspace_id: workspace });
    const text = query.value.trim();
    if (text) params.set("q", text);
    if (domain.value.trim()) params.set("domain_key", domain.value.trim());
    if (kind.value) params.set("api_kind", kind.value);
    if (check.value) params.set("check_status", check.value);
    if (pending.checked) params.set("release_pending", "true");
    return params;
  }

  // A page token belongs to the filters it was issued for, so "more" keeps
  // the filters of the first page even if the form was edited since.
  async function load(reset) {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const current = AbortSignal.any([controller.signal, signal]);
    if (reset) {
      rows.replaceChildren();
      next = "";
      filters = currentFilters();
      closeAsset();
    }
    more.hidden = true;
    rows.hidden = !rows.children.length;
    say("loading", "正在加载资产…");
    try {
      const result = await page(productPath(product) + "/assets?" + filters, 20, next, current);
      if (current.aborted) return;
      for (const asset of result.items) rows.append(assetRow(asset));
      next = result.next_page_token || "";
      if (rows.children.length) say("");
      else say("empty", "当前筛选下没有可见的资产。");
    } catch (error) {
      if (!current.aborted) say("error", error.message);
    } finally {
      if (!current.aborted) {
        more.hidden = !next;
        rows.hidden = !rows.children.length;
      }
    }
  }

  // What the cards read beside the list, no more than four at a time.
  const queued = [];
  let reading = 0;
  function pooled(read) {
    return new Promise((resolve, reject) => {
      const run = () => {
        reading++;
        read().then(resolve, reject).finally(() => {
          reading--;
          queued.shift()?.();
        });
      };
      if (reading < 4) run();
      else queued.push(run);
    });
  }

  // A revision is read once for its operations.
  const operationCounts = new Map();
  function operationCount(asset, revision) {
    if (!operationCounts.has(revision.revision_id)) {
      operationCounts.set(revision.revision_id,
        pooled(() => api(revisionPath(product, asset.api_asset_id, revision.revision_id) + "/reference", { signal }))
          .then(contract => (contract.operations || []).length));
    }
    return operationCounts.get(revision.revision_id);
  }

  // The list says of the latest check only what Fabric concluded. A check
  // concluded UNKNOWN is read once more, among the checks of its revision,
  // for the count of its rules that tells what kind of UNKNOWN it is.
  const checkRuns = new Map();
  function checkRun(asset, revision, latest) {
    if (!checkRuns.has(latest.check_run_id)) {
      checkRuns.set(latest.check_run_id,
        pooled(() => page(revisionPath(product, asset.api_asset_id, revision.revision_id) + "/check-runs", 100, "", signal))
          .then(result => result.items.find(item => item.check_run_id === latest.check_run_id)));
    }
    return checkRuns.get(latest.check_run_id);
  }

  // latestCheckCell is what a card says of the latest check of its asset.
  function latestCheckCell(asset, revision, latest) {
    if (latest.status !== "UNKNOWN" || !evidence || !revision) return checkBadge(latest);
    const cell = node("span", "正在读取…", "muted");
    checkRun(asset, revision, latest).then(run => run || latest, () => latest).then(run => {
      if (!signal.aborted) cell.replaceWith(checkBadge(run));
    });
    return cell;
  }

  // assetRow is the card of an asset: what it is, how many operations its
  // newest revision holds, and where it stands. The whole card opens it.
  function assetRow(asset) {
    const overview = asset.overview;
    const open = node("button", asset.display_name, "row-link");
    open.type = "button";
    open.dataset.asset = asset.api_asset_id;
    open.setAttribute("aria-pressed", "false");
    open.onclick = () => showAsset(asset);
    const name = node("div", "", "asset-name");
    name.append(open, node("small", asset.asset_key, "muted"));
    const mark = node("span", "", "asset-list-mark");
    mark.append(icon("asset"));
    const head = node("div", "", "asset-group-head");
    head.append(mark, name);
    const tags = node("div", "", "inline");
    tags.append(badge(asset.api_kind, kinds[asset.api_kind] || asset.api_kind), lifecycle(asset.lifecycle));
    if (asset.origin === "EXTERNAL_PROVIDER") tags.append(providerBadge(asset));
    const revision = overview?.latest_revision;
    const latestCheck = overview?.latest_check;
    const holds = node("p", "", "asset-group-holds");
    if (asset.api_kind !== "HTTP") holds.textContent = "事件契约";
    else if (!revision) holds.textContent = overview ? "还没有导入契约" : "";
    else if (evidence) {
      const where = " · 最新修订 #" + revision.revision_sequence;
      holds.textContent = "正在读取接口" + where;
      operationCount(asset, revision).then(total => {
        holds.replaceChildren(node("strong", String(total)), " 个接口", node("span", where, "muted"));
      }, () => {
        if (!signal.aborted) holds.textContent = "没有读到接口数" + where;
      });
    }
    let revisionCell = overview ? "暂无修订" : null;
    if (revision) {
      revisionCell = node("span", "", "inline");
      revisionCell.append(node("span", "#" + revision.revision_sequence, "sequence"), badge(revision.status));
    }
    const release = node("span", "", "inline");
    if (overview?.latest_release) release.append(node("span", overview.latest_release.version, "version"));
    if (overview?.release_pending) release.append(badge("RELEASE_PENDING", "待准备"));
    const row = node("li", "", "asset-group");
    row.append(head, tags, holds, facts([
      ["领域", asset.domain_key], ["最新修订", revisionCell],
      ["最近检查", latestCheck ? latestCheckCell(asset, revision, latestCheck) : null],
      ["最新 Release", release.childNodes.length ? release : null],
    ], "facts asset-group-facts"));
    return row;
  }

  function assetButton(id) {
    return rows.querySelector("button[data-asset=\"" + CSS.escape(id) + "\"]");
  }

  // Re-read the row as it stands after working on the asset and keep focus
  // on the same link if the caller has already returned to the list.
  async function refreshRow(link) {
    const id = link.dataset.asset;
    const read = settle(api(assetPath(product, id), { signal }));
    rowReads.set(link, read);
    const result = await read;
    if (signal.aborted || !link.isConnected || rowReads.get(link) !== read) return;
    if (result.error) {
      say("error", result.error.message);
      return;
    }
    const replacedFocus = document.activeElement === link;
    const row = assetRow(result.value);
    const nextLink = row.querySelector("button[data-asset]");
    nextLink.setAttribute("aria-pressed", String(opened === id));
    link.closest("li").replaceWith(row);
    if (replacedFocus) nextLink.focus({ preventScroll: true });
  }

  // An asset just registered is opened, and the list read again to hold it.
  async function registered(asset) {
    showRegistration(false);
    await load(true);
    if (signal.aborted) return;
    showAsset(asset, { note: "已登记 " + asset.display_name + "。" + (author ? "可以在下方导入第一个修订。" : "") });
  }

  function closePublish() {
    publishRequest?.abort();
    publishing.hidden = true;
    publishing.replaceChildren();
  }

  // openPublish shows the publish page of an asset in its place. Coming back
  // reads the asset again, as what is served may have changed.
  function openPublish(asset) {
    detailRequest?.abort();
    publishRequest = new AbortController();
    const panel = publishPanel({
      product, asset, author, signal: AbortSignal.any([publishRequest.signal, signal]),
      onLeave: () => {
        showAsset(asset);
        detail.querySelector(".publish-open")?.focus({ preventScroll: true });
      },
    });
    publishing.replaceChildren(panel.element);
    detail.hidden = true;
    detail.replaceChildren();
    publishing.hidden = false;
    onDetail(asset.display_name + " · 发布");
    scrollTo({ top: 0 });
    panel.title.focus({ preventScroll: true });
  }

  // closeAsset leaves the asset and brings the list back as it was.
  function closeAsset() {
    closePublish();
    detailRequest?.abort();
    const previous = opened ? assetButton(opened) : null;
    opened = "";
    detail.hidden = true;
    detail.replaceChildren();
    listView.hidden = false;
    for (const item of rows.querySelectorAll("button[data-asset]")) item.setAttribute("aria-pressed", "false");
    onDetail("");
    if (previous) refreshRow(previous);
    return previous;
  }

  function back() {
    (closeAsset() || listHeading).focus();
  }

  function section(text, iconName, outcome, render) {
    const block = card(text, { iconName });
    if (outcome.error) block.append(node("p", outcome.error.message, "notice"));
    else block.append(render(outcome.value));
    return block;
  }

  // showAsset opens an asset on its newest revision, or on the one named. A
  // note says what was just done to it.
  async function showAsset(asset, { revisionId = "", note = "" } = {}) {
    closePublish();
    detailRequest?.abort();
    const controller = new AbortController();
    detailRequest = controller;
    const current = AbortSignal.any([controller.signal, signal]);
    opened = asset.api_asset_id;
    for (const item of rows.querySelectorAll("button[data-asset]")) {
      item.setAttribute("aria-pressed", String(item.dataset.asset === asset.api_asset_id));
    }
    const leave = button("返回 API 目录", "ghost back", "back");
    leave.onclick = back;
    const title = node("h2", asset.display_name, "asset-title");
    title.tabIndex = -1;
    const mark = node("span", "", "asset-mark");
    mark.append(icon("asset"));
    const naming = node("div", "", "asset-naming");
    naming.append(title, node("p", asset.asset_key, "muted"));
    const tags = node("div", "", "inline");
    tags.append(badge(asset.api_kind, kinds[asset.api_kind] || asset.api_kind), lifecycle(asset.lifecycle));
    if (asset.origin === "EXTERNAL_PROVIDER") tags.append(providerBadge(asset));
    const top = node("div", "", "asset-hero-head");
    top.append(mark, naming, tags);
    // Publishing new content takes an author and a publisher; a publisher
    // alone can have a gateway generate what it serves anew.
    if (publisher && (author || asset.origin === "EXTERNAL_PROVIDER")) {
      const open = button("发布", "primary publish-open", "publish");
      open.onclick = () => openPublish(asset);
      top.append(open);
    }
    const hero = node("section", "", "card asset-hero");
    hero.setAttribute("aria-label", asset.display_name);
    const metadata = node("details", "", "technical-details");
    metadata.append(node("summary", "资产标识"), facts([
      ["资产 ID", code(asset.api_asset_id)],
    ], "facts compact"));
    hero.append(top, facts([
      ["领域", asset.domain_key],
      ["来源", asset.origin === "EXTERNAL_PROVIDER" ? "外部提供方 " + asset.provider_id : "IDP 自有"],
      ["登记时间", timestamp(asset.created_at)],
    ], "facts asset-facts"), metadata);
    const reading = loading("正在读取修订和发布…");
    reading.setAttribute("role", "status");
    detail.replaceChildren(leave, hero, reading);
    listView.hidden = true;
    detail.hidden = false;
    onDetail(asset.display_name);
    scrollTo({ top: 0 });
    title.focus({ preventScroll: true });

    const base = assetPath(product, asset.api_asset_id);
    const [revisions, releases] = await Promise.all([
      settle(list(base + "/revisions", current)),
      settle(list(base + "/releases", current)),
    ]);
    if (current.aborted) return;
    let releaseList = releases.value || [];
    let releaseError = releases.error;
    let revisionRequest;
    let checkRead;
    let publicationRead;
    let gatewayRead;
    const revisionBox = node("div", "", "revision-panel");
    const revisionSummary = node("div");
    const releaseBox = node("div");
    const reviewHistory = node("div");
    // What the group holds comes before how it is governed.
    const operationsBox = evidence && asset.api_kind === "HTTP" ? node("div") : null;
    const ordered = (revisions.value || []).toSorted((a, b) => b.revision_sequence - a.revision_sequence);
    let selected = ordered.find(item => item.revision_id === revisionId) || ordered[0];
    const sequenceOf = id => ordered.find(item => item.revision_id === id)?.revision_sequence;
    const revisionSection = section("修订", "revision", revisions, () => {
      if (!ordered.length) return empty("此资产还没有修订。");
      return table("修订", ["修订", "状态", "来源", "规范版本", "源文件摘要", "引用闭包摘要", "导入时间"], ordered.map(item => {
        const pick = node("button", "#" + item.revision_sequence, "row-link");
        pick.type = "button";
        pick.dataset.revision = item.revision_id;
        pick.setAttribute("aria-pressed", "false");
        pick.onclick = () => showRevision(item);
        return [pick, badge(item.status), sources[item.source_kind] || item.source_kind, specificationLabel(item),
          code(short(item.source_digest)), code(short(item.ref_closure_digest)), timestamp(item.created_at)];
      }));
    });
    revisionSection.id = "asset-revisions";
    if (ordered.length) revisionSection.firstChild.append(node("span", "从新到旧 · 选择修订查看检查和 Release", "hint"));
    if (author && !revisions.error) {
      const box = node("div", "", "tool-box");
      box.id = "revision-import";
      box.hidden = ordered.length > 0;
      box.append(importForm({
        path: base + "/revisions", kind: asset.api_kind, signal: current,
        onImported: (revision, created) => {
          showAsset(asset, {
            revisionId: revision.revision_id,
            note: created ? "已导入为修订 #" + revision.revision_sequence + "。" : "这组文件已经导入过，即修订 #" + revision.revision_sequence + "。",
          });
        },
      }));
      const toggle = button("导入修订", "primary", "publish");
      // The pickers themselves are hidden behind the buttons that open them.
      disclosure(toggle, box, () => box.querySelector("button").focus());
      revisionSection.firstChild.append(toggle);
      revisionSection.firstChild.after(box);
    }
    if (note) {
      const said = node("p", note, "notice ok");
      said.setAttribute("role", "status");
      revisionSection.firstChild.after(said);
    }
    const describe = item => item.version + (sequenceOf(item.revision_id) ? " · 修订 #" + sequenceOf(item.revision_id) : "");
    const served = servedCard();
    const external = asset.origin === "EXTERNAL_PROVIDER";
    const publication = publicationPanel({
      product, productName, asset, releases: releases.value, publisher, signal: current,
      describe,
      onSlotsChanged: snapshot => {
        publicationRead = snapshot;
        showProgress();
        showServed();
      },
      onReleasesRefreshed: items => {
        releaseList = items;
        releaseError = undefined;
        showReleases();
      },
    });
    publication.element.id = "asset-publication";
    // An external provider API also publishes its routes to the egress
    // gateway (ADR-0009).
    const routes = external
      ? gatewayPanel({
        product, productName, asset, releases: releases.value, publisher, owner, signal: current, describe,
        onSlotsChanged: snapshot => {
          gatewayRead = snapshot;
          showProgress();
          showServed();
        },
      })
      : null;
    if (routes) routes.element.id = "asset-gateway-routes";
    const checkStage = node("section", "", "revision-stage");
    checkStage.id = "asset-checks";
    const releaseStage = node("section", "", "revision-stage");
    releaseStage.id = "asset-releases";
    // A caller may read the releases of an asset without its revisions.
    const canReadReleases = ordered.length || (revisions.error && releaseList.length);
    const progress = assetProgress({
      revisionStage: revisionSection,
      checkStage: selected ? checkStage : null,
      releaseStage: canReadReleases ? releaseStage : null,
      publicationStage: served.element,
    });
    // What is done by hand, and what says more than most need, stays folded.
    const advanced = node("details", "", "card advanced");
    advanced.id = "asset-advanced";
    const preparationBox = node("div");
    advanced.append(node("summary", "技术详情（手动准备 Release、撤销和恢复、网关路由状态）"), preparationBox,
      publication.element, ...routes ? [routes.element] : []);
    showProgress();
    reading.remove();
    detail.append(...operationsBox ? [operationsBox] : [], progress.element, revisionSection, revisionBox);
    if (canReadReleases && !selected) {
      const section = card("Release", { iconName: "release" });
      section.append(releaseBox);
      releaseStage.append(section);
      revisionBox.append(releaseStage);
      showReleases();
    }
    detail.append(served.element, advanced);
    if (selected) {
      revisionBox.append(revisionSummary, checkStage, releaseStage, reviewHistory);
      await showRevision(selected);
    } else if (operationsBox) showOperations();

    // showOperations lists what the group holds in the revision on show:
    // its operations, each a way into its documentation. It returns them,
    // or nothing when they could not be read.
    async function showOperations(revision, path, shown) {
      const section = card("接口", { iconName: "file", className: "asset-operations" });
      section.id = "asset-operations";
      const heading = section.querySelector(".card-title span");
      operationsBox.replaceChildren(section);
      if (!revision) {
        section.append(empty("导入修订后，这里列出这组 API 的全部接口。"));
        return;
      }
      heading.textContent = "接口 · 修订 #" + revision.revision_sequence;
      if (onReference) {
        const read = button("接口文档与调试", "small secondary", "file");
        read.onclick = () => onReference(asset, revision.revision_id);
        section.firstChild.append(read);
      }
      const pending = loading("正在读取修订 #" + revision.revision_sequence + " 的接口…");
      pending.setAttribute("role", "status");
      section.append(pending);
      const contract = await settle(api(path + "/reference", { signal: shown }));
      if (shown.aborted) return;
      if (contract.error) {
        pending.replaceWith(node("p", contract.error.message, "notice"));
        return;
      }
      const operations = contract.value.operations || [];
      operationCounts.set(revision.revision_id, Promise.resolve(operations.length));
      heading.textContent += " · " + operations.length + " 个";
      if (!operations.length) {
        pending.replaceWith(empty("这个修订的契约没有定义接口。"));
        return operations;
      }
      const listed = node("ul", "", "asset-operation-list");
      for (const operation of operations) {
        const name = operation.summary || operation.path;
        const open = button("", "asset-operation");
        open.append(methodTag(operation.method), node("span", name, "asset-operation-name"), node("code", operation.path), icon("open"));
        open.setAttribute("aria-label", "查看 " + operation.method + " " + name + " 的接口文档");
        open.onclick = () => onReference?.(asset, revision.revision_id, { method: operation.method, path: operation.path });
        const line = node("li");
        line.append(open);
        listed.append(line);
      }
      pending.replaceWith(listed);
      return operations;
    }

    function showServed() {
      served.update({ publicationRead, gatewayRead, releases: releaseList, external });
    }

    function showProgress() {
      progress.update({
        revision: selected, revisionError: revisions.error, checkRead,
        releases: releaseList, releaseError, publicationRead, gatewayRead,
      });
    }

    function showReleases() {
      const prepared = selected ? releaseList.filter(item => item.revision_id === selected.revision_id) : releaseList;
      if (prepared.length) {
        const releaseSignal = revisionRequest ? AbortSignal.any([revisionRequest.signal, current]) : current;
        releaseBox.replaceChildren(releaseTable(prepared, { product, asset, evidence, signal: releaseSignal }));
      }
      else if (releaseError) releaseBox.replaceChildren(node("p", releaseError.message, "notice"));
      else releaseBox.replaceChildren(empty("此修订还没有准备 Release。"));
      showProgress();
      showServed();
    }

    async function showRevision(revision) {
      revisionRequest?.abort();
      const controller = new AbortController();
      revisionRequest = controller;
      const shown = AbortSignal.any([controller.signal, current]);
      selected = revision;
      checkRead = undefined;
      showProgress();
      for (const item of revisionSection.querySelectorAll("button[data-revision]")) {
        item.setAttribute("aria-pressed", String(item.dataset.revision === revision.revision_id));
      }
      const path = revisionPath(product, revision.api_asset_id, revision.revision_id);
      // What a check found is said of an operation by its name, where the
      // operations of the revision can be read.
      const names = operationsBox ? showOperations(revision, path, shown).then(operations =>
        new Map((operations || []).map(operation => [operation.method + " " + operation.path, operation.summary]))) : undefined;
      const reading = loading("正在读取修订 #" + revision.revision_sequence + "…");
      reading.setAttribute("role", "status");
      revisionSummary.replaceChildren(reading);
      checkStage.replaceChildren();
      releaseStage.replaceChildren();
      preparationBox.replaceChildren();
      reviewHistory.replaceChildren();
      const [checks, reviews] = await Promise.all([
        settle(list(path + "/check-runs", shown)),
        settle(list(path + "/reviews", shown)),
      ]);
      if (shown.aborted) return;
      const origin = revision.git_origin;
      const summary = card("修订 #" + revision.revision_sequence, { iconName: "revision", className: "revision-summary" });
      summary.append(facts([
        ["状态", badge(revision.status)],
        ["来源", origin ? "Git " + origin.repository + " @ " + origin.commit + (origin.ref ? " (" + origin.ref + ")" : "") :
          sources[revision.source_kind] || revision.source_kind],
        ["规范版本", specificationLabel(revision)],
        ["导入时间", timestamp(revision.created_at)],
      ], "facts grid"));
      const technical = readDetails("文件与摘要", signal => api(path, { signal }), item => facts([
        ["修订 ID", code(item.revision_id)],
        ["入口文件", code(item.entrypoint)],
        ["源文件摘要", code(item.source_digest)],
        ["引用闭包摘要", code(item.ref_closure_digest)],
      ], "facts compact"), shown);
      summary.append(technical);
      if (evidence) summary.append(revisionSource(path, shown));

      let checkItems = checks.value || [];
      const checkList = node("div");
      const checkBox = node("div");
      const checkSection = card("检查", { iconName: "check" });
      if (author) checkSection.append(checkRunForm());
      checkSection.append(checkList, checkBox);
      const comparison = compareSection({
        path, revision, others: ordered.filter(item => item.revision_id !== revision.revision_id), signal: shown,
      });
      checkStage.replaceChildren(checkSection, comparison);
      // Preparing needs the list of the revision's checks to choose from.
      const preparation = publisher && !checks.error ? releaseForm({
        productName, asset, revision, path, releasePath: base + "/releases", sequenceOf, signal: shown, onPrepared: prepared, names,
      }) : null;
      if (checks.error) {
        checkRead = checks;
        checkList.replaceChildren(node("p", checks.error.message, "notice"));
      } else showChecks(checkItems);

      const releaseSection = card("已准备的 Release", { iconName: "release" });
      releaseSection.append(releaseBox);
      releaseStage.replaceChildren(releaseSection);
      if (preparation) {
        const preparing = card("准备 Release", { iconName: "release" });
        preparing.firstChild.append(node("span", "修订 #" + revision.revision_sequence, "hint"));
        preparing.append(preparation.element);
        preparationBox.append(preparing);
      }
      showReleases();
      if (reviews.error || reviews.value.length) {
        reviewHistory.append(section("历史评审", "history", reviews, items => table("历史评审", ["状态", "提交人", "提交时间", "审批范围", "批准有效期", "详情"],
          items.map(item => [badge(item.status), item.requested_by.subject, timestamp(item.requested_at),
            item.scope.map(scope => scope.audience + " / " + scope.environment).join("，"),
            item.conclusion?.valid_until ? timestamp(item.conclusion.valid_until) : null, reviewDetails(product, item, shown)]))));
      }
      revisionSummary.replaceChildren(summary);

      async function openCheck(item, view) {
        for (const other of checkList.querySelectorAll("button[data-check]")) {
          other.setAttribute("aria-pressed", String(other === view));
        }
        checkBox.replaceChildren(loading("正在读取检查…"));
        try {
          const result = await api(path + "/check-runs/" + segment(item.check_run_id), { signal: shown });
          if (!shown.aborted && view.getAttribute("aria-pressed") === "true") checkBox.replaceChildren(checkDetail(result, names));
        } catch (error) {
          if (!shown.aborted) checkBox.replaceChildren(node("p", error.message, "notice"));
        }
      }

      // showChecks lists the checks newest first. A check just run is opened
      // and offered for a release.
      function showChecks(items, opened) {
        checkItems = items.toSorted(newestFirst);
        checkRead = { value: checkItems };
        showProgress();
        checkList.replaceChildren(checkItems.length ? table("检查", ["结论", "完成时间", "策略摘要", "兼容性对比", "详情"],
          checkItems.map(item => {
            const view = node("button", "查看", "small secondary toggle");
            view.type = "button";
            view.dataset.check = item.check_run_id;
            view.setAttribute("aria-pressed", String(item.check_run_id === opened?.check_run.check_run_id));
            view.onclick = () => openCheck(item, view);
            return [checkBadge(item), timestamp(item.completed_at), code(short(item.policy_digest)),
              item.compatibility ? "对比 #" + (sequenceOf(item.compatibility.baseline.revision_id) ?? "?") : "未对比", view];
          }))
          : empty("此修订还没有检查。"));
        if (opened) checkBox.replaceChildren(checkDetail(opened, names));
        preparation?.setChecks(checkItems, opened?.check_run.check_run_id);
      }

      // Only an author runs a check. Whether it was recorded now or before
      // is what the status of the answer says.
      function checkRunForm() {
        const baseline = node("select");
        fill(baseline, ordered.filter(item => item.revision_id !== revision.revision_id), "revision_id", revisionLabel, "不对比");
        const runButton = button("运行检查", "primary", "check");
        const controls = node("div", "", "control-row");
        controls.append(field("兼容性对比基线（可选）", baseline, "catalog-baseline"), runButton);
        const status = node("p", "", "status-line");
        status.setAttribute("role", "status");
        const box = node("div", "", "tool-box");
        box.append(controls, node("p", "按现行策略和工具检查此修订。相同修订、基线、策略和工具的检查沿用已有记录；策略更新后再运行会得到新的检查。",
          "hint"), status);
        runButton.onclick = async () => {
          runButton.disabled = true;
          status.classList.remove("publication-error");
          status.textContent = "正在运行检查…";
          let url = path + "/check-runs";
          if (baseline.value) url += "?baseline_revision_id=" + segment(baseline.value);
          try {
            const { status: answered, body } = await api(url, { post: true, signal: shown, withStatus: true });
            const listed = await settle(list(path + "/check-runs", shown));
            if (shown.aborted) return;
            const run = body.check_run;
            showChecks(listed.value || [...checkItems.filter(item => item.check_run_id !== run.check_run_id), run], body);
            status.textContent = (answered === 201 ? "检查已记录。" : "相同输入、基线、策略和工具的检查已有记录。") +
              "结论：" + checkReading(run).label + "。";
          } catch (error) {
            if (shown.aborted) return;
            status.textContent = error.message;
            status.classList.add("publication-error");
          } finally {
            if (!shown.aborted) runButton.disabled = false;
          }
        };
        return box;
      }

      // Should the releases not be read again, the one just prepared is
      // still shown and offered for publication.
      async function prepared(release) {
        const listed = await settle(list(base + "/releases", current));
        if (current.aborted) return;
        releaseList = listed.value || [...releaseList.filter(item => item.release_id !== release.release_id), release];
        if (listed.value) releaseError = undefined;
        showReleases();
        publication.setReleases(releaseList);
        routes?.setReleases(releaseList);
      }
    }
  }

  form.onsubmit = event => {
    event.preventDefault();
    load(true);
  };
  clear.onclick = () => {
    form.reset();
    load(true);
  };
  more.onclick = () => load(false);

  function start() {
    if (started) return;
    started = true;
    load(true);
  }

  return {
    element,
    start,
    showList() {
      if (opened) closeAsset();
    },
    open(asset, revisionId = "") {
      start();
      showAsset(asset, { revisionId });
    },
  };
}
