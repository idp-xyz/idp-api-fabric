// The settings of a product: what it is and its brand, its workspaces, and
// registering a new product. Loaded when first shown. Each page is
// { element, actions, start(query) }; actions go in the title bar.
import { dateText } from "./date-model.js";
import { filterBar, onText, replaceRoute } from "./filters.js";
import {
  formField, httpsInvalid, httpsPattern, keyInvalid, keyNote, keyPattern, panelForm, personFields, saveForm, textControl,
} from "./management-fields.js";
import { isMe } from "./person-model.js";
import { readTableQuery, writeTableQuery } from "./table-model.js";
import { dataTable, idText } from "./table.js";
import { api, button, facts, list, node, productPath, segment, timestamp, timeText } from "./workbench.js";

function card(title, ...children) {
  const box = node("section", "", "set-card");
  box.append(node("h3", title), ...children);
  return box;
}

function failure(words, retry) {
  const line = node("p", "", "notice error");
  line.setAttribute("role", "alert");
  const again = button("重试", "small", "refresh");
  again.onclick = retry;
  line.append(node("span", words + " "), again);
  return line;
}

function swatch(value) {
  const box = node("span", "", "swatch");
  box.setAttribute("aria-hidden", "true");
  if (/^#[0-9a-fA-F]{6}$/.test(value)) box.style.backgroundColor = value;
  else box.classList.add("empty-swatch");
  return box;
}

const colorWords = value => {
  if (!value) return "未设置";
  const box = node("span", "", "color-words");
  box.append(swatch(value), node("code", value));
  return box;
};

// --- the product ---------------------------------------------------------------

export function productPage({ context, product, owner, signal }) {
  const root = productPath(product);
  const element = node("div", "", "set-page set-narrow");
  const refresh = button("", "ib", "refresh");
  refresh.setAttribute("aria-label", "重新读取产品");
  refresh.title = "重新读取";
  refresh.dataset.f = "product-refresh";
  const info = node("div");
  const brandBox = node("div");
  const link = node("a", "管理成员和角色");
  link.href = "#people/" + segment(product);
  const linkLine = node("p", "", "set-more");
  linkLine.append(link);
  const basics = card("基本信息", info, linkLine);
  const brandCard = card("品牌", node("p", "开发者看到的产品名称、标志和颜色。", "mut"), brandBox);
  const state = node("div");
  element.append(state, basics, brandCard);
  basics.hidden = brandCard.hidden = true;

  let current; // {body, etag}
  let brand; // the form of the brand, once drawn
  let reading = 0;

  function show({ body: item }) {
    basics.hidden = brandCard.hidden = false;
    const id = item.product_id;
    info.replaceChildren(facts([
      ["产品名称", item.display_name], ["产品键", node("code", item.product_key)],
      ["状态", item.status === "ACTIVE" ? "启用" : "暂停"], ["组织", item.owner_organization.organization],
      ["身份提供方", item.owner_organization.identity_provider], ["产品 ID", idText(id)],
      ["创建时间", timestamp(item.created_at)],
    ], "set-facts"));
  }

  function showBrand(item) {
    brandBox.replaceChildren(facts([
      ["品牌名称", item.name], ["标志网址", item.logo_url || "未设置"], ["品牌色", colorWords(item.primary_color)],
    ], "set-facts"));
  }

  // The form keeps what was typed while the product is read again: kept is
  // what the server holds, and what differs from it is not saved yet.
  function brandForm() {
    const name = textControl(120);
    const logo = textControl(2048, { type: "url", required: false, pattern: httpsPattern });
    const color = textControl(7, { required: false, pattern: "#[0-9a-fA-F]{6}" });
    color.placeholder = "如 #17624f";
    logo.placeholder = "https://";
    const controls = [name, logo, color];
    const colorField = formField("品牌色（可选）", color, "brand-color", { note: "井号加 6 位十六进制。", invalid: "写成 #17624f 这样" });
    const wrap = node("div", "", "color-input");
    let chip = swatch("");
    color.before(wrap);
    wrap.append(chip, color);
    let kept = ["", "", ""];
    const changed = node("p", "", "set-dirty");
    changed.setAttribute("role", "status");
    const undo = button("撤销改动", "ghost");
    const made = saveForm({
      submit: "保存品牌", signal,
      fields: [
        formField("品牌名称", name, "brand-name"),
        formField("标志网址（可选）", logo, "brand-logo", { invalid: httpsInvalid }),
        colorField,
      ],
      async save() {
        const data = { name: name.value.trim() };
        if (logo.value.trim()) data.logo_url = logo.value.trim();
        if (color.value.trim()) data.primary_color = color.value.trim();
        try {
          current = await api(root + "/brand", { method: "PUT", data, ifMatch: current.etag, signal, withStatus: true });
        } catch (error) {
          if (error.status !== 412) throw error;
          await load();
          const now = current.body.brand;
          throw new Error("别人刚改过品牌。现在生效的是：名称「" + now.name + "」，标志 " + (now.logo_url || "未设置") +
            "，颜色 " + (now.primary_color || "未设置") + "。你填的内容还在，核对后再点保存。" + error.message);
        }
        if (signal.aborted) return;
        show(current);
        take(current.body.brand, true);
        context.toast("已保存品牌。");
        context.announce("已保存品牌。");
      },
    });
    const dirty = () => controls.some((control, index) => control.value.trim() !== kept[index]);
    function sync() {
      const next = swatch(color.value.trim());
      chip.replaceWith(next);
      chip = next;
      const unsaved = dirty();
      made.submit.disabled = !unsaved;
      undo.hidden = !unsaved;
      changed.textContent = unsaved ? "有未保存的改动" : "";
    }
    // take puts what the server holds in the boxes; a box being edited keeps
    // its words unless reset.
    function take(item, reset = false) {
      const next = [item.name, item.logo_url || "", item.primary_color || ""];
      controls.forEach((control, index) => {
        if (reset || control.value.trim() === kept[index]) control.value = next[index];
      });
      kept = next;
      sync();
    }
    undo.onclick = () => {
      controls.forEach((control, index) => { control.value = kept[index]; });
      made.failure.hidden = true;
      made.inputs.querySelectorAll(".field-error").forEach(item => { item.textContent = ""; });
      controls.forEach(control => control.removeAttribute("aria-invalid"));
      sync();
      name.focus();
    };
    made.form.addEventListener("input", sync);
    // saveForm enables the button again when a save ends.
    made.form.addEventListener("submit", () => setTimeout(function after() {
      if (made.form.getAttribute("aria-busy")) setTimeout(after, 100);
      else sync();
    }));
    const row = node("div", "", "set-submit");
    row.append(made.submit, undo, changed);
    made.form.append(row);
    brandBox.replaceChildren(made.form);
    return { take };
  }

  async function load() {
    const ticket = ++reading;
    refresh.disabled = true;
    if (!current) {
      const wait = node("p", "正在读取产品…", "loading");
      wait.setAttribute("role", "status");
      state.replaceChildren(wait);
    }
    try {
      const result = await api(root, { withStatus: true, signal });
      if (signal.aborted || ticket !== reading) return;
      current = result;
      state.replaceChildren();
      show(result);
      if (!owner) showBrand(result.body.brand);
      else (brand ||= brandForm()).take(result.body.brand);
    } catch (error) {
      if (!signal.aborted && ticket === reading) state.replaceChildren(failure(error.message, load));
    } finally {
      if (!signal.aborted && ticket === reading) refresh.disabled = false;
    }
  }

  refresh.onclick = load;
  let started = false;
  return {
    element,
    actions: [refresh],
    start() {
      if (started) return;
      started = true;
      load();
    },
  };
}

// --- the workspaces --------------------------------------------------------------

const opens = { sort: [{ id: "name", desc: false }], size: 25 };

export function workspacesPage({ context, product, signal, onCreated }) {
  const base = productPath(product);
  const element = node("div", "", "set-page");
  const create = button("新建工作区", "primary", "plus");
  create.dataset.f = "workspace-new";
  const refresh = button("", "ib", "refresh");
  refresh.setAttribute("aria-label", "重新读取工作区");
  refresh.title = "重新读取";
  refresh.dataset.f = "workspaces-refresh";

  let items = [];
  let counts; // workspace id → APIs in it, once the board was read
  let query = "";

  const search = node("input");
  search.type = "search";
  search.placeholder = "按名称或键查找";
  search.setAttribute("aria-label", "查找工作区");
  search.dataset.f = "workspaces-search";
  const set = onText(search, value => {
    query = value;
    table.setState({ page: 0 });
    draw();
    remember();
  });
  search.addEventListener("search", () => {
    if (search.value) return;
    set("");
    query = "";
    draw();
    remember();
  });

  function clear() {
    set("");
    query = "";
    table.setState({ page: 0 });
    draw();
    remember();
  }

  const table = dataTable({
    id: "workspaces", caption: "工作区", page: { size: opens.size, noun: "个" }, sort: opens.sort, stack: "40rem",
    rowId: row => row.workspace_id,
    empty: () => query ? { text: "没有符合的工作区。", action: { label: "清除筛选", run: clear } }
      : { text: "此产品还没有工作区。", action: { label: "新建工作区", run: () => create.click() } },
    onChange: (state, what) => what !== "columns" && remember(),
    columns: [
      { id: "name", header: "名称", sort: "text", value: row => row.display_name, rowHeader: true, card: "head",
        cell: row => node("b", row.display_name) },
      { id: "key", header: "键", sort: "text", value: row => row.workspace_key, cell: row => node("code", row.workspace_key) },
      { id: "apis", header: "API 数", sort: "number", firstSort: "desc", className: "dt-number", value: row => counts?.get(row.workspace_id),
        cell: row => counts ? String(counts.get(row.workspace_id)) : null },
      { id: "created", header: "创建时间", sort: "time", firstSort: "desc", className: "dt-nowrap", value: row => row.created_at,
        cell: row => timeText(row.created_at, dateText(row.created_at)) },
      { id: "open", header: node("span", "操作", "visually-hidden"), label: "操作", card: "head", className: "set-row-acts",
        cell: row => {
          const link = node("a", "成员和权限", "row-action");
          link.href = "#people/" + segment(product) + "/" + segment(row.workspace_id);
          link.setAttribute("aria-label", row.display_name + " 的成员和权限");
          link.dataset.f = "workspace-" + row.workspace_id;
          return link;
        } },
    ],
  });

  const bar = filterBar({ label: "查找工作区", search, tools: [refresh], clear });
  element.append(bar.element, table.element);

  function draw() {
    const wanted = query.trim().toLowerCase();
    bar.update(query ? 1 : 0);
    table.setRows(items.filter(item => item.display_name.toLowerCase().includes(wanted) || item.workspace_key.includes(wanted)));
  }

  function remember() {
    replaceRoute(["settings", "workspaces", product], { q: query, ...writeTableQuery(table.state(), opens) });
  }

  // The APIs of each workspace are in the release board, which one read holds.
  async function countAssets(again) {
    try {
      if (again || !context.board.product(product)?.read) await context.board.refresh(product);
    } catch { /* the column stays empty */ }
    const board = context.board.product(product);
    if (signal.aborted || board?.status !== "ready") return;
    counts = new Map(items.map(item => [item.workspace_id, 0]));
    for (const { asset } of board.items) counts.set(asset.workspace_id, (counts.get(asset.workspace_id) || 0) + 1);
    table.refresh();
    table.setRows([...items]);
    draw();
  }

  async function load(again = false) {
    table.loading(true);
    try {
      const read = await list(base + "/workspaces", signal);
      if (signal.aborted) return;
      items = read;
      draw();
      countAssets(again);
    } catch (error) {
      if (!signal.aborted) table.error("没有读到工作区。" + error.message, () => load());
    }
  }

  create.onclick = () => {
    const name = textControl(120);
    const key = textControl(63, { pattern: keyPattern });
    const form = panelForm(context, {
      title: "新建工作区", key: "settings:workspace", submit: "创建工作区", signal,
      fields: [
        formField("工作区名称", name, "workspace-name"),
        formField("工作区键", key, "workspace-key", { note: keyNote, invalid: keyInvalid }),
      ],
      codes: { WORKSPACE_KEY_TAKEN: key },
      async save() {
        const made = await api(base + "/workspaces", { signal, data: { workspace_key: key.value, display_name: name.value.trim() } });
        if (signal.aborted) return "";
        await onCreated(made);
        await load(true);
        // The panel goes back to the button that opened it.
        if (!form.handle.signal.aborted) form.handle.close();
        return "已创建 " + made.display_name + "。";
      },
    });
  };
  refresh.onclick = () => load(true);

  let started = false;
  return {
    element,
    actions: [create],
    start(named = {}) {
      query = named.q || "";
      set(query);
      table.setState(readTableQuery(named, opens));
      if (!started) {
        started = true;
        bar.update(query ? 1 : 0);
        load();
      } else draw();
      remember();
    },
  };
}

// --- registering a product -------------------------------------------------------

export function registrationPage({ context, signal, onCreated }) {
  const element = node("div", "", "set-page set-narrow");
  const caller = context.identity.principal;
  const name = textControl(120);
  const key = textControl(63, { pattern: keyPattern });
  const issuer = textControl(255, { value: caller.issuer });
  const org = textControl(255);
  const group = node("fieldset", "", "set-owners");
  const rows = node("div");
  const add = button("添加所有者", "small", "plus");
  add.dataset.f = "register-add-owner";
  group.append(node("legend", "所有者"), node("p", "产品的第一批所有者，最多 10 个。所有者管理工作区、成员和产品角色。", "field-note"), rows, add);
  const owners = [];
  let sequence = 0;

  function sync() {
    add.disabled = owners.length === 10;
    for (const owner of owners) owner.remove.hidden = owners.length === 1;
  }

  // An owner is the caller until another is chosen; beside the caller it is
  // somebody else.
  function addOwner() {
    const principal = personFields({
      self: caller, prefix: "product-owner-" + ++sequence, label: "所有者", except: owners.some(owner => isMe(owner.principal.value())) ? [caller] : [],
    });
    const remove = button("", "ib", "close");
    remove.setAttribute("aria-label", "移除此所有者");
    remove.title = "移除此所有者";
    const line = node("div", "", "set-owner");
    line.append(principal.element, remove);
    const entry = { principal, remove, line };
    owners.push(entry);
    remove.onclick = () => {
      owners.splice(owners.indexOf(entry), 1);
      line.remove();
      sync();
      add.focus();
    };
    rows.append(line);
    sync();
    return entry;
  }
  add.onclick = () => addOwner().principal.first.focus();

  const made = saveForm({
    submit: "登记产品", signal,
    fields: [
      formField("产品名称", name, "register-name"),
      formField("产品键", key, "register-key", { note: keyNote, invalid: keyInvalid }),
      formField("组织标识", org, "register-org", { note: "产品所属组织在组织系统里的标识。" }),
      formField("组织身份提供方", issuer, "register-org-issuer", { note: "认识这个组织的身份或组织系统。" }),
      group,
    ],
    codes: { PRODUCT_KEY_TAKEN: key },
    async save() {
      const created = await api("/v1/products", { signal, data: {
        product_key: key.value, display_name: name.value.trim(),
        owner_organization: { identity_provider: issuer.value.trim(), organization: org.value.trim() },
        owners: owners.map(owner => owner.principal.value()),
      } });
      if (signal.aborted) return;
      for (const owner of owners.splice(0)) owner.line.remove();
      made.form.reset();
      addOwner();
      await onCreated(created);
    },
  });
  addOwner();
  const row = node("div", "", "set-submit");
  row.append(made.submit);
  made.form.append(row);
  const box = node("section", "", "set-card");
  box.append(made.form);
  element.append(box);
  return { element, actions: [], start() {} };
}
