// The bar under a list that moves through its pages: numbered where the total
// is known, and back and forward where the server only says there is more.
import { pageCount, pageSlots, rangeText } from "./table-model.js";
import { button, node } from "./workbench.js";

// pager returns { element, draw(state) }. state is { index (from 0), size,
// sizes, noun, total } or, without a total, { index, size, sizes, noun, more,
// busy, rows }. to(index) and resize(size) are what the reader asks for.
export function pager({ id, label, to, resize }) {
  const element = node("nav", "", "pager");
  element.setAttribute("aria-label", label + "分页");
  const info = node("p", "", "pager-info");
  const select = node("select");
  select.dataset.f = id + "-size";
  select.setAttribute("aria-label", "每页条数");
  select.onchange = () => resize(Number(select.value));
  const controls = node("div", "", "pager-pages");
  element.append(info, select, controls);

  // A button that leads nowhere stays where it is, so that the focus does.
  function control(name, words, iconName, index, off, className = "") {
    const item = button(iconName ? "" : words, className, iconName);
    item.dataset.f = id + "-" + name;
    item.setAttribute("aria-label", words);
    item.title = words;
    if (off) item.setAttribute("aria-disabled", "true");
    item.onclick = () => {
      if (item.getAttribute("aria-disabled") !== "true") to(index);
    };
    return item;
  }

  function draw({ index, size, sizes, noun = "条", total, more, busy = false, rows = 0 }) {
    const focused = controls.contains(document.activeElement) ? document.activeElement : null;
    const counted = total !== undefined;
    const count = counted ? pageCount(total, size) : 0;
    const single = counted ? count === 1 : !index && !more;
    info.textContent = counted ? rangeText(index, size, total, noun)
      : single ? "共 " + rows + " " + noun : "第 " + (index + 1) + " 页，每页 " + size + " " + noun;
    select.hidden = (counted ? total : more || index ? Infinity : rows) <= sizes[0];
    select.replaceChildren(...sizes.map(item => new Option("每页 " + item + " " + noun, item)));
    select.value = size;
    controls.hidden = single;
    element.hidden = counted ? !total : !rows && !index;
    if (single) {
      controls.replaceChildren();
      return;
    }
    const first = control("first", counted ? "首页" : "回到第一页", "first", 0, busy || !index);
    const prev = control("prev", "上一页", "prev", index - 1, busy || !index);
    const following = control("next", "下一页", "open", index + 1, busy || (counted ? index >= count - 1 : !more));
    if (!counted) {
      controls.replaceChildren(first, prev, following);
    } else {
      const numbers = pageSlots(index + 1, count).map(slot => {
        if (slot === "…") return node("span", "…", "pager-gap");
        const item = control("page-" + slot, "第 " + slot + " 页", "", slot - 1, false, "pager-number");
        item.querySelector("span").textContent = slot;
        if (slot === index + 1) item.setAttribute("aria-current", "page");
        return item;
      });
      controls.replaceChildren(first, prev, ...numbers, node("span", index + 1 + " / " + count, "pager-compact"), following,
        control("last", "末页", "last", count - 1, index >= count - 1));
    }
    if (focused) {
      const again = controls.querySelector("[data-f=\"" + focused.dataset.f + "\"]") ||
        controls.querySelector("[aria-current]");
      again?.focus({ preventScroll: true });
    }
  }

  return { element, draw };
}
