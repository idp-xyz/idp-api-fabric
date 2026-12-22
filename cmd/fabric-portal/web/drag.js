// Drag and drop of anything marked data-drag onto anything marked data-drop,
// by pointer (mouse, pen and touch) or by keyboard: Space picks up, the arrow
// keys choose a destination, Enter drops, Escape gives up. A view registers
//   {source(element) → payload or null,
//    check(payload, target) → null (not a destination at all)
//        or {ok, text}: what dropping there does, or why it cannot,
//    drop(payload, target)}
// A destination names itself for screen readers with data-name.
import { node } from "./workbench.js";

export function createDrag({ ghost, hint, announce, scroller }) {
  const kinds = new Set();
  const ended = new Set();
  let drag; // by pointer
  let carry; // by keyboard
  let frame;

  const targets = () => [...document.querySelectorAll("[data-drop]")];

  function find(element) {
    for (const kind of kinds) {
      const payload = kind.source(element);
      if (payload) return { kind, payload };
    }
    return null;
  }

  function mark(held) {
    document.body.classList.add("dragging");
    return targets().filter(target => {
      const ok = Boolean(held.kind.check(held.payload, target)?.ok);
      target.classList.toggle("can", ok);
      return ok;
    });
  }

  function clear() {
    document.body.classList.remove("dragging");
    for (const target of targets()) target.classList.remove("can", "over");
    ghost.hidden = true;
    ghost.replaceChildren();
    hint.hidden = true;
    cancelAnimationFrame(frame);
    // A view that held back while something was in the air catches up.
    queueMicrotask(() => ended.forEach(listener => listener()));
  }

  // The page scrolls while the pointer rests near its top or bottom.
  function autoscroll() {
    if (!drag?.moved) return;
    const box = scroller.getBoundingClientRect();
    if (drag.clientY > box.bottom - 56) scroller.scrollTop += 10;
    else if (drag.clientY < box.top + 56) scroller.scrollTop -= 10;
    hover();
    frame = requestAnimationFrame(autoscroll);
  }

  function hover() {
    const target = document.elementFromPoint(drag.clientX, drag.clientY)?.closest("[data-drop]");
    ghost.style.transform = "translate(" + Math.min(drag.clientX + 10, innerWidth - 200) + "px," + (drag.clientY + 8) + "px)";
    if (target === drag.target) return;
    drag.target?.classList.remove("over");
    drag.target = target;
    const answer = target ? drag.kind.check(drag.payload, target) : null;
    if (answer?.ok) target.classList.add("over");
    const words = ghost.querySelector("p");
    words.hidden = !answer?.text;
    words.textContent = answer?.text || "";
    words.classList.toggle("no", answer ? !answer.ok : false);
  }

  function finish(dropping) {
    if (!drag) return;
    const held = drag;
    drag = undefined;
    if (!held.moved) return;
    // The click that ends a drag is not a click.
    const swallow = event => {
      event.stopPropagation();
      event.preventDefault();
    };
    addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => removeEventListener("click", swallow, { capture: true }));
    clear();
    const target = held.target;
    const answer = dropping && target?.isConnected ? held.kind.check(held.payload, target) : null;
    if (answer?.ok) held.kind.drop(held.payload, target);
    else if (answer?.text) say("没有放下：" + answer.text);
    else announce("已放回");
  }

  document.addEventListener("pointerdown", event => {
    if (carry) cancel();
    const element = event.target.closest("[data-drag]");
    if (!element || event.button) return;
    const held = find(element);
    if (held) drag = { ...held, element, x: event.clientX, y: event.clientY, id: event.pointerId, moved: false };
  });
  document.addEventListener("pointermove", event => {
    if (!drag || drag.id !== event.pointerId) return;
    drag.clientX = event.clientX;
    drag.clientY = event.clientY;
    if (!drag.moved) {
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return;
      drag.moved = true;
      mark(drag);
      const picked = node("span", drag.element.textContent, "chip");
      const words = node("p");
      words.hidden = true;
      ghost.replaceChildren(picked, words);
      ghost.hidden = false;
      frame = requestAnimationFrame(autoscroll);
    }
    hover();
  });
  document.addEventListener("pointerup", event => {
    if (drag?.id === event.pointerId) finish(true);
  });
  document.addEventListener("pointercancel", event => {
    if (drag?.id === event.pointerId) finish(false);
  });
  // The browser's own dragging of a button's text would take the pointer away.
  document.addEventListener("dragstart", event => {
    if (event.target.closest?.("[data-drag]")) event.preventDefault();
  });

  function cancel(words = "已取消") {
    if (!carry) return;
    carry = undefined;
    clear();
    announce(words);
  }

  function aim() {
    carry.targets.forEach((target, index) => target.classList.toggle("over", index === carry.at));
    const target = carry.targets[carry.at];
    target.scrollIntoView({ block: "nearest" });
    const answer = carry.kind.check(carry.payload, target);
    const where = target.dataset.name ? target.dataset.name + "。" : "";
    hint.textContent = answer.text + "？回车确定，方向键换一个，Esc 取消";
    hint.hidden = false;
    announce(where + answer.text + "，第 " + (carry.at + 1) + " 个，共 " + carry.targets.length + " 个。回车确定，Esc 取消");
  }

  // say shows and announces why nothing happened, for a moment.
  let said;
  function say(text) {
    hint.textContent = text;
    hint.hidden = false;
    announce(text);
    clearTimeout(said);
    said = setTimeout(() => { if (!carry) hint.hidden = true; }, 4000);
  }

  function lift(element) {
    const held = find(element);
    if (!held) return false;
    const places = mark(held);
    if (!places.length) {
      clear();
      const reason = targets().map(target => held.kind.check(held.payload, target)).find(answer => answer && !answer.ok && answer.text);
      say("没有可以放的地方" + (reason ? "：" + reason.text : ""));
      return true;
    }
    carry = { ...held, element, targets: places, at: 0 };
    aim();
    return true;
  }

  // In the capture phase, so that while something is held the keys mean only that.
  addEventListener("keydown", event => {
    if (drag?.moved && event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      finish(false);
      return;
    }
    if (carry) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const count = carry.targets.length;
      if (["ArrowRight", "ArrowDown", "Tab"].includes(event.key) && !(event.key === "Tab" && event.shiftKey)) {
        carry.at = (carry.at + 1) % count;
        aim();
      } else if (["ArrowLeft", "ArrowUp", "Tab"].includes(event.key)) {
        carry.at = (carry.at + count - 1) % count;
        aim();
      } else if (event.key === "Enter" || event.key === " ") {
        const held = carry;
        const target = held.targets[held.at];
        carry = undefined;
        clear();
        held.kind.drop(held.payload, target);
      } else if (event.key === "Escape") cancel();
      return;
    }
    if (event.key === " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const element = event.target.closest?.("[data-drag]");
      if (element && lift(element)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }
  }, true);
  // A button clicks when Space is released; a picked-up one must not.
  addEventListener("keyup", event => {
    if (event.key === " " && event.target.closest?.("[data-drag]")) event.preventDefault();
  }, true);
  addEventListener("blur", () => {
    finish(false);
    cancel();
  });

  return {
    register(kind) {
      kinds.add(kind);
      return () => kinds.delete(kind);
    },
    onEnd(listener) {
      ended.add(listener);
      return () => ended.delete(listener);
    },
    get active() { return Boolean(drag?.moved || carry); },
  };
}
