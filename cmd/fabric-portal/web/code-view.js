// A box of code, dark in either colour scheme: a title, whatever chooses what
// it shows, a copy button, and the source coloured by its language.
import { tokens } from "./code-model.js";
import { copyButton, node } from "./workbench.js";

// A longer source is shown plain. A turn draws so many coloured spans, and the
// rest of a long source follows turn by turn, so that none holds the page up.
export const paintLimit = 60_000;
const turnSpans = 800;

export const jsonMedia = media => /^application\/(?:[^;]*\+)?json\s*(?:;|$)/i.test(media);

export const painted = ([kind, text]) => kind ? node("span", text, "tok-" + kind) : text;

// paint puts the source into code. Its textContent is the source exactly at
// every moment, which is what gets copied and selected.
function paint(code, source, language) {
  const rest = document.createTextNode(source);
  code.replaceChildren(rest);
  if (source.length > paintLimit) return;
  const runs = tokens(source, language);
  let next = 0;
  let done = 0;
  const turn = () => {
    // Something else is shown by now.
    if (rest.parentNode !== code) return;
    const drawn = document.createDocumentFragment();
    for (let spans = 0; next < runs.length && spans < turnSpans; next++) {
      const [kind, text] = runs[next];
      drawn.append(painted(runs[next]));
      done += text.length;
      if (kind) spans++;
    }
    rest.data = source.slice(done);
    rest.before(drawn);
    if (next < runs.length) setTimeout(turn);
    else rest.remove();
  };
  turn();
}

// codeView is a box that show fills; none says in words why there is no code.
// key names its controls, so that they keep the focus across a redraw.
export function codeView({ title, tag = "span", controls = [], key = "" }) {
  const box = node("div", "", "code-box");
  const head = node("div", "", "code-head");
  const tools = node("div", "", "code-controls");
  tools.append(...controls);
  const code = node("code");
  const copy = copyButton("复制", () => code.textContent, code);
  copy.append(node("span", title, "visually-hidden"));
  const sub = node("div", "", "code-sub");
  sub.hidden = true;
  const note = node("p", "", "code-note");
  note.setAttribute("role", "status");
  const pre = node("pre");
  pre.tabIndex = 0;
  pre.setAttribute("role", "region");
  pre.append(code);
  if (key) {
    copy.dataset.f = key + "-copy";
    pre.dataset.f = key + "-code";
  }
  head.append(node(tag, title, "code-title"), tools, copy);
  box.append(head, sub, note, pre);

  function show(source, language, { name = title, remark = "" } = {}) {
    pre.hidden = copy.hidden = false;
    note.textContent = remark;
    pre.setAttribute("aria-label", name);
    paint(code, source, language);
    pre.scrollTop = pre.scrollLeft = 0;
  }
  function none(words) {
    pre.hidden = copy.hidden = true;
    code.textContent = "";
    note.textContent = words;
  }
  return { box, sub, show, none };
}
