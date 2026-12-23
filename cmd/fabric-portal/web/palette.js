// Ctrl or ⌘ K: search and commands in one list. A view registers a provider,
// a function returning the items it offers now:
//   {title, hint, icon, keywords, run, extra}
// Items marked extra are only listed once something is typed. Below them
// stands the group of a remote source, asked a moment after the typing stops:
//   {label, pending, find(text, signal) → {items: [{content, run}], notes}}
import { icon, node } from "./workbench.js";

export function createPalette(dialog) {
  const providers = new Set();
  let shown = [];
  let at = 0;
  let back;
  let remote;
  let timer;
  let asking;

  const pause = 200;

  const input = node("input");
  input.type = "text";
  input.id = "palette-input";
  input.autocomplete = "off";
  input.placeholder = "搜 API、接口、字段，或输入要做的事";
  input.maxLength = 120;
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-expanded", "true");
  input.setAttribute("aria-controls", "palette-list");
  input.setAttribute("aria-label", "搜索和命令");
  input.setAttribute("aria-autocomplete", "list");
  const listing = node("ul");
  listing.id = "palette-list";
  listing.setAttribute("role", "listbox");
  listing.setAttribute("aria-label", "结果");
  const none = node("p", "", "palette-status");
  none.setAttribute("role", "status");
  dialog.append(input, listing, none);

  const options = () => [...listing.querySelectorAll("[role=option]")];

  function choose(index) {
    at = shown.length ? (index + shown.length) % shown.length : 0;
    const all = options();
    all.forEach((item, i) => item.setAttribute("aria-selected", String(i === at)));
    const item = all[at];
    if (item) {
      input.setAttribute("aria-activedescendant", item.id);
      item.scrollIntoView({ block: "nearest" });
    } else input.removeAttribute("aria-activedescendant");
  }

  function option(item, index, ...content) {
    const row = node("li", "", item.content ? "found" : "");
    row.id = "palette-option-" + index;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", "false");
    row.append(...content);
    row.onclick = () => fire(index);
    return row;
  }

  function draw() {
    clearTimeout(timer);
    asking?.abort();
    const text = input.value.trim();
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    const all = [...providers].flatMap(provider => provider());
    const matching = words.length
      ? all.filter(item => words.every(word => (item.title + " " + (item.hint || "") + " " + (item.keywords || "")).toLowerCase().includes(word)))
      : all.filter(item => !item.extra).slice(0, 10);
    shown = matching.slice(0, 40);
    listing.replaceChildren(...shown.map((item, index) =>
      option(item, index, icon(item.icon || "open"), node("span", item.title), node("small", item.hint || ""))));
    if (remote && text) {
      none.textContent = remote.pending;
      asking = new AbortController();
      const { signal } = asking;
      timer = setTimeout(() => remote.find(text, signal).then(
        answer => signal.aborted || add(answer),
        error => signal.aborted || add({ items: [], notes: [remote.label + "没有搜成：" + error.message] })), pause);
    } else none.textContent = shown.length ? "" : "没有找到";
    choose(0);
  }

  // add puts what the remote source found under what is listed already, and
  // leaves the choice where it is.
  function add({ items, notes }) {
    if (items.length) {
      const group = node("li", "", "palette-group");
      group.setAttribute("role", "presentation");
      const head = node("p", remote.label, "palette-head");
      head.setAttribute("aria-hidden", "true");
      const rows = node("ul");
      rows.setAttribute("role", "group");
      rows.setAttribute("aria-label", remote.label);
      rows.append(...items.map((item, index) => option(item, shown.length + index, ...item.content)));
      group.append(head, rows);
      listing.append(group);
      shown = shown.concat(items);
    }
    const count = items.length ? remote.label + "：" + items.length + " 个结果"
      : shown.length ? remote.label + "里没有找到" : "没有找到";
    none.replaceChildren(...[count, ...notes].map(words => node("span", words)));
    choose(at);
  }

  function close() {
    if (dialog.open) dialog.close();
  }

  function stop() {
    clearTimeout(timer);
    asking?.abort();
  }

  function fire(index) {
    const item = shown[index];
    if (!item) return;
    close();
    item.run();
  }

  function open(text = "") {
    if (dialog.open) return;
    back = document.activeElement;
    input.value = text;
    dialog.showModal();
    draw();
    input.focus();
  }

  input.oninput = draw;
  input.onkeydown = event => {
    if (event.key === "ArrowDown") choose(at + 1);
    else if (event.key === "ArrowUp") choose(at - 1);
    else if (event.key === "Enter" && !event.isComposing) fire(at);
    else return;
    event.preventDefault();
  };
  dialog.addEventListener("click", event => {
    if (event.target === dialog) close();
  });
  dialog.addEventListener("close", () => {
    stop();
    if (back?.isConnected) back.focus({ preventScroll: true });
  });

  return {
    open, close,
    get isOpen() { return dialog.open; },
    remote(source) {
      remote = source;
    },
    register(provider) {
      providers.add(provider);
      return () => providers.delete(provider);
    },
  };
}
