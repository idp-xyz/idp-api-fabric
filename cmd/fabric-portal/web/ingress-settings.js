// The settings page of the ingress targets of a product: each with its
// applications and the APIs connected to them.
import { connectable, countWords, servesAsset } from "./board-model.js";
import { addressOf, handwrittenCount, ingressName, pauseWords, scopeWords } from "./ingress-model.js";
import { bindPanel, registerPanel, replacePanel, resumePanel, unbind } from "./ingress-setup.js";
import { dataTable } from "./table.js";
import { term } from "./popover.js";
import { button, card, howTo, list, node, productPath } from "./workbench.js";

export function ingressPage({ context, product, signal }) {
  const element = node("div", "", "set-page");
  const add = button("登记网关入口", "primary", "plus");
  add.dataset.f = "ingress-new";
  const refresh = button("", "ib", "refresh");
  refresh.setAttribute("aria-label", "重新读取网关入口");
  refresh.title = "重新读取";
  refresh.dataset.f = "ingress-refresh";
  const about = node("p", "网关入口是几个应用共用一个域名的网关池。自有 API 接上其中一个应用，发布版本时它的接口就一次换到网关上。", "mut ingress-about");
  about.append(" ", term("摘录", "摘录是什么"));
  const boxes = node("div", "", "ingress-targets");
  element.append(about, boxes);
  const tables = new Map(); // target id → its table, kept across reads

  const assets = () => context.board.product(product)?.items.map(item => item.asset) || [];

  function targetCard(target) {
    const edit = button("更新摘录", "small");
    edit.dataset.f = "configure-" + target.ingress_target_id;
    edit.setAttribute("aria-label", "更新摘录：" + ingressName(target) + "（含对外地址）");
    edit.onclick = () => replacePanel(context, { target, done: load });
    const box = card(ingressName(target), { className: "ingress-card", actions: [edit] });
    box.dataset.target = target.ingress_target_id;
    box.append(node("p", "网关池 " + target.gateway_pool + " · 端点 " + target.gateway_key +
      (target.public_base_url ? " · " + target.public_base_url : " · 没有填对外地址"), "mut ingress-where"));
    if (target.paused) {
      const warn = node("div", "", "warn");
      const resume = button("恢复发布", "small");
      resume.dataset.f = "resume-" + target.ingress_target_id;
      resume.onclick = () => resumePanel(context, { target, done: load });
      warn.append(node("strong", "发布已暂停"), node("p", pauseWords(target.paused)), howTo("paused"), resume);
      box.append(warn);
    }
    let table = tables.get(target.ingress_target_id);
    if (!table) {
      table = { current: target };
      table.made = dataTable({
        id: "ingress-applications", caption: ingressName(target) + "的应用", stack: "52rem", rowId: row => row.backend_key,
        page: { size: 25, noun: "个" }, empty: { text: "这份摘录里没有应用。" },
        columns: [
          { id: "key", header: "应用", rowHeader: true, card: "head", cell: row => {
            const box = node("div", "", "dt-stacked");
            const address = addressOf(table.current.public_base_url, row.backend_key);
            box.append(node("strong", row.backend_key, "mono"), node("small", address || row.public_hostname));
            return box;
          } },
          { id: "scope", header: "开放范围", cell: row => scopeWords(row) },
          { id: "hand", header: "手写接口", className: "dt-number", cell: row => handwrittenCount(row) + " 个" },
          { id: "api", header: "接到的 API", card: "lead", cell: row => {
            if (!row.api_asset_id) return node("span", "未接", "mut");
            const asset = assets().find(one => one.api_asset_id === row.api_asset_id);
            if (!asset) return "一个 API（已下线或读不到）";
            const link = node("a", asset.display_name);
            link.href = "#contract/" + product + "/" + asset.api_asset_id;
            return link;
          } },
          { id: "serving", header: "现在服务的", cell: row => servingWords(row) },
          { id: "acts", header: node("span", "操作", "visually-hidden"), label: "操作", card: "head", className: "set-row-acts", cell: row => {
            const bound = assets().find(one => one.api_asset_id === row.api_asset_id);
            const control = button(row.api_asset_id ? "解绑" : "接上 API", "small" + (row.api_asset_id ? " ghost" : ""));
            control.dataset.f = (row.api_asset_id ? "unbind-" : "bind-") + table.current.ingress_target_id + "-" + row.backend_key;
            control.setAttribute("aria-label", (row.api_asset_id ? "解绑应用 " : "给应用接上 API：") + row.backend_key);
            control.onclick = () => row.api_asset_id
              ? unbind(context, { target: table.current, backend: row, apiName: bound?.display_name || "这个 API", done: load })
              : bindPanel(context, { target: table.current, backend: row, done: load, assets: assets().filter(asset => connectable(asset) &&
                !(context.board.product(product)?.destinations || []).some(dest => dest.environment === table.current.environment &&
                  dest.kind === "GATEWAY_INGRESS" && servesAsset(dest, asset.api_asset_id))) });
            return control;
          } },
        ],
      });
      tables.set(target.ingress_target_id, table);
    }
    table.current = target;
    table.made.setRows([...target.backends]);
    box.append(table.made.element);
    return box;
  }

  // The gateway counts paths; of routes written by hand the excerpt says the
  // methods too.
  function servingWords(backend) {
    const { serving } = backend;
    if (!serving) return node("span", "还没读到", "mut");
    if (serving.source === "HANDWRITTEN") {
      return handwrittenCount(backend) ? "手写的 " + countWords(handwrittenCount(backend)) : "还没有发布";
    }
    return serving.source === "FABRIC" ? "发布的 " + countWords(undefined, serving.route_count) : "没有";
  }

  async function load() {
    refresh.disabled = true;
    if (!boxes.childNodes.length) {
      const wait = node("p", "正在读取网关入口…", "loading");
      wait.setAttribute("role", "status");
      boxes.replaceChildren(wait);
    }
    try {
      const [targets] = await Promise.all([
        list(productPath(product) + "/ingress-targets", signal),
        context.board.refresh(product),
      ]);
      if (signal.aborted) return;
      const order = ["sandbox", "production"];
      targets.sort((a, b) => order.indexOf(a.environment) - order.indexOf(b.environment));
      const focused = boxes.contains(document.activeElement) ? document.activeElement.dataset.f : "";
      boxes.replaceChildren(...targets.length ? targets.map(targetCard)
        : [node("p", "还没有登记网关入口。向网关负责人要摘录，点「登记网关入口」。", "empty")]);
      if (focused) boxes.querySelector("[data-f=\"" + CSS.escape(focused) + "\"]")?.focus({ preventScroll: true });
    } catch (error) {
      if (signal.aborted) return;
      const line = node("p", "", "notice error");
      line.setAttribute("role", "alert");
      const again = button("重试", "small", "refresh");
      again.onclick = load;
      line.append(node("span", "没有读到网关入口。" + error.message + " "), again);
      boxes.replaceChildren(line);
    } finally {
      refresh.disabled = false;
    }
  }

  add.onclick = () => registerPanel(context, { productID: product, done: load });
  refresh.onclick = load;
  return {
    element,
    actions: [refresh, add],
    start() {
      load();
    },
  };
}
