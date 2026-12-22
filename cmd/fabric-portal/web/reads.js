// What several panels read and show about a contract: its releases, the names
// of its operations and what changes from one revision to another.
import { changeWords } from "./compare.js";
import { api, assetPath, button, list, node, revisionPath, segment } from "./workbench.js";

export const readReleases = async (productID, assetID, signal) =>
  (await list(assetPath(productID, assetID) + "/releases", signal)).toSorted((a, b) => Date.parse(b.prepared_at) - Date.parse(a.prepared_at));

// The names of the operations of a revision, by method and operationId for
// the routes. The map fills once the contract was read, and stays empty where
// it cannot be.
export function operationNames(productID, assetID, revisionID) {
  const names = new Map();
  if (revisionID) {
    names.ready = api(revisionPath(productID, assetID, revisionID) + "/reference").then(contract => {
      for (const item of contract.operations || []) {
        names.set(item.method + " " + item.operation_id, item);
        names.set(item.method + " " + item.path, item);
      }
    }, () => {});
  }
  return names;
}

export function compareRevisions(productID, assetID, from, to, signal) {
  return api(revisionPath(productID, assetID, to) + "/compatibility?baseline_revision_id=" + segment(from), { signal });
}

export function section(title, ...content) {
  const box = node("section", "", "sec");
  box.append(node("h3", title), ...content);
  return box;
}

const listed = 6;
const gravity = ["BREAKING", "RISKY", "UNKNOWN", "COMPATIBLE"];
const rank = change => gravity.indexOf(change.classification);

// changesSection lists what going from one revision to another changes. It
// says so where that cannot be read. comparison is the promise of it, or null
// where there is nothing to compare with. What breaks callers comes first, and
// a long list is cut short until it is asked for whole.
export function changesSection(comparison, { back = false, none = "这里还没有版本，没有可以对比的。" } = {}) {
  const list = node("ul", "", "changes-list");
  list.setAttribute("aria-live", "polite");
  const box = section(back ? "换过去会退回的改动" : "改动", list);
  const line = text => {
    const item = node("li");
    item.append(node("p", text, "mut"));
    list.append(item);
  };
  if (!comparison) {
    line(none);
    return box;
  }
  line("正在对比…");
  comparison.then(result => {
    list.replaceChildren();
    if (!result) return line("两边是同一份契约，接口没有差别。");
    const changes = result.changes.toSorted((a, b) => rank(a) - rank(b));
    const draw = change => {
      const words = changeWords(change);
      const item = node("li");
      const text = node("div");
      text.append(node("p", words.text));
      if (words.where) text.append(node("p", words.where, "mut where"));
      // Going back, what the comparison calls removed is what is given up.
      item.append(node("span", words.tag, "tag " + words.tone), text);
      return item;
    };
    // One or two more are shown at once: a button would take the same room.
    const first = changes.length > listed + 2 ? listed : changes.length;
    list.append(...changes.slice(0, first).map(draw));
    if (changes.length > first) {
      const item = node("li");
      const more = button("还有 " + (changes.length - first) + " 处，显示全部", "small");
      more.onclick = () => {
        const rest = changes.slice(first).map(draw);
        rest[0].tabIndex = -1;
        item.replaceWith(...rest);
        rest[0].focus({ preventScroll: true });
      };
      item.append(more);
      list.append(item);
    }
    if (!result.changes.length) line("没有影响调用方的改动。");
    if (result.truncated) line("改动太多，这里只列出了一部分。");
  }, error => {
    list.replaceChildren();
    line("读不到两个版本的差别：" + error.message);
  });
  return box;
}
