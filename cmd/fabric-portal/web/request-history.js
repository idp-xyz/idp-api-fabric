// The debug requests of this page: kept in its memory only, without
// credentials, and listed by the contract view beside the console and by the
// settings. What a reader typed as a credential is kept here too, so that it
// goes from one operation of a workspace to the next; it goes with the page.
import { clock } from "./reference-debug.js";
import { button, methodTag, node } from "./workbench.js";

const kept = 20;
const histories = new WeakMap();

export function historyOf(context) {
  if (!histories.has(context)) histories.set(context, createHistory(context));
  return histories.get(context);
}

function createHistory(context) {
  const workspaces = new Map();
  const listeners = new Set();
  let wanted = null;

  function place(productID, workspaceID) {
    const key = productID + "/" + workspaceID;
    if (!workspaces.has(key)) workspaces.set(key, { session: { credentials: {} }, past: [] });
    return workspaces.get(key);
  }
  const notify = () => listeners.forEach(listener => listener());

  // recall opens the contract view on a request of before. Nothing is sent.
  function recall(record) {
    wanted = record;
    context.navigate("contract/" + record.productID + "/" + record.assetID);
  }

  // Records have no identifier of their own.
  const numbers = new WeakMap();
  let numbered = 0;
  const numberOf = record => {
    if (!numbers.has(record)) numbers.set(record, ++numbered);
    return numbers.get(record);
  };

  const columns = [
    { id: "at", header: "时间", className: "dt-nowrap", card: "head", sort: "time", firstSort: "desc", cell: record => clock.format(record.at) },
    { id: "outcome", header: "结果", card: "head", cell: record => {
      const outcome = record.answer ? String(record.answer.status) : "失败";
      const code = node("span", outcome, "debug-status");
      code.dataset.class = record.answer ? outcome[0] : "5";
      const result = node("div", "", "dt-stacked");
      result.append(code);
      if (record.failure) result.append(node("small", record.failure));
      return result;
    } },
    { id: "operation", header: "接口", card: "lead", cell: record => {
      const open = button("", "row-link");
      open.append(methodTag(record.method), node("span", record.name));
      open.setAttribute("aria-label", "查看 " + clock.format(record.at) + " 的 " + record.method + " " + record.name);
      open.dataset.f = "request-" + numberOf(record);
      open.onclick = () => recall(record);
      const operation = node("div", "", "dt-stacked");
      operation.append(open, node("small", record.path, "mono"));
      return operation;
    } },
    { id: "asset", header: "API 资产", cell: record => record.assetName },
    { id: "target", header: "调试环境", cell: record => record.target },
    { id: "duration", header: "耗时", className: "dt-nowrap dt-number", sort: "number", value: record => record.answer?.duration_ms,
      cell: record => record.answer ? record.answer.duration_ms + " ms" : null },
  ];

  return {
    session: (productID, workspaceID) => place(productID, workspaceID).session,
    // add keeps a request that was answered or refused, the newest first.
    add(record) {
      const { past } = place(record.productID, record.workspaceID);
      past.unshift(record);
      past.length = Math.min(past.length, kept);
      notify();
    },
    count: (productID, workspaceID) => place(productID, workspaceID).past.length,
    // wanted hands over, once, the request a list asked to have shown again.
    wanted(productID, assetID) {
      if (!wanted || wanted.productID !== productID || wanted.assetID !== assetID) return null;
      const record = wanted;
      wanted = null;
      return record;
    },
    // view is the list of a workspace, of one API where one is named, which
    // follows what is sent until signal aborts.
    view(productID, workspaceID, { assetID = "", signal } = {}) {
      const box = node("div", "", "request-history");
      const forget = button("清空", "small");
      const list = node("div");
      box.append(list, forget, node("p",
        "只保存在当前页面里，每个工作区最多 " + kept + " 条，不含凭据。刷新页面后清空。", "hint"));
      let table;
      const draw = () => {
        const records = place(productID, workspaceID).past.filter(record => !assetID || record.assetID === assetID);
        forget.hidden = !records.length;
        table?.setRows(records);
      };
      forget.onclick = () => {
        const { past } = place(productID, workspaceID);
        for (let index = past.length - 1; index >= 0; index--) {
          if (!assetID || past[index].assetID === assetID) past.splice(index, 1);
        }
        notify();
      };
      // The table is loaded when a list is first shown.
      import("./table.js").then(({ dataTable }) => {
        table = dataTable({
          id: "requests", caption: "已发送的调试请求", columns, rowId: numberOf,
          empty: { text: "还没有发送过调试请求。在「契约」里打开一个接口的「试调」，发送后会记在这里。" },
        });
        list.append(table.element);
        draw();
      }, () => list.append(node("p", "请求列表没有加载出来，刷新页面再试。", "notice error")));
      listeners.add(draw);
      signal?.addEventListener("abort", () => listeners.delete(draw), { once: true });
      draw();
      return box;
    },
  };
}
