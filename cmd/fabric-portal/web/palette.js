// Ctrl or ⌘ K: search and commands in one list. A view registers a provider,
// a function returning the items it offers now:
//   {title, hint, icon, keywords, run, extra}
// Items marked extra are only listed once something is typed.
import { icon, node } from "./workbench.js";

export function createPalette(dialog) {
  const providers = new Set();
  let shown = [];
  let at = 0;
  let back;

  const input = node("input");
  input.type = "text";
  input.id = "palette-input";
  input.autocomplete = "off";
  input.placeholder = "搜索 API，或输入要做的事";
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-expanded", "true");
  input.setAttribute("aria-controls", "palette-list");
  input.setAttribute("aria-label", "搜索和命令");
  input.setAttribute("aria-autocomplete", "list");
  const listing = node("ul");
  listing.id = "palette-list";
  listing.setAttribute("role", "listbox");
  listing.setAttribute("aria-label", "结果");
  const none = node("p", "", "palette-none");
  none.setAttribute("role", "status");
  dialog.append(input, listing, none);

  function choose(index) {
    at = shown.length ? (index + shown.length) % shown.length : 0;
    [...listing.children].forEach((item, i) => item.setAttribute("aria-selected", String(i === at)));
    const item = listing.children[at];
    if (item) {
      input.setAttribute("aria-activedescendant", item.id);
      item.scrollIntoView({ block: "nearest" });
    } else input.removeAttribute("aria-activedescendant");
  }

  function draw() {
    const words = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const all = [...providers].flatMap(provider => provider());
    const matching = words.length
      ? all.filter(item => words.every(word => (item.title + " " + (item.hint || "") + " " + (item.keywords || "")).toLowerCase().includes(word)))
      : all.filter(item => !item.extra).slice(0, 10);
    shown = matching.slice(0, 40);
    listing.replaceChildren(...shown.map((item, index) => {
      const row = node("li");
      row.id = "palette-option-" + index;
      row.setAttribute("role", "option");
      row.append(icon(item.icon || "open"), node("span", item.title), node("small", item.hint || ""));
      row.onclick = () => fire(index);
      return row;
    }));
    none.textContent = shown.length ? "" : "没有找到";
    choose(0);
  }

  function close() {
    if (dialog.open) dialog.close();
  }

  function fire(index) {
    const item = shown[index];
    if (!item) return;
    close();
    item.run();
  }

  function open() {
    if (dialog.open) return;
    back = document.activeElement;
    input.value = "";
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
  dialog.addEventListener("close", () => back?.isConnected && back.focus({ preventScroll: true }));

  return {
    open, close,
    get isOpen() { return dialog.open; },
    register(provider) {
      providers.add(provider);
      return () => providers.delete(provider);
    },
  };
}
