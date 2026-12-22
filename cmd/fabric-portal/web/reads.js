// What several panels read and show about a contract: its releases, the names
// of its operations and what changes from one revision to another.
import { changeWords } from "./compare.js";
import { api, assetPath, list, node, revisionPath, segment } from "./workbench.js";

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

// changesSection lists what going from one revision to another changes. It
// says so where that cannot be read. comparison is the promise of it, or null
// where there is nothing to compare with.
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
    for (const change of result.changes) {
      const words = changeWords(change);
      const item = node("li");
      const text = node("div");
      text.append(node("p", words.text));
      if (words.where) text.append(node("p", words.where, "mut where"));
      // Going back, what the comparison calls removed is what is given up.
      item.append(node("span", words.tag, "tag " + words.tone), text);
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
