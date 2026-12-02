import { api, button, card, empty, icon, list, node, page, productPath, segment, statuses, timestamp } from "./workbench.js";

const settle = promise => promise.then(value => ({ value }), error => ({ error }));
const limit = 10;
const latest = (asset, detail) => {
  const revision = asset.overview?.latest_revision;
  return revision ? "#" + revision.revision_sequence + " · " + detail : detail;
};

// dashboardPanel gathers what needs someone's attention in one workspace:
// assets whose latest check failed, checked revisions without a release, and
// published slots that are blocked. Each item opens the asset in the catalog.
// Above the lists, a row of counts sums them up with the workspace's assets.
export function dashboardPanel({ product, workspace, signal, openAsset }) {
  const element = node("section", "", "dashboard");
  element.setAttribute("aria-labelledby", "dashboard-title");
  const title = node("div", "", "section-head");
  const heading = node("h2", "工作区概览");
  heading.id = "dashboard-title";
  const refresh = button("刷新", "secondary", "refresh");
  const status = node("p", "", "loading");
  status.setAttribute("role", "status");
  const intro = node("div");
  intro.append(heading, status);
  title.append(intro, refresh);
  const kpis = node("ul", "", "kpis");
  kpis.setAttribute("aria-label", "事项计数");
  const queue = card("待处理事项", { level: "h2", className: "dashboard-queue" });
  const groups = node("div", "", "queue-groups");
  queue.append(groups);
  const recent = card("最近登记的 API", { level: "h2", iconName: "asset", className: "dashboard-recent" });
  const recentItems = node("div");
  recent.append(recentItems);
  const work = node("div", "", "dashboard-work");
  work.append(queue, recent);
  element.append(title, kpis, work);

  let started = false;
  let request;

  const tones = { assets: "info", failing: "danger", pending: "warn", problems: "danger" };
  const symbols = { assets: "asset", failing: "alert", pending: "pending", problems: "lock" };

  function kpi(kind, label, value) {
    const item = node("li", "", "kpi");
    item.dataset.tone = value === "0" || value === "—" ? "calm" : tones[kind];
    const mark = node("span", "", "kpi-icon");
    mark.append(icon(symbols[kind]));
    const heading = node("div", "", "kpi-head");
    heading.append(mark, node("span", label, "kpi-label"));
    item.append(heading, node("strong", value, "kpi-value"));
    return item;
  }

  const counted = outcome => outcome.error ? "—" : outcome.value.items.length + (outcome.value.more ? "+" : "");

  // Until the first answer the counts and lists keep their place.
  function placeholders() {
    if (kpis.childElementCount) return;
    for (let index = 0; index < 4; index++) {
      const item = node("li", "", "kpi placeholder");
      item.setAttribute("aria-hidden", "true");
      item.append(node("span", "", "bar short"), node("span", "", "bar"));
      kpis.append(item);
    }
    for (const panel of [groups, recentItems]) {
      const box = node("div", "", "placeholder");
      box.setAttribute("aria-hidden", "true");
      box.append(node("span", "", "bar short"), node("span", "", "bar"), node("span", "", "bar"));
      panel.append(box);
    }
  }

  function group(kind, text, outcome, emptyText, render) {
    const box = node("section", "", "queue-group");
    box.dataset.tone = tones[kind];
    const head = node("div", "", "queue-head");
    const name = node("h3");
    name.append(icon(symbols[kind]), node("span", text));
    head.append(name);
    box.append(head);
    if (outcome.error) {
      box.append(node("p", outcome.error.message, "notice error"));
      return box;
    }
    const { items, more } = outcome.value;
    if (!items.length) {
      const none = node("p", emptyText, "queue-empty");
      none.prepend(icon("done"));
      box.append(none);
      return box;
    }
    const entries = node("ul", "", "dashboard-items");
    for (const item of items) {
      const entry = node("li");
      entry.append(render(item));
      entries.append(entry);
    }
    box.append(entries);
    if (more) box.append(node("p", "仅列出前 " + items.length + " 项。", "hint"));
    return box;
  }

  function action(label, detail, onclick) {
    const item = button("", "dashboard-item");
    const text = node("span", "", "item-text");
    text.append(node("strong", label), node("span", detail, "muted"));
    item.append(text, icon("open"));
    item.onclick = onclick;
    return item;
  }

  function showRecent(names) {
    const latest = [...names.values()].toSorted((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)).slice(0, 5);
    if (!latest.length) {
      recentItems.replaceChildren(empty("当前工作区尚未登记 API 资产。"));
      return;
    }
    const items = node("ul", "", "dashboard-items");
    for (const asset of latest) {
      const item = node("li");
      item.append(action(asset.display_name, asset.asset_key, () => openAsset(asset)));
      items.append(item);
    }
    recentItems.replaceChildren(items);
  }

  async function assetPage(filter, current) {
    const query = new URLSearchParams({ workspace_id: workspace, ...filter });
    const result = await page(productPath(product) + "/assets?" + query, limit, "", current);
    return { items: result.items, more: Boolean(result.next_page_token) };
  }

  // Slots carry no workspace, so the slots of every target are read and only
  // those of this workspace's assets are kept. A gateway route target holds
  // one asset; its slot is a problem when blocked, paused or needing
  // attention (ADR-0009).
  async function slotProblems(names, current) {
    const targets = await list(productPath(product) + "/publication-targets", current);
    const found = [];
    for (const target of targets) {
      const slots = await list(productPath(product) + "/publication-targets/" + segment(target.publication_target_id) +
        "/assets", current);
      for (const slot of slots) {
        if (names.has(slot.api_asset_id) && slot.blocked) found.push({ slot, where: target.audience + " / " + target.environment, why: "已阻断" });
      }
    }
    const gateways = (await list(productPath(product) + "/gateway-route-targets", current)).filter(item => names.has(item.api_asset_id));
    for (const target of gateways) {
      const slot = await api(productPath(product) + "/gateway-route-targets/" + segment(target.gateway_route_target_id) +
        "/assets/" + segment(target.api_asset_id), { signal: current });
      const why = slot.blocked ? "已阻断" : slot.paused ? "已暂停" : slot.route_summary === "NEEDS_ATTENTION" ? "路由需要处理" : "";
      if (why) found.push({ slot, where: "网关 " + target.gateway_pool + " / " + target.gateway_key, why });
    }
    return { items: found.slice(0, limit), more: found.length > limit };
  }

  async function load() {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const current = AbortSignal.any([controller.signal, signal]);
    refresh.disabled = true;
    status.className = "loading";
    status.textContent = "正在汇总…";
    placeholders();
    try {
      const assets = await list(productPath(product) + "/assets?workspace_id=" + segment(workspace), current);
      const names = new Map(assets.map(item => [item.api_asset_id, item]));
      if (current.aborted) return;
      const [failing, pending, problems] = await Promise.all([
        settle(assetPage({ check_status: "FAIL" }, current)),
        settle(assetPage({ release_pending: "true" }, current)),
        settle(slotProblems(names, current)),
      ]);
      if (current.aborted) return;
      const nameOf = id => names.get(id)?.display_name || id;
      kpis.replaceChildren(
        kpi("assets", "API 资产", String(names.size)),
        kpi("failing", "检查失败", counted(failing)),
        kpi("pending", "待准备 Release", counted(pending)),
        kpi("problems", "发布受阻", counted(problems)),
      );
      groups.replaceChildren(
        group("failing", "检查失败", failing, "最近一次检查均未记录失败。", asset => action(asset.display_name,
          latest(asset, timestamp(asset.overview?.latest_check?.completed_at ?? asset.created_at)), () => openAsset(asset))),
        group("pending", "待准备 Release", pending, "暂无等待准备 Release 的修订。", asset => action(asset.display_name,
          latest(asset, "检查" + (statuses[asset.overview?.latest_check?.status] || "")), () => openAsset(asset))),
        group("problems", "发布受阻", problems, "暂无受阻的发布。", ({ slot, where, why }) => action(nameOf(slot.api_asset_id),
          where + " · " + why, () => openAsset(names.get(slot.api_asset_id)))),
      );
      showRecent(names);
      status.textContent = "";
    } catch (error) {
      if (!current.aborted) {
        status.className = "notice error";
        status.textContent = error.message;
        for (const item of element.querySelectorAll(".placeholder")) item.remove();
      }
    } finally {
      if (!current.aborted) refresh.disabled = false;
    }
  }

  refresh.onclick = () => load();

  return {
    element,
    start() {
      if (started) return;
      started = true;
      load();
    },
  };
}
