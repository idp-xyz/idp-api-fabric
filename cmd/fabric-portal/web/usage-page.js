// "接入": what waits for the reader, the announcements it has not confirmed,
// its access and its applications, each a table.
import { environmentName } from "./board-model.js";
import { dayKey, shortTime } from "./date-model.js";
import { person } from "./person.js";
import { dataTable, idText } from "./table.js";
import { onUsage, registerConsumer, requestAccess } from "./usage.js";
import { changedAt, decidesIn, statusRank } from "./usage-model.js";
import {
  acknowledgeButtons, consumerCell, editConsumer, grantActions, grantBadge, grantWords, historyRoute, kindTag, ownerCell, prose, published,
  small, stacked,
} from "./usage-parts.js";
import { button, facts, list, loading, node, productPath, timeText } from "./workbench.js";

export function usagePage(context, element) {
  let controller;
  let leave = [];
  let data;

  const top = node("div", "", "top");
  const register = button("登记使用方", "", "plus");
  register.dataset.f = "u-register";
  register.onclick = () => registerConsumer();
  const ask = button("申请接入", "go", "link");
  ask.dataset.f = "u-request";
  ask.onclick = () => requestAccess();
  top.append(node("h1", "接入"), register, ask);
  const intro = node("div");
  const body = node("div", "", "usage-body");
  element.append(top, intro, body);

  // The name of an API leads to its page only where the reader can open it.
  function apiLink(productID, assetID, name, route) {
    if (!context.board.asset(productID, assetID)) return node("span", name);
    const link = node("button", name, "row-link");
    link.type = "button";
    link.dataset.f = "u-api-" + assetID;
    link.onclick = () => context.navigate(route || "contract/" + productID + "/" + assetID + "/tab=users");
    return link;
  }

  const grantColumns = (api = true) => [
    api && { id: "api", header: "API", className: "fit", sort: "text", value: grant => grant.asset_name, rowHeader: true, card: "lead",
      cell: grant => stacked(apiLink(grant.product_id, grant.api_asset_id, grant.asset_name), small(grant.product_name)) },
    { id: "consumer", header: "使用方", className: "fit", sort: "text", value: grant => grant.consumer.name, cell: grant => consumerCell(grant.consumer) },
    { id: "environment", header: "环境", className: "fit", sort: "text", card: "head", cell: grant => environmentName(grant.environment) },
    { id: "status", header: "状态", className: "fit", sort: "number", value: grant => statusRank(grant.status), card: "head",
      cell: grant => grantBadge(grant.status) },
    { id: "at", header: "更新于", className: "fit dt-nowrap", sort: "time", firstSort: "desc", value: changedAt,
      cell: grant => timeText(changedAt(grant)) },
    { id: "actions", header: "操作", className: "fit actions", cell: grant => grantActions(context, grant) },
    { id: "owner", header: "负责人 · 联系方式", className: "fit", cell: grant => ownerCell(grant.consumer) },
    { id: "purpose", header: "用途", className: "words", cell: grant => grant.purpose },
    { id: "words", header: "说明", className: "words rest", cell: grant => grantWords(grant) || "—" },
  ].filter(Boolean);

  // stack is the width under which a row of the table is a card.
  const table = (id, caption, columns, rowId, empty, sort = [], stack = "70rem") =>
    dataTable({ id, caption, columns, rowId, sort, empty: { text: empty }, stack, page: { sizes: [25, 50, 100] } });

  const waiting = table("usage-waiting", "等我处理的申请", grantColumns(), grant => grant.grant_id, "没有等着处理的申请。",
    [{ id: "at", desc: false }]);
  const unread = table("usage-unread", "没确认的公告", [
    { id: "kind", header: "种类", className: "fit", card: "head", cell: item => kindTag(item.announcement.kind) },
    { id: "api", header: "API", className: "fit", rowHeader: true, card: "lead", cell: item => stacked(
      apiLink(item.announcement.product_id, item.announcement.api_asset_id, item.asset_name,
        historyRoute(item.announcement.product_id, item.announcement.api_asset_id, item.announcement.announcement_id)),
      small(item.product_name)) },
    { id: "effective", header: "生效日期", className: "fit dt-nowrap", cell: item => item.announcement.effective_on || "—" },
    { id: "published", header: "发布", className: "fit dt-nowrap", cell: item => published(item.announcement) },
    { id: "actions", header: "确认", className: "fit actions", cell: item => acknowledgeButtons(context, item.announcement) },
    { id: "title", header: "公告", className: "words rest", card: "lead", cell: item => stacked(
      node("strong", item.announcement.title), prose(item.announcement.body)) },
  ], item => item.announcement.announcement_id, "没有要确认的公告。", [], "52rem");
  const mine = table("usage-grants", "我的接入", grantColumns(), grant => grant.grant_id,
    "还没有接入。打开要用的 API，在「使用方」里申请。", [{ id: "status", desc: false }]);
  const consumers = table("usage-consumers", "我的使用方", [
    { id: "name", header: "名称", className: "fit", sort: "text", rowHeader: true, card: "lead", cell: item => item.name },
    { id: "client", header: "客户端号", className: "fit", cell: item => item.client_id ? idText(item.client_id) : node("span", "未填", "mut") },
    { id: "owner", header: "负责人", className: "fit", cell: item => person(item.owner) },
    { id: "updated", header: "更新于", className: "fit dt-nowrap", sort: "time", value: item => item.updated_at,
      cell: item => timeText(item.updated_at, dayKey(new Date(item.updated_at)) === dayKey(new Date()) ? shortTime(item.updated_at) : undefined) },
    { id: "actions", header: "操作", className: "fit actions", cell: item => {
      const edit = button("修改", "small");
      edit.setAttribute("aria-label", "修改使用方 " + item.name);
      edit.dataset.f = "u-edit-" + item.consumer_id;
      edit.onclick = () => editConsumer(context, item.consumer_id);
      return edit;
    } },
    { id: "contact", header: "联系方式", className: "words", cell: item => item.contact || "—" },
    { id: "description", header: "说明", className: "words rest", cell: item => item.description || "—" },
  ], item => item.consumer_id, "还没有使用方。点右上角「登记使用方」。", [], "52rem");

  const section = (title, shown, count) => {
    const box = node("section", "", "usage-section");
    const heading = node("h2", title);
    if (count) heading.append(" ", node("span", String(count), "tally"));
    box.append(heading, shown.element);
    return box;
  };

  // Somebody with no role in any product is told whom to ask.
  function noAccess() {
    if (context.products().length) return [];
    const box = node("div", "", "notice");
    box.append(node("p", "你还没有任何产品的角色。要看 API，把下面的账号发给产品负责人，请他们在「权限」里添加；添加后刷新页面。"),
      facts([["账号", idText(context.identity.principal.subject)], ["签发方", idText(context.identity.principal.issuer)]], "facts compact"));
    return [box];
  }

  function firstStep() {
    const box = node("section", "", "first-step");
    const steps = node("ol");
    steps.append(
      node("li", "登记使用方：调用接口的应用或服务，写上名称和联系方式。"),
      node("li", context.products().length ? "申请接入：选 API 和环境，写用途。也可以在 API 页的「使用方」里申请。"
        : "拿到某个产品的角色后，选 API 和环境申请接入。"),
      node("li", "对方同意后，按「开通说明」请 Gatekeeper 管理员开通。之后这个 API 的公告会出现在这里，需要你确认。"));
    box.append(node("h2", "你还没有使用方和接入"), steps);
    return box;
  }

  function draw() {
    const { products } = data;
    ask.hidden = !context.products().length;
    const nothing = !data.consumers.length && !data.grants.length && !data.unread.length && !data.waiting.length;
    intro.replaceChildren(...noAccess(), ...nothing ? [firstStep()] : []);
    waiting.setRows(data.waiting);
    unread.setRows(data.unread);
    mine.setRows(data.grants);
    consumers.setRows(data.consumers);
    // A table with nothing to say at all is left out until there is something.
    const uses = data.consumers.length || data.grants.length;
    const sections = [
      products && section("等我处理的申请", waiting, data.waiting.length),
      data.unread.length && section("没确认的公告", unread, data.unread.length),
      uses && section("我的接入", mine),
      uses && section("我的使用方", consumers),
      !uses && !nothing && node("p", "你自己还没有使用方。要调用别人的 API，先点「登记使用方」。", "mut"),
    ].filter(Boolean);
    body.replaceChildren(...sections);
  }

  async function load() {
    controller?.abort();
    controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, context.signal]);
    const deciding = context.products().filter(product => decidesIn(context.caller(product.product_id)));
    if (!data) body.replaceChildren(loading("正在读取…"));
    try {
      const [own, grants, announcements, ...requests] = await Promise.all([
        list("/v1/consumers", signal), list("/v1/caller/access-grants", signal), list("/v1/caller/announcements", signal),
        ...deciding.map(product => list(productPath(product.product_id) + "/access-requests", signal)),
      ]);
      if (signal.aborted) return;
      data = { consumers: own, grants, unread: announcements, waiting: requests.flat(), products: deciding.length };
      const focused = element.contains(document.activeElement) ? document.activeElement.dataset.f : "";
      draw();
      if (focused) {
        // What was pressed may be gone with what it did.
        const again = element.querySelector("[data-f=\"" + CSS.escape(focused) + "\"]") || element.closest("#main");
        again?.focus({ preventScroll: true });
      }
    } catch (error) {
      if (signal.aborted) return;
      const retry = button("重试", "", "refresh");
      retry.onclick = load;
      body.replaceChildren(node("p", "没有读到。" + error.message, "notice error"), retry);
      data = undefined;
    }
  }

  return {
    start() {
      if (!leave.length) {
        // The links to an API come with what the board read.
        let linked = "";
        const known = () => context.board.state().flatMap(ps => ps.items.map(item => item.asset.api_asset_id)).join();
        linked = known();
        leave = [onUsage(load), context.board.subscribe(() => {
          if (known() === linked) return;
          linked = known();
          for (const one of [waiting, unread, mine]) one.refresh();
        })];
      }
      context.board.ensure();
      load();
    },
    stop() {
      leave.forEach(stop => stop());
      leave = [];
      controller?.abort();
    },
  };
}

