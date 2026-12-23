// A box of code that is written in: a textarea whose letters are clear, over a
// coloured copy of what it holds. The two share one cell and one set of type
// rules, and the box around them scrolls both.
import { errorLine, lineRuns } from "./code-model.js";
import { paintLimit, painted } from "./code-view.js";
import { node } from "./workbench.js";

// language names the language of a source, or is asked for it at every draw.
export function codeEditor({ label, language = "", placeholder = "" }) {
  const box = node("div", "", "code-box code-editor");
  const scroll = node("div", "", "editor-scroll");
  const cell = node("div", "", "editor-cell");
  const gutter = node("div", "", "editor-gutter");
  gutter.setAttribute("aria-hidden", "true");
  const layer = node("div", "", "editor-text");
  const copy = node("pre");
  copy.setAttribute("aria-hidden", "true");
  const input = node("textarea");
  input.spellcheck = false;
  input.wrap = "off";
  input.placeholder = placeholder;
  input.setAttribute("aria-label", label);
  layer.append(copy, input);
  cell.append(gutter, layer);
  scroll.append(cell);
  box.append(scroll);

  // The lines on show, as keys, so that only those that changed are redrawn.
  let shown = [];
  let numbered = "";
  let bad = 0;

  function number() {
    const count = shown.length || 1;
    const mark = bad <= count ? bad : 0;
    if (numbered === count + ":" + mark) return;
    numbered = count + ":" + mark;
    const lines = Array.from({ length: count }, (_, index) => index + 1);
    if (!mark) {
      gutter.textContent = lines.join("\n");
      return;
    }
    gutter.replaceChildren(lines.slice(0, mark - 1).map(line => line + "\n").join(""), node("span", String(mark), "editor-bad"),
      lines.slice(mark).map(line => "\n" + line).join(""));
  }

  function draw() {
    const source = input.value;
    const plain = source.length > paintLimit;
    box.classList.toggle("plain", plain);
    const lines = plain ? [] : lineRuns(source, typeof language === "function" ? language(source) : language);
    const keys = lines.map(runs => runs.map(run => run.join("\u0000")).join("\u0001"));
    let head = 0;
    while (head < keys.length && head < shown.length && keys[head] === shown[head]) head++;
    let tail = 0;
    while (tail < keys.length - head && tail < shown.length - head && keys.at(-1 - tail) === shown.at(-1 - tail)) tail++;
    for (let index = shown.length - tail - 1; index >= head; index--) copy.children[index].remove();
    const fresh = document.createDocumentFragment();
    for (const runs of lines.slice(head, lines.length - tail)) {
      const line = node("div");
      line.append(...runs.map(painted), "\n");
      fresh.append(line);
    }
    copy.insertBefore(fresh, copy.children[head] || null);
    shown = keys;
    number();
  }

  // reveal scrolls the box to the caret: the textarea is as large as its text,
  // so it is the box around it that has to move.
  function reveal() {
    if (!input.clientWidth || box.classList.contains("plain")) return;
    input.scrollTop = input.scrollLeft = 0;
    const before = input.value.slice(0, input.selectionDirection === "backward" ? input.selectionStart : input.selectionEnd).split("\n");
    const line = copy.children[before.length - 1];
    if (!line) return;
    let column = before.at(-1).length;
    const texts = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    let text = texts.nextNode();
    while (text && column > text.length) {
      column -= text.length;
      text = texts.nextNode();
    }
    if (!text) return;
    const range = document.createRange();
    range.setStart(text, column);
    const caret = range.getBoundingClientRect();
    const view = scroll.getBoundingClientRect();
    const left = view.left + gutter.offsetWidth + 8;
    const right = view.left + scroll.clientWidth - 16;
    const bottom = view.top + scroll.clientHeight - 4;
    if (before.at(-1).length === 0) scroll.scrollLeft = 0;
    else if (caret.left < left) scroll.scrollLeft -= left - caret.left;
    else if (caret.left > right) scroll.scrollLeft += caret.left - right;
    if (caret.top < view.top) scroll.scrollTop -= view.top - caret.top + 4;
    else if (caret.bottom > bottom) scroll.scrollTop += caret.bottom - bottom;
  }

  // Several inputs of one frame, as some ways of inserting text make one a
  // line, are painted once.
  let due = 0;
  input.addEventListener("input", () => {
    bad = 0;
    due ||= requestAnimationFrame(() => {
      due = 0;
      draw();
      reveal();
    });
  });
  // The text an input method is composing is marked over, so the textarea
  // shows its own letters until the input method is done.
  input.addEventListener("compositionstart", () => box.classList.add("composing"));
  input.addEventListener("compositionend", () => box.classList.remove("composing"));
  input.addEventListener("keyup", event => {
    if (/^(?:Arrow|Home|End|Page)/.test(event.key)) reveal();
  });
  draw();

  return {
    box,
    input,
    get value() {
      return input.value;
    },
    set value(source) {
      input.value = source;
      bad = 0;
      draw();
      scroll.scrollTop = scroll.scrollLeft = 0;
    },
    // draw paints again what has not changed but reads as another language.
    draw,
    // fault marks the line a parser's message points at and returns it, or 0.
    fault(message) {
      bad = message ? errorLine(message, input.value) : 0;
      number();
      return bad;
    },
    focus: () => input.focus(),
  };
}
