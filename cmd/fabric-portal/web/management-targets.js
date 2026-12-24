// The audiences a product documents for and the publication targets bound to
// them, in one table. Loaded with the settings.
import { targetName } from "./board-model.js";
import { filterBar, filterField, onText, replaceRoute } from "./filters.js";
import { formField, httpsInvalid, httpsPattern, panelForm, selectControl, textControl } from "./management-fields.js";
import { readTableQuery, writeTableQuery } from "./table-model.js";
import { dataTable, idText } from "./table.js";
import { term } from "./popover.js";
import { api, badge, button, confirmChange, facts, list, node, productPath, segment, timestamp } from "./workbench.js";

const audiences = { internal: "内部", partner: "伙伴", public: "公开" };
const environments = { sandbox: "沙箱", production: "生产" };
const states = { active: "启用", removed: "已停用" };
const scopeLabel = item => audiences[item.audience] + " / " + environments[item.environment];
const portalPattern = "[a-z0-9][a-z0-9\\-]{0,62}";
const opens = { sort: [{ id: "audience", desc: false }], size: 25 };

const docsControl = (value = "") => {
  const control = textControl(2048, { type: "url", value, required: false, pattern: httpsPattern });
  control.placeholder = "https://";
  return control;
};
const docsField = (control, id) => formField("文档入口（可选）", control, id, {
  note: "这类读者进入文档的网址。", invalid: httpsInvalid,
});

export function audiencesPage({ context, product, productName, signal }) {
  const base = productPath(product);
  const audiencePath = base + "/audience-configs";
  const targetPath = base + "/publication-targets";
  const element = node("div", "", "set-page");
  const add = button("添加受众", "primary", "plus");
  add.dataset.f = "audience-new";
  const refresh = button("", "ib", "refresh");
  refresh.setAttribute("aria-label", "重新读取受众和发布目标");
  refresh.title = "重新读取";
  refresh.dataset.f = "audiences-refresh";

  let rows = [];
  let filters = { q: "", env: "", state: "" };
  let pending;

  const search = node("input");
  search.type = "search";
  search.placeholder = "按门户键或网址查找";
  search.setAttribute("aria-label", "查找受众和发布目标");
  search.dataset.f = "audiences-search";
  const setSearch = onText(search, value => apply({ q: value }));
  search.addEventListener("search", () => {
    if (search.value) return;
    setSearch("");
    apply({ q: "" });
  });
  const choice = (words, name, label) => {
    const select = node("select");
    select.add(new Option("全部", ""));
    for (const [value, text] of Object.entries(words)) select.add(new Option(text, value));
    select.dataset.f = "audiences-" + name;
    select.onchange = () => apply({ [name]: select.value });
    return { select, field: filterField(label, select) };
  };
  const env = choice(environments, "env", "环境");
  const state = choice(states, "state", "状态");

  const clear = () => apply({ q: "", env: "", state: "" });

  function apply(change) {
    filters = { ...filters, ...change };
    table.setState({ page: 0 });
    draw();
    remember();
  }

  function rowButton(label, key, name, run) {
    const control = button(label, "small ghost");
    control.setAttribute("aria-label", label + " " + name);
    control.dataset.f = key;
    control.onclick = () => run(control);
    return control;
  }

  const table = dataTable({
    id: "audiences", caption: "受众和发布目标", page: { size: opens.size, noun: "项" }, sort: opens.sort, stack: "40rem",
    rowId: row => row.id,
    empty: () => filters.q || filters.env || filters.state
      ? { text: "没有符合条件的受众。", action: { label: "清除筛选", run: clear } }
      : { text: "还没有受众。添加受众后可登记发布目标。", action: { label: "添加受众", run: () => add.click() } },
    onChange: (current, what) => what !== "columns" && remember(),
    columns: [
      { id: "audience", header: "受众", sort: "text", rowHeader: true, card: "head", className: "dt-nowrap",
        value: row => Object.keys(audiences).indexOf(row.audience) + " " + row.environment, cell: row => node("b", audiences[row.audience]) },
      { id: "environment", header: "环境", sort: "text", card: "head", className: "dt-nowrap",
        value: row => row.environment === "sandbox" ? "0" : "1", cell: row => environments[row.environment] },
      { id: "docs", header: "文档入口", cell: row => !row.config ? null
        : row.config.docs_url ? node("span", row.config.docs_url, "set-url") : node("span", "待设置", "mut") },
      { id: "targets", header: "发布目标", cell: row => {
        if (!row.targets.length) return node("span", "未登记", "mut");
        const box = node("div", "", "set-keys");
        for (const target of row.targets) {
          const open = button(target.portal_key, "row-link");
          open.title = targetName(target) + "，查看详情";
          open.setAttribute("aria-label", "查看发布目标 " + target.portal_key + "（" + scopeLabel(row) + "）");
          open.dataset.f = "target-" + target.publication_target_id;
          open.onclick = () => showTarget(target, row);
          box.append(open);
        }
        return box;
      } },
      { id: "state", header: "状态", sort: "text", className: "dt-nowrap", value: row => row.config ? "0" : "1",
        cell: row => row.config ? node("span", states.active, "mut") : badge("RETIRED", states.removed) },
      { id: "acts", header: node("span", "操作", "visually-hidden"), label: "操作", className: "set-row-acts", cell: row => {
        if (!row.config) return node("span", "", "set-none");
        const name = scopeLabel(row);
        const box = node("div", "", "set-acts");
        box.append(
          rowButton("编辑入口", "audience-edit-" + row.id, name, () => editAudience(row)),
          rowButton("登记目标", "audience-target-" + row.id, name, () => registerTarget(row)),
          rowButton("停用", "audience-remove-" + row.id, name, control => remove(row, control)),
        );
        return box;
      } },
    ],
  });
  const fault = node("p", "", "notice error");
  fault.setAttribute("role", "alert");
  fault.hidden = true;
  const bar = filterBar({ label: "筛选受众和发布目标", search, filters: [env.field, state.field], tools: [refresh, term("受众", "受众是什么")], clear });
  element.append(fault, bar.element, table.element);

  function say(words = "") {
    fault.textContent = words;
    fault.hidden = !words;
  }

  function draw() {
    const wanted = filters.q.trim().toLowerCase();
    bar.update(Object.values(filters).filter(Boolean).length);
    table.setRows(rows.filter(row =>
      (!filters.env || row.environment === filters.env) &&
      (!filters.state || filters.state === (row.config ? "active" : "removed")) &&
      (!wanted || [scopeLabel(row), row.config?.docs_url || "", ...row.targets.map(target => target.portal_key)]
        .some(text => text.toLowerCase().includes(wanted)))));
  }

  function remember() {
    replaceRoute(["settings", "audiences", product], { ...filters, ...writeTableQuery(table.state(), opens) });
  }

  async function load() {
    pending?.abort();
    pending = new AbortController();
    const current = AbortSignal.any([pending.signal, signal]);
    say();
    table.loading(true);
    try {
      const [configs, targets] = await Promise.all([list(audiencePath, current), list(targetPath, current)]);
      if (current.aborted) return;
      const made = new Map(configs.map(config => [config.audience_config_id,
        { id: config.audience_config_id, config, audience: config.audience, environment: config.environment, targets: [] }]));
      // A target whose audience configuration is no longer listed serves
      // nothing.
      for (const target of targets) {
        const id = target.audience_config_id;
        if (!made.has(id)) made.set(id, { id, audience: target.audience, environment: target.environment, targets: [] });
        made.get(id).targets.push(target);
      }
      rows = [...made.values()];
      draw();
    } catch (error) {
      if (!current.aborted) table.error("没有读到受众和发布目标。" + error.message, load);
    }
  }

  // --- in the side panel ----------------------------------------------------------

  function showTarget(target, row) {
    const handle = context.openPanel({ title: targetName(target), subtitle: "发布目标", key: "settings:target" });
    const body = node("div");
    handle.body.append(body);
    const current = AbortSignal.any([handle.signal, signal]);
    async function read() {
      const wait = node("p", "正在读取…", "loading");
      wait.setAttribute("role", "status");
      body.replaceChildren(wait);
      try {
        const found = await api(targetPath + "/" + segment(target.publication_target_id), { signal: current });
        if (current.aborted) return;
        body.replaceChildren(facts([
          ["门户键", found.portal_key], ["受众与环境", scopeLabel(found) + (row.config ? "" : "，受众已停用")],
          ["阻断代数", String(found.block_generation)], ["登记时间", timestamp(found.created_at)],
          ["目标 ID", idText(found.publication_target_id)], ["受众配置 ID", idText(found.audience_config_id)],
        ], "facts compact"));
      } catch (error) {
        if (current.aborted) return;
        const retry = button("重试", "small", "refresh");
        retry.onclick = read;
        body.replaceChildren(node("p", error.message, "notice error"), retry);
      }
    }
    read();
  }

  function addAudience() {
    const audience = selectControl(audiences, "请选择");
    const environment = selectControl(environments, "请选择");
    const docs = docsControl();
    panelForm(context, {
      title: "添加受众", subtitle: productName, key: "settings:audience", submit: "添加受众", signal,
      fields: [formField("受众", audience, "audience-kind"), formField("环境", environment, "audience-environment"),
        docsField(docs, "audience-docs")],
      async save() {
        const data = { audience: audience.value, environment: environment.value };
        if (docs.value.trim()) data.docs_url = docs.value.trim();
        const registered = await api(audiencePath, { data, signal });
        if (signal.aborted) return "";
        await load();
        return "已添加 " + scopeLabel(registered) + "。";
      },
    });
  }

  // The configuration is read when the panel opens: its ETag is what the
  // change is made against.
  async function editAudience(row) {
    const name = scopeLabel(row);
    const path = audiencePath + "/" + segment(row.id);
    const docs = docsControl();
    docs.disabled = true;
    let held;
    const form = panelForm(context, {
      title: "编辑文档入口", subtitle: name, key: "settings:audience", submit: "保存入口", signal,
      fields: [docsField(docs, "audience-docs"), facts([["受众配置 ID", idText(row.id)]], "set-facts set-technical")],
      async save() {
        const data = docs.value.trim() ? { docs_url: docs.value.trim() } : {};
        try {
          await api(path, { method: "PUT", data, ifMatch: held.etag, signal });
        } catch (error) {
          if (error.status !== 412) throw error;
          held = await api(path, { signal, withStatus: true });
          throw new Error("别人刚改过这个受众。现在的文档入口是：" + (held.body.docs_url || "未设置") +
            "。你填的内容还在，核对后再点保存。" + error.message);
        }
        if (signal.aborted) return "";
        await load();
        return "已更新 " + name + " 的文档入口。";
      },
    });
    form.submit.disabled = true;
    const current = AbortSignal.any([form.handle.signal, signal]);
    try {
      held = await api(path, { signal: current, withStatus: true });
      if (current.aborted) return;
      docs.value = held.body.docs_url || "";
      docs.disabled = form.submit.disabled = false;
      docs.focus();
    } catch (error) {
      if (current.aborted) return;
      form.failure.textContent = error.message;
      form.failure.hidden = false;
    }
  }

  function registerTarget(row) {
    const binding = selectControl(Object.fromEntries(rows.filter(item => item.config).map(item => [item.id, scopeLabel(item)])));
    binding.value = row.id;
    const key = textControl(63, { pattern: portalPattern });
    panelForm(context, {
      title: "登记发布目标", subtitle: productName, key: "settings:target", submit: "登记发布目标", signal,
      fields: [
        formField("受众配置", binding, "target-audience"),
        formField("门户键", key, "target-portal", {
          note: "接收发布内容的门户的标识：小写字母、数字和短横线。", invalid: "只能用小写字母、数字和短横线，不能以短横线开头",
        }),
      ],
      async save() {
        const answer = await api(targetPath, {
          data: { audience_config_id: binding.value, portal_key: key.value }, signal, withStatus: true,
        });
        if (signal.aborted) return "";
        await load();
        return answer.status === 201 ? "已登记 " + answer.body.portal_key + "。" : "此发布目标已登记。";
      },
    });
  }

  async function remove(row, control) {
    const name = scopeLabel(row);
    say();
    control.disabled = true;
    try {
      if (!(await confirmChange("停用受众配置", [["产品", productName], ["受众与环境", name]], "确认停用", signal,
        "此配置下的发布目标将停止提供契约。"))) return;
      await api(audiencePath + "/" + segment(row.id), { method: "DELETE", signal });
      if (signal.aborted) return;
      await load();
      context.toast("已停用 " + name + "。");
      context.announce("已停用 " + name + "。");
      (element.querySelector("[data-f=\"audiences-refresh\"]"))?.focus({ preventScroll: true });
    } catch (error) {
      if (!signal.aborted) say(name + "：" + error.message);
    } finally {
      control.disabled = false;
    }
  }

  add.onclick = addAudience;
  refresh.onclick = load;

  let started = false;
  return {
    element,
    actions: [add],
    start(named = {}) {
      filters = {
        q: named.q || "", env: Object.hasOwn(environments, named.env || "") ? named.env : "",
        state: Object.hasOwn(states, named.state || "") ? named.state : "",
      };
      setSearch(filters.q);
      env.select.value = filters.env;
      state.select.value = filters.state;
      table.setState(readTableQuery(named, opens));
      if (!started) {
        started = true;
        bar.update(Object.values(filters).filter(Boolean).length);
        load();
      } else draw();
      remember();
    },
  };
}
