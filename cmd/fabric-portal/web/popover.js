// A panel that opens under the button that asks for it, in the top layer
// (the popover attribute): a press outside and Escape close it, and the
// button has the focus again. On a narrow screen it stands on the bottom edge.
import { helpIndex, node } from "./workbench.js";

const narrow = matchMedia("(max-width: 40rem)");

// popover returns { element, close(), place() }; the caller appends element
// near anchor. opening is called each time before it shows, to draw it.
export function popover(anchor, { label, className = "", opening } = {}) {
  const element = node("div", "", "pop" + (className ? " " + className : ""));
  element.popover = "auto";
  element.setAttribute("role", "dialog");
  element.setAttribute("aria-label", label);
  element.tabIndex = -1;
  anchor.popoverTargetElement = element;
  anchor.setAttribute("aria-haspopup", "dialog");
  anchor.setAttribute("aria-expanded", "false");

  const open = () => element.matches(":popover-open");

  function place() {
    if (!open()) return;
    element.style.left = element.style.top = element.style.maxHeight = "";
    if (narrow.matches) return;
    const box = anchor.getBoundingClientRect();
    const below = innerHeight - box.bottom - 12;
    const above = box.top - 12;
    const height = element.offsetHeight;
    element.style.left = Math.max(8, Math.min(box.left, innerWidth - element.offsetWidth - 8)) + "px";
    if (height > below && height > above) {
      // Neither side holds it (a zoomed or short window): it takes the height
      // of the window, over its button.
      element.style.maxHeight = innerHeight - 16 + "px";
      element.style.top = Math.max(8, innerHeight - height - 8) + "px";
      return;
    }
    element.style.top = (height <= below ? box.bottom + 4 : box.top - 4 - height) + "px";
  }

  anchor.addEventListener("click", event => {
    // Shown and placed in one turn, so that it is never painted elsewhere.
    event.preventDefault();
    if (open()) {
      element.hidePopover();
      return;
    }
    opening?.();
    element.showPopover();
    place();
    (element.querySelector("[autofocus], [data-first]") || element).focus({ preventScroll: true });
  });
  const follow = event => {
    if (!element.isConnected) removeEventListener("scroll", follow, true);
    else if (!element.contains(event.target)) place();
  };
  element.addEventListener("toggle", event => {
    const shown = event.newState === "open";
    anchor.setAttribute("aria-expanded", String(open()));
    if (shown) {
      addEventListener("scroll", follow, true);
      addEventListener("resize", place);
    } else {
      removeEventListener("scroll", follow, true);
      removeEventListener("resize", place);
      if (document.activeElement === document.body) anchor.focus({ preventScroll: true });
    }
  });
  // The keys of the page (digits, "/", Escape for the side panel) are not for
  // what is typed in here.
  element.addEventListener("keydown", event => event.stopPropagation());
  element.addEventListener("focusout", event => {
    const next = event.relatedTarget;
    if (next && next !== anchor && !element.contains(next) && open()) element.hidePopover();
  });

  return {
    element,
    place,
    close() {
      if (!open()) return;
      element.hidePopover();
      anchor.focus({ preventScroll: true });
    },
  };
}

// term is a word of the page that says in one sentence what it means, with the
// way to the list of words. word is a heading of web/help/glossary.md.
export function term(word, label = word) {
  const box = node("span", "", "term-box");
  const trigger = node("button", label, "term");
  trigger.type = "button";
  const say = node("p");
  const pop = popover(trigger, {
    label: "名词解释：" + word, className: "term-pop",
    opening() {
      say.textContent = "正在读取…";
      helpIndex().then(index => {
        const entry = index.articles.find(item => item.id === "glossary")?.sections.find(item => item.title === word);
        say.textContent = entry?.first || "名词表里还没有这个词。";
        pop.place();
      }, error => { say.textContent = error.message; });
    },
  });
  const more = node("a", "名词表");
  more.href = "#help/glossary/" + encodeURIComponent(word);
  more.dataset.help = "glossary/" + word;
  pop.element.append(node("strong", word), say, more);
  box.append(trigger, pop.element);
  return box;
}
