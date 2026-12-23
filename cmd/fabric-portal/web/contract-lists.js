// The long lists of the contract view: the operations, the drafts and versions,
// and the list to choose an API or a side of the comparison from. Loaded when
// the view is first shown.
import {
  atWords, entryKinds, filterEntries, filterOperations, findOperation, markRuns, operationWords, pageOf, pathsOf, searchWords,
} from "./contract-model.js";
import { readRange, resolveRange, writeRange } from "./date-model.js";
import { dateRange } from "./date-range.js";
import { pager } from "./pager.js";
import { popover } from "./popover.js";
import { button, icon, loading, node } from "./workbench.js";

const searchedAbove = 8;
const lineSearchedAbove = 12;
const linePage = 10;
let next = 0;

// keepFocus draws box again and leaves the focus on the control of the same
// name.
function keepFocus(box, draw) {
  const name = box.contains(document.activeElement) ? document.activeElement.dataset.f : "";
  draw();
  if (!name || box.contains(document.activeElement)) return;
  box.querySelector("[data-f=\"" + CSS.escape(name) + "\"]")?.focus({ preventScroll: true });
}

// Up and down move between the buttons of a list.
function arrows(list) {
  list.addEventListener("keydown", event => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step) return;
    const all = [...list.querySelectorAll("button")].filter(item => !item.closest("[hidden]"));
    all[all.indexOf(document.activeElement) + step]?.focus();
    event.preventDefault();
  });
}

// picker is a list under anchor to choose one of, searched when it is long.
// groups() answers [{ label, items: [{ value, label, hint, current }] }].
export function picker(anchor, { title, placeholder, groups, choose }) {
  const pop = popover(anchor, { label: title, className: "picker-pop", opening: draw });
  const seek = node("input");
  seek.type = "search";
  seek.placeholder = placeholder;
  seek.setAttribute("aria-label", placeholder);
  seek.autocomplete = "off";
  const list = node("div", "", "picker-list");
  const none = node("p", "没有匹配的项。", "mut");
  pop.element.append(node("p", title, "pop-title"), seek, list, none);

  function narrow() {
    const text = seek.value.trim().toLowerCase();
    let count = 0;
    for (const group of list.children) {
      let shown = 0;
      for (const item of group.querySelectorAll("button")) {
        item.hidden = !item.dataset.words.includes(text);
        if (!item.hidden) shown++;
      }
      group.hidden = !shown;
      count += shown;
    }
    none.hidden = count > 0;
  }

  function draw() {
    const all = groups();
    let count = 0;
    let current;
    list.replaceChildren(...all.map(group => {
      const box = node("div", "", "picker-group");
      box.setAttribute("role", "group");
      if (group.label) {
        box.setAttribute("aria-label", group.label);
        box.append(node("p", group.label, "picker-head"));
      }
      for (const item of group.items) {
        const control = button("", "picker-item");
        control.append(node("span", item.label, "picker-name"), node("small", item.hint || ""));
        control.dataset.words = (item.label + " " + (item.hint || "")).toLowerCase();
        if (item.current) {
          control.setAttribute("aria-current", "true");
          current = control;
        }
        control.onclick = () => {
          pop.close();
          choose(item.value);
        };
        box.append(control);
        count++;
      }
      return box;
    }));
    seek.value = "";
    seek.hidden = count <= searchedAbove;
    delete seek.dataset.first;
    if (!seek.hidden) seek.dataset.first = "";
    else (current || list.querySelector("button"))?.setAttribute("data-first", "");
    narrow();
    requestAnimationFrame(() => {
      if (current) list.scrollTop = current.offsetTop - list.offsetTop - list.clientHeight / 2 + current.offsetHeight / 2;
    });
  }

  seek.oninput = () => {
    narrow();
    pop.place();
  };
  seek.onkeydown = event => {
    if (event.isComposing) return;
    const first = list.querySelector("button:not([hidden])");
    if (event.key === "Enter") first?.click();
    else if (event.key === "ArrowDown") first?.focus();
    else return;
    event.preventDefault();
  };
  arrows(list);
  return pop.element;
}

// marked is a text with the words sought marked in it.
const marked = (text, words) => markRuns(text, words).map(([mark, part]) => mark ? node("mark", part) : part);

// opsPane lists the operations of the two sides. choose(key, at) shows one, at
// the field that made it match where one did;
// change(filters) keeps what the list is narrowed to. On a narrow screen the
// list opens under a button that names the operation on show.
export function opsPane({ choose, change }) {
  const element = node("section", "", "work-ops");
  element.setAttribute("aria-label", "接口");
  const id = "contract-ops-" + ++next;
  const heading = node("h2");
  const toggle = button("", "ops-toggle");
  const chosenName = node("span", "", "ops-chosen");
  const count = node("small", "", "mut");
  toggle.append(chosenName, count, icon("sort"));
  toggle.dataset.f = "c-ops-toggle";
  toggle.setAttribute("aria-controls", id);
  toggle.setAttribute("aria-expanded", "false");
  const body = node("div", "", "ops-body");
  body.id = id;
  const seek = node("input");
  seek.type = "search";
  seek.placeholder = "路径、名称、字段或说明";
  seek.setAttribute("aria-label", "筛选接口");
  seek.dataset.f = "c-seek";
  const show = node("select");
  show.setAttribute("aria-label", "按改动筛选接口");
  show.dataset.f = "c-ops-show";
  const prefix = node("p", "", "ops-prefix");
  const rows = node("div", "", "ops");
  const none = node("p", "没有匹配的接口。", "mut");
  none.setAttribute("role", "status");
  body.append(seek, show, prefix, rows, none);
  element.append(heading, toggle, body);
  let filters = {};
  let shown = "";

  function open(value) {
    element.classList.toggle("open", value);
    toggle.setAttribute("aria-expanded", String(value));
    if (value) reveal();
  }
  toggle.onclick = () => open(!element.classList.contains("open"));
  element.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !element.classList.contains("open") || !toggle.offsetParent) return;
    event.preventDefault();
    event.stopPropagation();
    open(false);
    toggle.focus();
  });
  seek.oninput = () => change({ seek: seek.value });
  show.onchange = () => change({ ops: show.value });
  arrows(rows);

  // The operation on show is within the list, which alone scrolls to it.
  function reveal() {
    const current = rows.querySelector("[aria-current]");
    if (!current) return;
    const top = current.offsetTop;
    const over = rows.querySelector(".ops-group")?.offsetHeight || 0;
    if (top - over < rows.scrollTop) rows.scrollTop = top - over;
    else if (top + current.offsetHeight > rows.scrollTop + rows.clientHeight) rows.scrollTop = top + current.offsetHeight - rows.clientHeight;
  }

  function row({ item, path }, chosen) {
    const operation = item.operation || item.before;
    const control = button("", "op");
    const method = node("span", operation.method, "op-method");
    method.dataset.method = operation.method;
    const words = node("span", "", "op-words");
    words.append(node("span", operation.summary || path, "op-name"), ...operation.summary ? [node("code", path, "op-path")] : []);
    // Why a field made it match; the first of them is where choosing it leads.
    const why = findOperation(operation, filters.seek) || [];
    const sought = searchWords(filters.seek);
    for (const field of why.slice(0, 2)) {
      const line = node("span", atWords(field.at) + " ", "op-why");
      line.append(...marked(field.path, sought), " ", ...marked(field.description, sought));
      words.append(line);
    }
    control.append(method, words);
    if (item.tag) control.append(node("span", operationWords[item.tag], "tag " + (item.tag === "remove" ? "break" : item.tag)));
    control.title = operation.method + " " + operation.path;
    control.dataset.f = "op-" + item.key;
    if (item === chosen) control.setAttribute("aria-current", "true");
    control.onclick = () => {
      const folded = toggle.offsetParent;
      open(false);
      if (folded) toggle.focus({ preventScroll: true });
      choose(item.key, why.length ? why[0].at + "/" + why[0].path : "");
    };
    const line = node("li");
    line.append(control);
    return line;
  }

  function draw({ list, chosen, pending, error, ops = "", seek: text = "" }) {
    filters = { ops, seek: text };
    const plain = pending ? loading("正在读取接口…") : error ? node("p", "读不到接口。", "mut")
      : !list.length ? node("p", "这份契约没有定义接口。", "mut") : null;
    heading.textContent = list.length ? list.length + " 个接口" : "接口";
    const operation = chosen && (chosen.operation || chosen.before);
    chosenName.textContent = operation ? operation.method + " " + (operation.summary || operation.path) : "接口";
    count.textContent = list.length ? "共 " + list.length + " 个" : "";
    element.classList.toggle("plain", Boolean(plain));
    keepFocus(rows, () => {
      if (plain) {
        rows.replaceChildren(plain);
        seek.hidden = show.hidden = prefix.hidden = none.hidden = true;
        return;
      }
      if (seek.value !== filters.seek) seek.value = filters.seek;
      seek.hidden = list.length <= searchedAbove && !filters.seek;
      const tags = Object.entries(operationWords).map(([tag, words]) => [tag, words, list.filter(item => item.tag === tag).length])
        .filter(([tag, , many]) => many || tag === filters.ops);
      const differ = list.filter(item => item.tag).length;
      show.hidden = !differ && !filters.ops;
      show.replaceChildren(new Option("全部接口（" + list.length + "）", ""), new Option("只看有改动的（" + differ + "）", "changed"),
        ...tags.map(([tag, words, many]) => new Option("只看" + words + "的（" + many + "）", tag)));
      show.value = filters.ops;
      const paths = pathsOf(list);
      prefix.hidden = !paths.prefix;
      prefix.replaceChildren("路径省略开头的 ", node("code", paths.prefix));
      const kept = new Set(filterOperations(list, filters.ops, filters.seek));
      const visible = paths.rows.filter(one => kept.has(one.item));
      none.hidden = visible.length > 0;
      const groups = new Map();
      for (const one of visible) {
        const name = paths.grouped ? one.group : "";
        if (!groups.has(name)) groups.set(name, []);
        groups.get(name).push(one);
      }
      const names = [...groups.keys()].sort((a, b) => a.localeCompare(b));
      const at = rows.scrollTop;
      rows.replaceChildren(...names.map(name => {
        const items = node("ul");
        items.append(...groups.get(name).map(one => row(one, chosen)));
        if (!paths.grouped) return items;
        const group = node("section");
        const title = node("h3", "", "ops-group");
        title.append(node("span", name || "其他"), node("small", String(groups.get(name).length)));
        group.append(title, items);
        return group;
      }));
      rows.scrollTop = at;
    });
    const now = (chosen?.key || "") + "|" + filters.ops + "|" + filters.seek;
    if (now !== shown) {
      shown = now;
      requestAnimationFrame(reveal);
    }
  }

  return {
    element,
    draw,
    // focusSearch opens the list where it is folded and puts the focus in its box.
    focusSearch() {
      if (seek.hidden) return false;
      if (toggle.offsetParent) open(true);
      seek.focus();
      return true;
    },
  };
}

const kindWords = { "": "全部", version: "版本", draft: "草稿" };

// linePane lists the drafts and versions, a page at a time. row(entry, role)
// draws one; change(filters) keeps what the list is narrowed to and its page.
export function linePane({ row, change, clear }) {
  const element = node("section", "", "work-line");
  element.setAttribute("aria-label", "草稿和版本");
  const heading = node("h2", "草稿和版本");
  const kinds = node("div", "", "seg line-kinds");
  kinds.setAttribute("role", "group");
  kinds.setAttribute("aria-label", "看哪一类");
  const kindButtons = entryKinds.map(kind => {
    const control = button("");
    control.dataset.f = "c-kind-" + (kind || "all");
    control.onclick = () => change({ kind, page: "" });
    kinds.append(control);
    return [kind, control];
  });
  const filters = node("div", "", "line-filters");
  const seek = node("input");
  seek.type = "search";
  seek.placeholder = "版本号或草稿号";
  seek.setAttribute("aria-label", "按版本号或草稿号查找");
  seek.dataset.f = "c-find";
  seek.oninput = () => change({ find: seek.value, page: "" });
  const range = dateRange({
    id: "c-line-range", label: "导入或生成时间",
    change: value => change({ ...writeRange(value), page: "" }),
  });
  filters.append(seek, range.element);
  const pinned = node("ul", "", "tl tl-pinned");
  pinned.setAttribute("aria-label", "正在对比的两个");
  const rows = node("ol", "", "tl");
  const none = node("div", "", "line-none");
  const reset = button("清除筛选", "small");
  reset.dataset.f = "c-line-clear";
  reset.onclick = () => {
    (seek.hidden ? kindButtons[0][1] : seek).focus();
    clear();
  };
  none.append(node("p", "没有符合条件的。", "mut"), reset);
  none.setAttribute("role", "status");
  const pages = pager({
    id: "c-line", label: "草稿和版本",
    to: index => change({ page: index ? String(index + 1) : "" }),
    resize: () => {},
  });
  const note = node("p", "", "mut");
  const hint = node("p", "把版本拖到对比框里就能对比；点一下是查看它。", "hint");
  element.append(heading, kinds, filters, note, pinned, rows, none, hint, pages.element);
  let paged = "";

  function draw({ entries, to, from, evidence, reading, query }) {
    heading.textContent = reading ? "生效的版本" : "草稿和版本";
    element.setAttribute("aria-label", heading.textContent);
    const { kind = "", find = "" } = query;
    const picked = readRange(query);
    const resolved = resolveRange(picked);
    const found = filterEntries(entries, { kind, text: find, since: resolved.since, before: resolved.before });
    const page = pageOf(found, (Number(query.page) || 1) - 1, linePage);
    const of = name => entries.filter(entry => !name || entry.kind === name).length;
    keepFocus(element, () => {
      note.hidden = entries.length > 0;
      note.textContent = evidence ? "还没有导入契约。" : reading ? "没有可以读的版本。" : "没有可以看到的版本。";
      kinds.hidden = !kind && !(of("version") && of("draft"));
      for (const [name, control] of kindButtons) {
        control.replaceChildren(node("span", kindWords[name] + " " + of(name)));
        control.setAttribute("aria-pressed", String(name === kind));
      }
      filters.hidden = entries.length <= lineSearchedAbove && !find && !picked;
      if (seek.value !== find) seek.value = find;
      range.set(picked);
      const held = [[to, "正在查看"], [from, "对比起点"]]
        .map(([key, role]) => ({ entry: entries.find(entry => entry.key === key), role }))
        .filter(one => evidence && one.entry && !page.items.includes(one.entry));
      pinned.replaceChildren(...held.map(one => row(one.entry, one.role)));
      pinned.hidden = !held.length;
      rows.replaceChildren(...page.items.map(entry =>
        row(entry, !evidence && !reading ? "" : entry.key === to ? "正在查看" : entry.key === from ? "对比起点" : "")));
      rows.hidden = !page.items.length;
      none.hidden = !entries.length || found.length > 0;
      pages.draw({ index: page.index, size: linePage, sizes: [linePage], noun: "个", total: found.length });
      hint.hidden = !evidence || !entries.length;
    });
    // Another page starts at its top.
    const now = [kind, find, query.range, query.since, query.until, page.index].join("|");
    if (now !== paged) {
      paged = now;
      element.scrollTop = 0;
    }
  }

  return { element, draw };
}
