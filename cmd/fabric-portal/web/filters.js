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
