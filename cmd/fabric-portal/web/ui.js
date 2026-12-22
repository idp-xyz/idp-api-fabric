// The toast and the live region, shared by every view.
import { button, node } from "./workbench.js";

export function announce(text) {
  const region = document.getElementById("say");
  region.textContent = "";
  // Cleared first, so that the same words are said again.
  setTimeout(() => { region.textContent = text; }, 30);
}

let timer;

// toast says what was just done, with one thing to do about it. It stays
// while the pointer or the keyboard is on it.
export function toast(text, actionLabel = "", action = null) {
  const region = document.getElementById("toast");
  clearTimeout(timer);
  const box = node("div");
  box.append(node("span", text));
  const dismiss = () => {
    clearTimeout(timer);
    box.remove();
  };
  if (actionLabel) {
    const control = button(actionLabel);
    control.onclick = () => {
      dismiss();
      action();
    };
    box.append(control);
  }
  const close = button("", "ib", "close");
  close.setAttribute("aria-label", "关掉提示");
  close.onclick = dismiss;
  box.append(close);
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (box.matches(":hover") || box.contains(document.activeElement)) wait();
      else dismiss();
    }, actionLabel ? 10000 : 6000);
  };
  region.replaceChildren(box);
  wait();
}

// pathCode shows a route path that may wrap at its segments rather than in the
// middle of a word. What is copied from it is the path itself.
export function pathCode(path, className = "") {
  const code = node("code", "", className);
  path.split("/").forEach((part, index) => code.append(...index ? [node("wbr"), "/" + part] : [part]));
  return code;
}
