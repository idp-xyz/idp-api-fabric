// The board data of every product the caller can see, read from
// getReleaseBoard page after page. What was read stays on show while it is
// read again. One store serves every view.
import { readsProduct } from "./access.js";
import { pooled } from "./pool.js";
import { retired } from "./asset-model.js";
import { offered } from "./board-model.js";
import { productPath, segment } from "./workbench.js";

// readBoard reads every page of one product's board.
async function readBoard(api, productID, signal) {
  const items = [];
  const destinations = new Map();
  const seen = new Set();
  let token = "";
  do {
    const page = await api(productPath(productID) + "/release-board?include_retired=true&page_size=100" + (token ? "&page_token=" + segment(token) : ""), { signal });
    items.push(...page.items);
    for (const item of page.destinations) destinations.set(item.kind + " " + item.target_id + " " + (item.api_asset_id || ""), item);
    token = page.next_page_token || "";
    if (token && seen.has(token)) throw new Error("列表分页无法继续，请刷新后重试。");
    seen.add(token);
  } while (token);
  const all = [...destinations.values()];
  // Retired APIs are kept apart: only who asks for them lists them.
  const live = items.filter(item => !retired(item.asset));
  return { items: live, retired: items.filter(item => retired(item.asset)), destinations: offered(items, all), removed: all.filter(item => item.disabled).map(item => item.target_id) };
}

export function boardStore({ api, context }) {
  const products = new Map();
  const listeners = new Set();
  let started = false;
  let readAt = 0;
  const notify = () => listeners.forEach(listener => listener());

  async function read(product) {
    const id = product.product_id;
    const before = products.get(id);
    const ticket = Symbol(id);
    products.set(id, { items: [], retired: [], destinations: [], ...before, product, loading: true, ticket });
    notify();
    let next;
    try {
      next = { ...await readBoard(api, id, context.signal), status: "ready", error: "" };
    } catch (error) {
      if (context.signal?.aborted) return;
      const denied = error.status === 403 || error.status === 404;
      next = { status: denied ? "denied" : "error", error: error.message };
      // What could be read before stays, marked as old.
      if (denied) Object.assign(next, { items: [], retired: [], destinations: [] });
    }
    if (products.get(id)?.ticket !== ticket) return;
    products.set(id, { ...products.get(id), ...next, loading: false, read: true });
    notify();
  }

  // refresh reads one product again, or all of them, no more than four at once.
  async function refresh(productID) {
    started = true;
    readAt = Date.now();
    const wanted = context.products().filter(item => readsProduct(context.caller(item.product_id)));
    for (const id of products.keys()) {
      if (!wanted.some(item => item.product_id === id)) products.delete(id);
    }
    await pooled(productID ? wanted.filter(item => item.product_id === productID) : wanted, read);
    notify();
  }

  document.addEventListener("visibilitychange", () => {
    if (started && !document.hidden && Date.now() - readAt > 3000) refresh();
  });

  return {
    refresh,
    ensure() { if (!started) refresh(); },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // The products on the board, in the order the caller's list has them.
    state: () => context.products().map(item => products.get(item.product_id)).filter(Boolean),
    product: id => products.get(id),
    // One API by its identifier, retired or not.
    asset(productID, assetID) {
      const found = products.get(productID);
      const named = item => item.asset.api_asset_id === assetID;
      return found?.items.find(named) || found?.retired.find(named);
    },
  };
}
