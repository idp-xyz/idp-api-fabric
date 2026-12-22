// The context menu, driven by the pointer or the keyboard.
import { button, node } from "./workbench.js";

export function createMenu(element) {
  let back;

  function close(restore = true) {
    if (element.hidden) return false;
    element.hidden = element.parentElement.hidden = true;
    element.replaceChildren();
    if (restore) back?.focus?.({ preventScroll: true });
    return true;
  }

  // open shows items of {label, icon, run, disabled} at a point, or under an
  // anchor element.
  function open(items, { x, y, anchor, title = "" } = {}) {
    close(false);
    back = anchor || document.activeElement;
    if (anchor && x === undefined) {
      const box = anchor.getBoundingClientRect();
      x = box.left;
      y = box.bottom + 4;
    }
    element.replaceChildren(...title ? [node("p", title, "menu-title")] : [], ...items.map(item => {
      const control = button(item.label, "", item.icon || "open");
      control.setAttribute("role", "menuitem");
      control.tabIndex = -1;
      control.disabled = Boolean(item.disabled);
      control.onclick = event => {
        event.stopPropagation();
        close();
        item.run();
      };
      return control;
    }));
    element.setAttribute("aria-label", title || "可以做的事");
    element.hidden = element.parentElement.hidden = false;
    element.style.left = Math.max(8, Math.min(x, innerWidth - element.offsetWidth - 8)) + "px";
    element.style.top = Math.max(8, Math.min(y, innerHeight - element.offsetHeight - 8)) + "px";
    element.querySelector("button:not(:disabled)")?.focus();
  }

  element.addEventListener("keydown", event => {
    const items = [...element.querySelectorAll("button:not(:disabled)")];
    const at = items.indexOf(document.activeElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[event.key];
    if (to !== undefined) {
      items[(to + items.length) % items.length]?.focus();
    } else if (event.key === "Escape") {
      close();
    } else if (event.key === "Tab") {
      close();
      return;
    } else return;
    event.preventDefault();
    event.stopPropagation();
  });
  document.addEventListener("pointerdown", event => {
    if (!element.contains(event.target)) close(false);
  });
  addEventListener("resize", () => close(false));
  return { open, close, get isOpen() { return !element.hidden; } };
}
