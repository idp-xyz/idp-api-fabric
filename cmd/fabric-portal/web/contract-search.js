// The palette's group of operations found by what their contracts say. Each
// product the caller reads is asked on its own (searchContracts); the server
// decides what is searched. Loaded at the first search.
import { readsProduct } from "./access.js";
import { atWords, markRuns, searchWords, writeRoute } from "./contract-model.js";
import { pooled } from "./pool.js";
import { api, methodTag, node, productPath } from "./workbench.js";

const perProduct = 20;
const shownAtMost = 30;
const environments = { production: "生产", sandbox: "沙箱" };
const actions = { PUBLISH: "发布", SUBSCRIBE: "订阅", SEND: "发送", RECEIVE: "接收", CHANNEL: "频道" };
const parts = { tag: "标签", operation_id: "接口标识" };

const versionWords = hit => hit.release
  ? [hit.release.version, [...new Set(hit.release.destinations.map(item => environments[item.environment] || item.environment))].join("、")]
    .join(" · ")
  : "草稿 " + hit.revision.revision_sequence;

// whereOf is the field of a match as the address of the contract view says it.
const whereOf = match => (match.in === "response" ? match.status : match.in) + "/" + (match.field || "");

function go(hash) {
  // The same address again points the field out again.
  if (location.hash === hash) dispatchEvent(new HashChangeEvent("hashchange"));
  else location.hash = hash;
}

function result(hit, productID, productName, words) {
  const marked = text => markRuns(text, words).map(([mark, part]) => mark ? node("mark", part) : part);
  const event = hit.asset.api_kind === "EVENT";
  const method = event ? node("span", actions[hit.method] || "事件", "reference-method") : methodTag(hit.method);
  const main = node("span", "", "found-words");
  const name = node("span", "", "found-name");
  const path = node("code", "", "found-path");
  path.append(...marked(hit.path));
  if (hit.summary) name.append(...marked(hit.summary));
  main.append(hit.summary ? name : path, ...hit.summary ? [path] : []);
  const lines = hit.matched.flatMap(match => {
    if (match.in === "operation") return parts[match.part] ? [[parts[match.part], match.text]] : [];
    return [[atWords(match.in === "response" ? match.status : match.in), match.field || "", match.description || ""]];
  });
  for (const [where, ...texts] of lines.slice(0, 2)) {
    const line = node("span", where, "found-why");
    for (const text of texts) if (text) line.append(" ", ...marked(text));
    main.append(line);
  }
  const from = node("small", "", "found-from");
  from.append(node("span", (productName ? productName + " · " : "") + hit.asset.display_name), node("span", versionWords(hit)));

  const field = hit.matched.find(match => match.in !== "operation" && match.in !== "message");
  const hash = writeRoute({
    productID, assetID: hit.asset.api_asset_id,
    to: hit.release ? "release:" + hit.release.release_id : "revision:" + hit.revision.revision_id,
    op: hit.method + " " + hit.path, at: field ? whereOf(field) : "", tab: event ? "source" : "",
  });
  return { content: [method, main, from], run: () => go(hash) };
}

export async function searchContracts(context, text, signal) {
  const products = context.products().filter(product => readsProduct(context.caller(product.product_id)));
  const query = "/contract-search?limit=" + perProduct + "&q=" + encodeURIComponent(text);
  const answers = await pooled(products, product => api(productPath(product.product_id) + query, { signal }).then(
    value => ({ value }), error => ({ error })));
  signal.throwIfAborted();
  const words = searchWords(text);
  const found = answers.map(({ value }, index) => (value?.items || []).map(hit =>
    result(hit, products[index].product_id, products.length > 1 ? products[index].display_name : "", words)));
  // The best of each product first: their ranks do not compare.
  const items = [];
  for (let rank = 0; rank < perProduct; rank++) {
    for (const list of found) if (list[rank]) items.push(list[rank]);
  }
  const notes = answers.flatMap(({ error }, index) =>
    error ? ["「" + products[index].display_name + "」没有搜成：" + error.message] : []);
  if (answers.some(answer => answer.value?.indexing)) notes.push("还有一些契约在建索引，过一会儿再搜能找到更多。");
  if (items.length > shownAtMost) notes.push("只列出前 " + shownAtMost + " 个，多输几个词可以缩小范围。");
  return { items: items.slice(0, shownAtMost), notes };
}
