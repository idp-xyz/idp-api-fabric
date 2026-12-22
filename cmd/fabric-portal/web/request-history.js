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

  function table(records) {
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
    for (const record of records) {
      const outcome = record.answer ? String(record.answer.status) : "失败";
      const code = node("span", outcome, "debug-status");
      code.dataset.class = record.answer ? outcome[0] : "5";
      const result = node("div", "", "request-outcome");
      result.append(code);
      if (record.failure) result.append(node("small", record.failure, "muted"));
      const open = button("", "row-link");
      open.append(methodTag(record.method), node("span", record.name));
      open.setAttribute("aria-label", "查看 " + clock.format(record.at) + " 的 " + record.method + " " + record.name);
      open.onclick = () => recall(record);
      const operation = node("div", "", "request-operation");
      operation.append(open, node("small", record.path, "muted"));
      const row = node("tr");
      for (const value of [clock.format(record.at), result, operation, record.assetName, record.target,
        record.answer ? record.answer.duration_ms + " ms" : null]) {
        const cell = node("td");
        cell.append(value ?? "—");
        row.append(cell);
      }
      body.append(row);
    }
    data.append(header, body);
    const wrap = node("div", "", "table-wrap");
    wrap.tabIndex = 0;
    wrap.setAttribute("role", "group");
    wrap.setAttribute("aria-label", "已发送的调试请求表");
    wrap.append(data);
    return wrap;
  }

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
      const draw = () => {
        const records = place(productID, workspaceID).past.filter(record => !assetID || record.assetID === assetID);
        forget.hidden = !records.length;
        list.replaceChildren(records.length ? table(records)
          : node("p", "还没有发送过调试请求。在「契约」里打开一个接口的「试调」，发送后会记在这里。", "empty"));
      };
      forget.onclick = () => {
        const { past } = place(productID, workspaceID);
        for (let index = past.length - 1; index >= 0; index--) {
          if (!assetID || past[index].assetID === assetID) past.splice(index, 1);
        }
        notify();
      };
      listeners.add(draw);
      signal?.addEventListener("abort", () => listeners.delete(draw), { once: true });
      draw();
      return box;
    },
  };
}
