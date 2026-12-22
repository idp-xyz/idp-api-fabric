// The panel on the right of the page. One thing is open in it at a time;
// opening another, or closing, aborts the signal of the one before.
import { button, node } from "./workbench.js";

export function createPanel({ aside, app, main }) {
  const cover = matchMedia("(max-width: 40rem)");
  let current;

  function sync() {
    aside.hidden = !current;
    app.classList.toggle("open", Boolean(current));
    // Where the panel covers the whole page, what is behind it takes no focus.
    main.inert = Boolean(current) && cover.matches;
  }
  cover.addEventListener("change", sync);

  function restore(opener) {
    const target = opener?.key ? document.querySelector("[data-f=\"" + CSS.escape(opener.key) + "\"]") : null;
    const element = target || (opener?.element?.isConnected ? opener.element : null);
    if (element) element.focus({ preventScroll: true });
    else main.focus({ preventScroll: true });
  }

  function end() {
    const closing = current;
    current = undefined;
    closing?.controller.abort();
    closing?.onClose?.();
    return closing;
  }

  function close({ focus = true } = {}) {
    const closing = end();
    if (!closing) return;
    aside.replaceChildren();
    sync();
    if (focus) restore(closing.opener);
  }

  // open shows a new panel and returns what fills it. key names what it is
  // about, so that a view can tell whether it is open already.
  function open({ title, subtitle = "", key = "", onClose, focus = true } = {}) {
    const active = document.activeElement;
    // Going from one panel to the next keeps where the first was opened from,
    // also when the control that led on was disabled and focus fell away.
    const opener = current && (aside.contains(active) || active === document.body) ? current.opener :
      { key: active?.dataset?.f || "", element: active };
    end();
    const controller = new AbortController();
    const heading = node("h2", title);
    heading.id = "panel-title";
    heading.tabIndex = -1;
    const sub = node("p", subtitle, "mut");
    const names = node("div");
    names.append(heading, sub);
    const leave = button("", "ib", "close");
    leave.setAttribute("aria-label", "关闭");
    leave.onclick = () => close();
    const head = node("header");
    head.append(names, leave);
    const body = node("div", "", "panel-body");
    const foot = node("div", "", "panel-foot");
    aside.replaceChildren(head, body, foot);
    aside.setAttribute("aria-labelledby", heading.id);
    current = { controller, onClose, opener, key };
    sync();
    aside.scrollTop = 0;
    if (focus) heading.focus({ preventScroll: true });
    return {
      body, foot, key,
      signal: controller.signal,
      setTitle(text, about = sub.textContent) {
        heading.textContent = text;
        sub.textContent = about;
      },
      focusTitle: () => heading.focus({ preventScroll: true }),
      close,
    };
  }

  return {
    open, close,
    get key() { return current?.key || ""; },
    get isOpen() { return Boolean(current); },
  };
}
