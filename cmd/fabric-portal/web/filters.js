// The row of filters under a heading, and the address that keeps them.
import { writeQuery } from "./route-model.js";
import { button, node } from "./workbench.js";

let next = 0;

// filterField names a control, on one line with it.
export function filterField(label, control, className = "") {
  const field = node("label", "", "filter" + (className ? " " + className : ""));
  field.append(node("span", label), control);
  return field;
}

// filterBar lays out: a search box that stays on a phone, the filters that
// fold behind a button there, "清除筛选" while any is in force, and at the
// end the tools of the list (columns, refresh). clear empties the filters.
export function filterBar({ label, search = null, filters = [], tools = [], clear }) {
  const element = node("div", "", "filters");
  element.setAttribute("role", "search");
  element.setAttribute("aria-label", label);
  const id = "filters-" + ++next;
  const box = node("div", "", "filters-fields");
  box.id = id;
  box.append(...filters);
  const fold = button("筛选", "filters-fold", "filter");
  fold.setAttribute("aria-controls", id);
  fold.setAttribute("aria-expanded", "false");
  fold.onclick = () => {
    const open = !element.classList.contains("open");
    element.classList.toggle("open", open);
    fold.setAttribute("aria-expanded", String(open));
  };
  const reset = button("清除", "ghost filters-clear", "close");
  reset.setAttribute("aria-label", "清除筛选");
  reset.title = "清除筛选";
  reset.hidden = true;
  reset.onclick = () => {
    // The button goes with the filters: the focus stays in the bar.
    (search || (fold.offsetParent ? fold : box.querySelector("button, input, select")))?.focus();
    clear();
  };
  const end = node("div", "", "filters-tools");
  end.append(...tools.filter(Boolean));
  element.append(...search ? [search] : [], ...filters.length ? [fold, box] : [], reset, end);
  return {
    element,
    // update says how many filters are in force.
    update(count) {
      // A range has its own way to clear it: alone, it needs no second one.
      reset.hidden = !count || count === 1 && Boolean(element.querySelector(".date-range.set"));
      fold.querySelector("span").textContent = count ? "筛选（" + count + "）" : "筛选";
    },
  };
}

// pickerLabels names each of the APIs differently, to be chosen by typing:
// entries are {id, name, key}, and two of one name say their key too.
export function pickerLabels(entries) {
  const names = entries.map(entry => entry.name);
  const twice = new Set(names.filter((name, index) => names.indexOf(name) !== index));
  const labels = new Map();
  for (const entry of entries) {
    let label = twice.has(entry.name) ? entry.name + "（" + entry.key + "）" : entry.name;
    if (labels.has(label)) label += "（" + entry.id.slice(0, 8) + "）";
    labels.set(label, entry.id);
  }
  return labels;
}

// nameBox is a filter that finds one of many by its name, which the browser
// offers while it is typed. choose(id) is told which, "" for all; what is the
// thing sought.
export function nameBox({ id, what, announce, choose }) {
  const input = node("input");
  input.placeholder = "全部，输入名字查找";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.dataset.f = id;
  const options = node("datalist");
  options.id = id + "-options";
  input.setAttribute("list", options.id);
  let labels = new Map();
  const right = () => {
    input.removeAttribute("aria-invalid");
    input.removeAttribute("title");
  };
  const now = () => {
    const text = input.value.trim();
    const found = labels.get(text) || "";
    if (!text || found) {
      right();
      return choose(found);
    }
    input.setAttribute("aria-invalid", "true");
    input.title = "没有这个 " + what;
    announce(input.title + "：" + text);
  };
  input.addEventListener("change", now);
  input.addEventListener("input", right);
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) now();
  });
  return {
    input,
    options,
    // offer takes what there is to choose from, as pickerLabels does.
    offer(entries) {
      labels = pickerLabels(entries);
      const names = [...labels.keys()];
      if (names.join("\n") === [...options.options].map(option => option.value).join("\n")) return;
      options.replaceChildren(...names.map(name => new Option("", name)));
    },
    // set shows what is chosen, or words where that is not on offer.
    set(chosen, words = "") {
      input.value = [...labels.keys()].find(name => labels.get(name) === chosen) || (chosen ? words : "");
      right();
    },
  };
}

// onText runs when a box has been left alone for a moment, or on Enter.
export function onText(input, run) {
  let wait;
  let last = input.value;
  const now = () => {
    clearTimeout(wait);
    if (input.value.trim() === last.trim()) return;
    last = input.value;
    run(input.value.trim());
  };
  input.addEventListener("input", () => {
    clearTimeout(wait);
    wait = setTimeout(now, 300);
  });
  input.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    now();
  });
  // set puts a value in the box without running.
  return value => {
    clearTimeout(wait);
    input.value = last = value;
  };
}

// replaceRoute writes a page's state in the address, without a step to go back
// through and without routing again.
export function replaceRoute(path, query) {
  const hash = writeQuery(path, query);
  if (location.hash !== hash) history.replaceState(null, "", hash);
}
