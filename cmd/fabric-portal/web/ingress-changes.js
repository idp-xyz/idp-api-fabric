// What a publication to an ingress changes for callers, from the server's
// preview (ADR-0010): what opens and closes, what stands against it, and the
// routes written by hand that would close, each to be agreed to. Loaded with
// the first plan that goes to an ingress.
import { pagedList } from "./board-panels.js";
import { closureOf, previewBase, previewSummary, previewVerdict, problemWords, splitClosure } from "./ingress-model.js";
import { section } from "./reads.js";
import { pathCode } from "./ui.js";
import { term } from "./popover.js";
import { api, button, howTo, loading, methodTag, node, slotRequest } from "./workbench.js";

// interfaceRow is one method and path, with what the contract calls it.
export function interfaceRow(item) {
  const line = node("li");
  const text = node("div");
  text.append(pathCode(item.path));
  if (item.summary) text.append(node("p", item.summary, "mut"));
  // A problem of a whole path names no method.
  line.append(...item.method ? [methodTag(item.method)] : [], text);
  return line;
}

// interfaceList lists interfaces, in pages and with a search box where there
// are many.
export function interfaceList(items, label) {
  const list = pagedList({
    label, placeholder: "按路径、方法或名称找", words: item => item.method + " " + item.path + " " + (item.summary || ""), render: interfaceRow,
  });
  list.element.classList.add("interfaces");
  list.draw(items);
  return list.element;
}

function folded(title, content, open = true) {
  const box = node("details", "", "fold");
  box.open = open;
  box.append(node("summary", title), content);
  return box;
}

// problemList says what is wrong once for each reason, with where it is.
export function problemList(problems, count = problems.length) {
  const box = node("div", "", "warn problems");
  box.append(node("strong", "发不上去：" + Math.max(count, 1) + " 个问题"));
  const reasons = new Map();
  for (const item of problems) reasons.set(item.reason, [...reasons.get(item.reason) || [], item]);
  for (const [reason, found] of reasons) {
    const { wrong, todo } = problemWords(reason);
    const group = node("div");
    group.append(node("p", wrong, "problem-what"), node("p", todo + "。", "mut"), howTo("gateway"));
    const placed = found.filter(item => item.path);
    if (placed.length) group.append(interfaceList(placed, wrong));
    box.append(group);
  }
  if (count > problems.length) box.append(node("p", "问题太多，这里只列出了 " + problems.length + " 个。", "mut"));
  return box;
}

// closureList asks for every route written by hand that would close. ticked
// keeps what was agreed to, across its pages.
function closureList(closures, ticked, changed) {
  const box = node("fieldset", "", "sec closures");
  box.append(node("legend", "会关掉网关上手写的 " + closures.length + " 条路由"),
    node("p", "它们现在有人能调用，这份契约里没有。逐条同意后才能发布；要保留就把它们补进契约。", "mut"), term("手写路由", "手写路由是什么"));
  const check = (words, checked, change) => {
    const label = node("label", "", "check-row");
    const input = node("input");
    input.type = "checkbox";
    input.checked = checked;
    input.onchange = () => change(input.checked);
    label.append(input, words);
    return { label, input };
  };
  const all = check(node("span", "全部同意关掉"), false, on => {
    for (const item of closures) {
      if (on) ticked.add(item);
      else ticked.delete(item);
    }
    draw();
    changed();
  });
  all.input.dataset.f = "closure-all";
  const list = pagedList({ label: "要关掉的手写路由", placeholder: "按路径或方法找", words: item => item, render: item => {
    const { method, path } = splitClosure(item);
    const words = node("span", "", "closure");
    words.append(node("span", "同意关掉", "visually-hidden"), methodTag(method), pathCode(path));
    const one = check(words, ticked.has(item), on => {
      if (on) ticked.add(item);
      else ticked.delete(item);
      sync();
      changed();
    });
    one.input.dataset.f = "closure-" + item;
    const line = node("li");
    line.append(one.label);
    return line;
  } });
  function sync() {
    const agreed = closures.filter(item => ticked.has(item)).length;
    all.input.checked = agreed === closures.length;
    all.input.indeterminate = agreed > 0 && agreed < closures.length;
  }
  function draw() {
    list.draw(closures);
    sync();
  }
  draw();
  if (closures.length > 1) box.append(all.label);
  box.append(list.element);
  return box;
}

export const readPreview = (path, request, signal) => api(path + "/preview", { data: request, signal });

// ingressChanges is the section of a plan about one ingress destination.
// request names the revision or release; agreed and refused are routes
// written by hand, those already agreed to and those a refusal named.
export function ingressChanges({ productID, assetID, dest, name, request, signal, agreed = [], refused = [], changed }) {
  const path = slotRequest(productID, dest, assetID);
  const body = node("div", "", "ingress-changes");
  const element = section("对调用方的变化（" + name + "）", body);
  element.classList.add("changes-for-callers");
  const ticked = new Set(agreed);
  let preview;
  let state = "loading";
  let closures = refused;

  async function read() {
    state = "loading";
    const wait = loading("正在算对调用方的变化…");
    wait.setAttribute("role", "status");
    body.replaceChildren(wait);
    changed();
    try {
      preview = await readPreview(path, request, signal);
    } catch (error) {
      if (signal.aborted) return;
      state = "unread";
      const line = node("p", "读不到这次的变化：" + error.message + " 仍然可以提交，由服务端判断。", "notice error");
      const again = button("再读一次", "small", "refresh");
      again.onclick = read;
      body.replaceChildren(line, again, ...closures.length ? [closureList(closures, ticked, changed)] : []);
      changed();
      return;
    }
    if (signal.aborted) return;
    state = "read";
    closures = [...new Set([...preview.handwritten_closures, ...refused])];
    draw();
    changed();
  }

  function draw() {
    const verdict = previewVerdict({ ...preview, handwritten_closures: closures }, ticked);
    const summary = node("p", "", "change-summary");
    summary.setAttribute("role", "status");
    summary.append(node("strong", previewSummary(preview)), node("span", previewBase(preview), "mut"));
    const parts = [summary];
    if (verdict.count) parts.push(problemList(verdict.problems, verdict.count));
    if (closures.length) parts.push(closureList(closures, ticked, changed));
    // What is asked about above is not listed a second time.
    const asked = new Set(closures);
    const closed = preview.closed.filter(item => !asked.has(closureOf(item)));
    if (closed.length) parts.push(folded("关掉 " + closed.length + " 个", interfaceList(closed, "关掉的接口")));
    if (preview.opened.length) parts.push(folded("新开 " + preview.opened.length + " 个", interfaceList(preview.opened, "新开的接口")));
    body.replaceChildren(...parts);
  }

  read();
  return {
    element,
    operationCount: () => preview?.operation_count,
    // why is what keeps the publication from being sent, or "".
    why: () => state === "loading" ? "" : previewVerdict(state === "read"
      ? { ...preview, handwritten_closures: closures }
      : { problems: [], problem_count: 0, handwritten_closures: closures }, ticked).why,
    closures: () => closures.filter(item => ticked.has(item)),
  };
}
