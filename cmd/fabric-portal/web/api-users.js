// The "使用方" of one API: who uses it in which environment. Who decides reads
// all and acts on them; others read their own.
import { environmentName } from "./board-model.js";
import { filterBar, filterField } from "./filters.js";
import { dataTable } from "./table.js";
import { requestPanel, consumerCell, grantActions, grantBadge, grantWords, ownerCell } from "./usage-parts.js";
import { changedAt, grantStatusWords, statusRank } from "./usage-model.js";
import { assetPath, button, node, page, timeText } from "./workbench.js";

export function usersTab(context, asset) {
  const element = node("div", "", "api-users");
  const path = assetPath(asset.product_id, asset.api_asset_id) + "/access-grants";
  let may = {};
  let rows = [];
  let request;

  const head = node("div", "", "tab-head");
  const words = node("p", "", "mut");
  const ask = button("申请接入", "go", "link");
  ask.dataset.f = "users-request";
  ask.onclick = () => requestPanel(context, { asset });
  const record = button("登记已经在用的", "", "plus");
  record.dataset.f = "users-record";
  record.onclick = () => requestPanel(context, { asset, existing: true });
  head.append(words, record, ask);

  const status = node("select");
  status.dataset.f = "users-status";
  status.add(new Option("全部", ""));
  for (const [value, text] of Object.entries(grantStatusWords)) status.add(new Option(text, value));
  status.onchange = draw;
  const table = dataTable({
    id: "api-users", caption: "这个 API 的使用方", rowId: grant => grant.grant_id, sort: [{ id: "status", desc: false }], stack: "64rem",
    page: { sizes: [25, 50, 100] },
    empty: () => status.value ? { text: "没有这个状态的记录。" }
      : { text: may.may_decide ? "还没有使用方。已经在调用的，点「登记已经在用的」记下来。" : "你还没有使用方接入这个 API。点「申请接入」。" },
    columns: [
      { id: "consumer", header: "使用方", className: "fit", sort: "text", value: grant => grant.consumer.name, rowHeader: true, card: "lead",
        cell: grant => consumerCell(grant.consumer) },
      { id: "environment", header: "环境", className: "fit", sort: "text", card: "head", cell: grant => environmentName(grant.environment) },
      { id: "status", header: "状态", className: "fit", sort: "number", value: grant => statusRank(grant.status), card: "head",
        cell: grant => grantBadge(grant.status) },
      { id: "at", header: "更新于", className: "fit dt-nowrap", sort: "time", firstSort: "desc", value: changedAt,
        cell: grant => timeText(changedAt(grant)) },
      { id: "actions", header: "操作", className: "fit actions", cell: grant => grantActions(context, grant) },
      { id: "owner", header: "负责人 · 联系方式", className: "fit", cell: grant => ownerCell(grant.consumer) },
      { id: "purpose", header: "用途", className: "words", cell: grant => grant.purpose },
      { id: "words", header: "说明", className: "words rest", cell: grant => grantWords(grant) || "—" },
    ],
  });
  const bar = filterBar({
    label: "筛选使用方", filters: [filterField("状态", status)], clear: () => {
      status.value = "";
      draw();
    },
  });
  element.append(head, bar.element, table.element);

  function draw() {
    table.setRows(rows.filter(grant => !status.value || grant.status === status.value));
    bar.update(status.value ? 1 : 0);
  }

  async function load() {
    request?.abort();
    request = new AbortController();
    const signal = AbortSignal.any([request.signal, context.signal]);
    if (!rows.length) table.loading(true);
    try {
      const items = [];
      let token;
      let first;
      do {
        const answer = await page(path, 100, token, signal);
        first ||= answer;
        items.push(...answer.items);
        token = answer.next_page_token;
      } while (token);
      if (signal.aborted) return;
      may = first;
      rows = items;
      words.textContent = may.may_decide ? "这里列出全部使用方。" : "这里只列出你自己的使用方。";
      ask.hidden = !may.may_request;
      record.hidden = !may.may_decide || !may.may_request;
      draw();
    } catch (error) {
      if (!signal.aborted) table.error(error.message, load);
    }
  }

  ask.hidden = record.hidden = true;
  load();
  return { element, reload: load };
}
