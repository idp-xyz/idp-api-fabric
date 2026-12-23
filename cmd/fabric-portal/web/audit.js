// The audit records of one product, for an auditor of it: newest first,
// grouped by day, filtered and paged by the server. A record is shown as the
// trail holds it: the actor is not masked (CR-0002), and nothing here changes
// one. Loaded when first asked for.
import {
  actionGroups, actionWords, filterCount, outcomeWords, patterns, readFilters, requestParams, resourceWords,
  writeFilters,
} from "./audit-model.js";
import { clockText, dayHeading, dayKey } from "./date-model.js";
import { dateRange } from "./date-range.js";
import { filterBar, filterField, onText, replaceRoute } from "./filters.js";
import { findPerson, fullName, personName } from "./person-model.js";
import { popover } from "./popover.js";
import { cursorPages, readTableQuery } from "./table-model.js";
import { dataTable, idText } from "./table.js";
import { announce } from "./ui.js";
import { badge, button, field, node, page, productPath, timeText } from "./workbench.js";

const sizes = [25, 50, 100];
const otherAction = "*";

function textBox(maxLength, placeholder) {
  const input = node("input");
  input.maxLength = maxLength;
  input.autocomplete = "off";
  input.spellcheck = false;
  input.placeholder = placeholder;
  return input;
}

const stacked = (...children) => {
  const box = node("div", "", "dt-stacked");
  box.append(...children.filter(Boolean));
  return box;
};

// auditPanel returns { element, start(query) }: query is what the address
// says of filters and page size. It reads nothing until it is started.
export function auditPanel({ product, signal }) {
  const element = node("div", "", "audit");
  let filters = readFilters({});
  let size = 50;
  let pages; // the pages of one search
  let shown = ""; // the address of the search on show
  let request;
  const issuers = new Set(); // of the records read so far
  const actors = new Map(); // likewise, by issuer and subject

  // --- the controls ---------------------------------------------------------

  const range = dateRange({ id: "audit-range", label: "时间", change: value => apply({ range: value }) });

  const action = node("select");
  action.add(new Option("全部", ""));
  for (const [words, actions] of actionGroups) {
    const group = node("optgroup");
    group.label = words;
    for (const [code, label] of Object.entries(actions)) group.append(new Option(label, code));
    action.append(group);
  }
  action.add(new Option("其他…", otherAction));
  const code = textBox(64, "如 release.prepare");
  code.setAttribute("aria-label", "操作代码");
  code.title = "操作代码，如 release.prepare";
  const setCode = onText(code, value => {
    if (!value || patterns.action.test(value)) apply({ action: value });
  });
  code.addEventListener("change", () => {
    const bad = code.value.trim() && !patterns.action.test(code.value.trim());
    if (bad) code.setAttribute("aria-invalid", "true");
    if (bad) announce("操作代码写成 release.prepare 这样");
  });
  code.addEventListener("input", () => code.removeAttribute("aria-invalid"));
  action.onchange = () => {
    code.hidden = action.value !== otherAction;
    if (action.value !== otherAction) apply({ action: action.value });
    else code.focus();
  };

  const outcome = node("select");
  outcome.add(new Option("全部", ""));
  for (const [value, words] of Object.entries(outcomeWords)) outcome.add(new Option(words, value));
  outcome.onchange = () => apply({ outcome: outcome.value });

  const actor = textBox(255, "短编号或「我」");
  const setActor = onText(actor, value => {
    const who = findPerson(value, [...actors.values()]);
    apply(who ? { actor: who.subject, issuer: who.issuer } : { actor: value });
  });
  // The whole issuer is in its title: the bar has room for the word alone.
  const issuerChip = button("限签发方", "filter-chip", "close");
  issuerChip.onclick = () => {
    actor.focus();
    apply({ issuer: "" });
  };

  const correlation = textBox(255, "请求编号");
  correlation.title = "错误提示末尾“请求”后面的编号";
  const setCorrelation = onText(correlation, value => apply({ correlation: value }));

  // What is asked less often is one press further.
  const moreControl = button("更多", "", "filter");
  moreControl.dataset.f = "audit-more";
  const more = popover(moreControl, { label: "更多筛选条件", className: "filters-more" });
  const issuer = textBox(255, "如 https://sso.example");
  const setIssuer = onText(issuer, value => apply({ issuer: value }));
  const type = node("select");
  type.add(new Option("全部", ""));
  for (const [value, words] of Object.entries(resourceWords)) type.add(new Option(words, value));
  type.onchange = () => apply({ type: type.value });
  const resource = textBox(36, "UUID");
  const resourceNote = node("p", "", "field-error");
  resourceNote.id = "audit-resource-note";
  resource.setAttribute("aria-describedby", resourceNote.id);
  const setResource = onText(resource, value => {
    if (!value || patterns.resourceID.test(value)) apply({ resource: value });
  });
  resource.addEventListener("change", () => {
    const bad = resource.value.trim() && !patterns.resourceID.test(resource.value.trim());
    if (bad) resource.setAttribute("aria-invalid", "true");
    resourceNote.textContent = bad ? "资源 ID 是 36 位的 UUID" : "";
  });
  resource.addEventListener("input", () => {
    resource.removeAttribute("aria-invalid");
    resourceNote.textContent = "";
  });
  const resourceField = field("资源 ID", resource, "audit-resource-id");
  resourceField.append(resourceNote);
  more.element.append(field("操作人的签发方", issuer, "audit-issuer"), field("资源类型", type, "audit-resource-type"),
    resourceField);
  const moreBox = node("div", "", "filter-popover");
  moreBox.append(moreControl, more.element);

  const actionField = filterField("操作", action);
  const actionBox = node("div", "", "filter-pair");
  actionBox.append(actionField, code);
  const actorBox = node("div", "", "filter-pair");
  actorBox.append(filterField("操作人", actor), issuerChip);

  const refresh = button("", "ib", "refresh");
  refresh.setAttribute("aria-label", "重新读取");
  refresh.title = "重新读取";
  refresh.dataset.f = "audit-refresh";
  refresh.onclick = () => search();

  // --- the table ------------------------------------------------------------

  const table = dataTable({
    id: "audit", caption: "审计记录", mode: "server", noun: "条", page: { size, sizes }, rowId: record => record.audit_id,
    empty: () => filterCount(filters)
      ? { text: "没有符合条件的审计记录。", action: { label: "清除筛选", run: clear } }
      : { text: "此产品还没有审计记录。" },
    group: record => {
      const at = new Date(record.recorded_at);
      return { key: dayKey(at), label: dayHeading(at) };
    },
    rowProps: (record, tr) => { tr.dataset.outcome = record.outcome; },
    onChange: (state, what) => {
      if (what === "columns") return;
      if (what === "size") {
        size = state.size;
        search(state.page);
      } else show(state.page);
    },
    columns: [
      // The rows are grouped by day, so a row says the time alone.
      { id: "at", header: "时间", className: "dt-nowrap", card: "head", cell: record =>
        timeText(record.recorded_at, clockText(record.recorded_at)) },
      { id: "actor", header: "操作人", cell: record => {
        const who = button(personName(record.actor, undefined, [...actors.values()]), "row-link");
        who.title = "只看此操作人的记录（" + fullName(record.actor) + "）";
        who.dataset.f = "audit-actor-" + record.audit_id;
        who.onclick = () => {
          apply({ actor: record.actor.subject, issuer: record.actor.issuer });
          actor.focus();
        };
        // The issuer is said only where there is more than one to tell apart.
        const from = issuers.size > 1 && node("small", record.actor.issuer, "dt-clip");
        if (from) from.title = record.actor.issuer;
        return stacked(who, from);
      } },
      { id: "action", header: "操作", card: "lead", className: "dt-nowrap", cell: record =>
        Object.hasOwn(actionWords, record.action) ? actionWords[record.action] : node("code", record.action) },
      // Success is the ordinary case and stays quiet.
      { id: "outcome", header: "结果", className: "dt-nowrap", card: "head", cell: record => record.outcome === "SUCCEEDED"
        ? node("span", outcomeWords.SUCCEEDED, "mut")
        : badge(record.outcome, outcomeWords[record.outcome] || record.outcome) },
      { id: "code", header: "操作代码", hideable: true, className: "dt-nowrap", cell: record => node("code", record.action, "mut") },
      { id: "rule", header: "规则", hideable: true, hidden: true, className: "dt-nowrap",
        cell: record => node("code", record.rule_id) },
      { id: "resource", header: "资源", cell: record => stacked(
        node("span", resourceWords[record.resource_type] || record.resource_type),
        record.resource_id && idText(record.resource_id)) },
      { id: "correlation", header: "关联 ID", hideable: true, cell: record => idText(record.correlation_id) },
    ],
  });

  const bar = filterBar({
    label: "筛选审计记录",
    filters: [range.element, actionBox, filterField("结果", outcome), actorBox, filterField("关联 ID", correlation), moreBox],
    tools: [table.columnsButton, refresh],
    clear,
  });
  element.append(bar.element, table.element);

  // --- reading --------------------------------------------------------------

  // sync shows the filters in the controls.
  function sync() {
    range.set(filters.range);
    const known = !filters.action || Object.hasOwn(actionWords, filters.action);
    // "其他…" stays chosen while its box is still empty.
    if (filters.action || action.value !== otherAction) {
      action.value = known ? filters.action : otherAction;
      setCode(known ? "" : filters.action);
    }
    code.hidden = action.value !== otherAction;
    outcome.value = filters.outcome;
    // With its issuer the actor is somebody, and called so; else it is what
    // was typed.
    const chosen = filters.actor && filters.issuer ? { issuer: filters.issuer, subject: filters.actor } : null;
    setActor(chosen ? personName(chosen, undefined, [...actors.values()]) : filters.actor);
    actor.title = chosen ? fullName(chosen) : "";
    setCorrelation(filters.correlation);
    setIssuer(filters.issuer);
    issuerChip.hidden = !filters.issuer;
    issuerChip.title = "限签发方 " + filters.issuer + "，点击清除";
    issuerChip.setAttribute("aria-label", issuerChip.title);
    if (filters.type && !Object.hasOwn(resourceWords, filters.type) && ![...type.options].some(item => item.value === filters.type)) {
      type.add(new Option(filters.type, filters.type));
    }
    type.value = filters.type;
    setResource(filters.resource);
    // The issuer has its own chip.
    const extra = [filters.type, filters.resource].filter(Boolean).length;
    moreControl.querySelector("span").textContent = extra ? "更多（" + extra + "）" : "更多";
    bar.update(filterCount(filters));
  }

  const query = () => ({ ...writeFilters(filters), size: size === 50 ? "" : String(size) });

  function apply(change) {
    const next = { ...filters, ...change };
    if (JSON.stringify(next) === JSON.stringify(filters)) return;
    filters = next;
    search();
  }

  function clear() {
    action.value = "";
    filters = readFilters({});
    search();
  }

  // search reads anew: page tokens belong to the filters and the page size
  // they were issued for, and a relative time range is taken from now.
  function search(index = 0) {
    sync();
    replaceRoute(["settings", "audit", product], query());
    shown = JSON.stringify(query());
    const params = requestParams(filters);
    pages = cursorPages((token, limit, current) =>
      page(productPath(product) + "/audit-records?" + params, limit, token, current), size);
    table.setState({ page: 0 });
    show(index);
  }

  async function show(index) {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const current = AbortSignal.any([controller.signal, signal]);
    const asked = pages;
    table.loading(true);
    try {
      const result = await asked.read(index, current);
      if (current.aborted) return;
      for (const record of result.items) {
        issuers.add(record.actor.issuer);
        actors.set(record.actor.issuer + "\n" + record.actor.subject, record.actor);
      }
      table.setRows(result.items);
      table.setPage(result);
      announce(result.items.length ? "本页 " + result.items.length + " 条审计记录" : "没有符合条件的审计记录");
    } catch (error) {
      if (current.aborted) return;
      const hint = error.status === 400 || error.status === 422 ? "请检查筛选条件。" : "";
      table.error(hint + error.message, () => show(index));
    }
  }

  return {
    element,
    start(named = {}) {
      const wanted = readFilters(named);
      const wantedSize = readTableQuery(named, { size: 50 }, sizes).size;
      const address = JSON.stringify({ ...writeFilters(wanted), size: wantedSize === 50 ? "" : String(wantedSize) });
      if (pages && address === shown) {
        replaceRoute(["settings", "audit", product], query());
        return;
      }
      filters = wanted;
      size = wantedSize;
      action.value = "";
      table.setState({ size });
      search();
    },
  };
}
