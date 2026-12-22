// What happened across the products the caller sees, newest first and grouped
// by day. Each product is read page by page from listProductActivity; the
// filters of API and kind are the server's, that of the person looks only at
// what was read.
import { readsProduct } from "./access.js";
import { activityKinds, activityWords, canGoBack, dayLabel, mergeActivity, peopleOf, personKey } from "./activity-model.js";
import { blockedBy, destinationName, placementOf, publishable, servedRelease } from "./board-model.js";
import { pooled } from "./pool.js";
import { readReleases } from "./reads.js";
import { api, button, icon, node, productPath, segment, timestamp } from "./workbench.js";

const chosen = { product: "", asset: "", kind: "", person: "" };
const pageSize = 50;
const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function setup(context) {
  context.palette.register(() => context.board.state().flatMap(state => state.items.map(item => ({
    title: "看 " + item.asset.display_name + " 的动态", hint: state.product.display_name, icon: "activity",
    keywords: "dongtai " + item.asset.asset_key, extra: true,
    run: () => context.navigate("activity/" + state.product.product_id + "/" + item.asset.api_asset_id),
  }))));
}

function create(context) {
  const element = node("div", "", "activity-view");
  const top = node("div", "", "top");
  const select = (label, name) => {
    const control = node("select");
    control.setAttribute("aria-label", label);
    control.dataset.f = "activity-" + name;
    return control;
  };
  const productSelect = select("产品", "product");
  const assetSelect = select("API", "asset");
  const kindSelect = select("类型", "kind");
  const personSelect = select("人（只在已读到的记录里找）", "person");
  const again = button("", "ib", "refresh");
  again.setAttribute("aria-label", "刷新动态");
  again.title = "刷新";
  top.append(node("h1", "动态"), productSelect, assetSelect, kindSelect, personSelect, again);
  const notices = node("div", "", "view-notices");
  const content = node("div", "", "activity-content");
  const foot = node("div", "", "activity-foot");
  const status = node("p", "", "hint");
  status.setAttribute("role", "status");
  const more = button("再读早一些", "");
  more.dataset.f = "activity-more";
  foot.append(status, more);
  element.append(top, notices, content, foot);

  let streams = []; // {product, items, token, more, error, denied}
  let request;
  let busy = false;
  let leave = [];

  const boardItem = item => context.board.state().flatMap(state => state.items.map(entry => ({ state, entry })))
    .find(found => found.entry.asset.api_asset_id === item.api_asset_id);

  const address = (stream, token) => {
    const params = new URLSearchParams({ page_size: String(pageSize) });
    if (chosen.asset) params.set("api_asset_id", chosen.asset);
    if (chosen.kind) params.set("kind", chosen.kind);
    if (token) params.set("page_token", token);
    return productPath(stream.product.product_id) + "/activity?" + params;
  };

  async function readPage(stream, signal) {
    try {
      const page = await api(address(stream, stream.token), { signal });
      if (page.next_page_token && page.next_page_token === stream.token) throw new Error("列表分页无法继续，请刷新后重试。");
      stream.items.push(...page.items.map(item => ({ ...item, product: stream.product })));
      stream.token = page.next_page_token || "";
      stream.more = Boolean(stream.token);
      stream.error = "";
      stream.read = true;
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 403 || error.status === 404) Object.assign(stream, { denied: true, more: false, items: [] });
      else {
        stream.error = error.message;
        // Nothing read at all holds the others back by nothing.
        if (!stream.read) stream.more = false;
      }
    }
  }

  // A page may come back empty with more to read: read on until each stream
  // with more has something to stand on.
  async function settle(signal) {
    for (let round = 0; round < 10 && !signal.aborted; round++) {
      const empty = streams.filter(stream => stream.more && !stream.items.length && !stream.error);
      if (!empty.length) return;
      await pooled(empty, stream => readPage(stream, signal));
    }
  }

  async function reload() {
    request?.abort();
    request = new AbortController();
    const signal = AbortSignal.any([request.signal, context.signal]);
    const products = context.products().filter(item => !chosen.product || item.product_id === chosen.product);
    // Activity is read by those who read the board. Nothing is asked for the
    // products where the caller's roles already say no.
    streams = products.map(product => ({
      product, items: [], token: "", more: false, error: "", denied: !readsProduct(context.caller(product.product_id)), read: false,
    }));
    busy = true;
    draw();
    await pooled(streams.filter(stream => !stream.denied), stream => readPage(stream, signal));
    await settle(signal);
    if (signal.aborted) return;
    busy = false;
    draw();
  }

  async function older() {
    if (busy) return;
    const signal = AbortSignal.any([request.signal, context.signal]);
    const next = mergeActivity(streams).next.map(index => streams[index]);
    busy = true;
    draw();
    await pooled(next, stream => readPage(stream, signal));
    await settle(signal);
    if (signal.aborted) return;
    busy = false;
    draw();
  }

  async function goBack(item, control) {
    control.disabled = true;
    try {
      const releases = await readReleases(item.product.product_id, item.api_asset_id, request.signal);
      const before = releases.find(release => release.version === item.previous_version);
      const found = boardItem(item);
      const dest = found?.state.destinations.find(entry => entry.target_id === item.destination.target_id &&
        (entry.kind === "PORTAL" || entry.api_asset_id === item.api_asset_id));
      if (!before || !dest) return context.toast("读不到版本 " + item.previous_version + "，请到发布板操作。");
      context.actions.openPlan(item.product.product_id, item.api_asset_id, { assetID: item.api_asset_id, releaseID: before.release_id }, dest);
    } catch (error) {
      if (!request.signal.aborted) context.toast(error.message);
    } finally {
      control.disabled = false;
    }
  }

  function entry(item, list) {
    const found = boardItem(item);
    const dest = item.destination && found?.state.destinations.find(value => value.target_id === item.destination.target_id &&
      (value.kind === "PORTAL" || value.api_asset_id === item.api_asset_id));
    const words = activityWords(item, dest ? destinationName(dest, found.state.destinations) : "");
    const row = node("li", "", "event");
    const at = node("time", clock.format(new Date(item.occurred_at)), "mono mut");
    at.dateTime = item.occurred_at;
    at.title = timestamp(item.occurred_at);
    const mark = node("span", "", "event-mark" + (words.bad ? " bad" : ""));
    mark.append(icon(words.icon));
    const text = node("div", "", "event-text");
    const line = node("p");
    line.append(node("b", item.asset_name), node("span", " " + words.text));
    const who = [item.performed_by?.subject, context.products().length > 1 ? item.product.display_name : ""].filter(Boolean);
    text.append(line);
    if (who.length) text.append(node("p", who.join("，"), "mut"));
    const acts = node("div", "", "event-acts");
    const where = item.asset_name + " " + words.text;
    const act = (label, run, name) => {
      const control = button(label, "small");
      control.dataset.f = "activity-" + label + "-" + item.activity_id;
      control.setAttribute("aria-label", label + "：" + (name || where));
      control.onclick = () => run(control);
      acts.append(control);
    };
    if (dest) {
      act("查看", () => context.actions.openSlot(item.product.product_id, item.api_asset_id, dest));
    }
    act(item.version || item.revision_sequence ? "看版本" : "看契约",
      () => context.navigate("contract/" + item.product.product_id + "/" + item.api_asset_id));
    if (dest && publishable(dest)) {
      const placement = placementOf(found.entry, dest);
      const roles = context.roles(item.product.product_id, item.workspace_id);
      if (roles.publisher && !blockedBy(found.entry, dest, found.entry.releases?.find(release => release.version === item.previous_version)?.release_id) && canGoBack(item, list, servedRelease(placement))) {
        act("退回到此前的 " + item.previous_version, control => goBack(item, control), item.asset_name + "，" + destinationName(dest, found.state.destinations));
      }
    }
    row.append(at, mark, text, acts);
    return row;
  }

  function fillSelect(control, options, value) {
    const same = control.options.length === options.length &&
      options.every(([id, label], index) => control.options[index].value === id && control.options[index].text === label);
    if (!same) control.replaceChildren(...options.map(([id, label]) => new Option(label, id)));
    control.value = value;
  }

  function filters(items) {
    const products = context.products();
    fillSelect(productSelect, [["", "全部产品"], ...products.map(item => [item.product_id, item.display_name])], chosen.product);
    productSelect.hidden = products.length < 2;
    const assets = context.board.state().filter(state => !chosen.product || state.product.product_id === chosen.product)
      .flatMap(state => state.items.map(item => [item.asset.api_asset_id, item.asset.display_name]));
    if (chosen.asset && !assets.some(([id]) => id === chosen.asset)) assets.push([chosen.asset, items[0]?.asset_name || "所选 API"]);
    fillSelect(assetSelect, [["", "全部 API"], ...assets], chosen.asset);
    fillSelect(kindSelect, [["", "全部类型"], ...Object.entries(activityKinds)], chosen.kind);
    const people = peopleOf(items);
    if (chosen.person && !people.some(([id]) => id === chosen.person)) people.push([chosen.person, chosen.person.split("\n")[1]]);
    fillSelect(personSelect, [["", "所有人（筛已读到的）"], ...people], chosen.person);
  }

  function draw() {
    const focused = element.contains(document.activeElement) ? document.activeElement.dataset.f : "";
    const merged = mergeActivity(streams);
    filters(merged.items);
    const items = merged.items.filter(item => !chosen.person || personKey(item.performed_by) === chosen.person);

    const said = [];
    for (const stream of streams.filter(value => value.error)) {
      const line = node("p", "", "notice error");
      const retry = button("再读一次", "", "refresh");
      retry.dataset.f = "activity-retry-" + stream.product.product_id;
      retry.onclick = () => stream.read ? older() : reload();
      line.append(node("span", stream.product.display_name + (stream.read ? " 更早的记录没有读到。" : " 的动态没有读到，下面不含它。") + stream.error), retry);
      said.push(line);
    }
    const denied = streams.filter(value => value.denied).map(value => value.product.display_name);
    if (denied.length) said.push(node("p", denied.join("、") + "：当前身份看不到这里的动态。", "notice"));
    const audited = context.products().filter(product => context.roles(product.product_id).auditor);
    if (audited.length) {
      const line = node("p", "", "notice");
      line.append(node("span", "你是审计员，完整的操作记录在设置里："), ...audited.map(product => {
        const link = node("a", product.display_name + " 的审计记录");
        link.href = "#settings/audit/" + segment(product.product_id);
        return link;
      }));
      said.push(line);
    }
    notices.replaceChildren(...said);

    const parts = [];
    let day;
    let group;
    for (const item of items) {
      const label = dayLabel(item.occurred_at);
      if (label !== day) {
        day = label;
        group = node("ul", "", "events");
        group.setAttribute("aria-label", label);
        parts.push(node("h2", label), group);
      }
      group.append(entry(item, merged.items));
    }
    const pane = node("div", "", "pane");
    if (parts.length) pane.append(...parts);
    else if (busy) pane.append(node("p", "正在读取动态…", "loading"));
    else if (merged.next.length) pane.append(node("p", "还没有可以显示的记录，读早一些试试。", "mut"));
    else if (!streams.some(value => value.error || value.denied)) {
      pane.append(node("p", chosen.asset || chosen.kind || chosen.person ? "没有符合条件的记录。" : "还没有任何记录。", "mut"));
    }
    content.replaceChildren(...pane.childNodes.length ? [pane] : []);

    status.textContent = busy ? "正在读取…" : !items.length && !merged.next.length ? "" : "显示 " + items.length + " 条" +
      (merged.next.length ? "，更早的还没有读。" : "，没有更早的了。") + (chosen.person ? "按人筛选只看已读到的记录。" : "");
    more.hidden = !merged.next.length;
    // Not disabled: a button that is disabled lets go of the keyboard.
    more.setAttribute("aria-disabled", String(busy));
    if (focused === "activity-more" && more.hidden) document.getElementById("main").focus({ preventScroll: true });
    else if (focused && document.activeElement === document.body) {
      const target = element.querySelector("[data-f=\"" + CSS.escape(focused) + "\"]");
      (target && !target.hidden ? target : document.getElementById("main")).focus({ preventScroll: true });
    }
  }

  const go = () => context.navigate(["activity", chosen.product, chosen.product && chosen.asset].filter(Boolean).join("/"));
  productSelect.onchange = () => {
    chosen.product = productSelect.value;
    chosen.asset = "";
    go();
  };
  assetSelect.onchange = () => {
    chosen.asset = assetSelect.value;
    // An API is read in its own product.
    if (chosen.asset) {
      chosen.product = context.board.state().find(state => state.items.some(item => item.asset.api_asset_id === chosen.asset))?.product.product_id ||
        chosen.product;
    }
    if (location.hash === "#" + ["activity", chosen.product, chosen.asset].filter(Boolean).map(segment).join("/")) reload();
    else go();
  };
  kindSelect.onchange = () => {
    chosen.kind = kindSelect.value;
    reload();
  };
  personSelect.onchange = () => {
    chosen.person = personSelect.value;
    draw();
  };
  again.onclick = reload;
  more.onclick = older;

  return {
    element,
    start([productID = "", assetID = ""]) {
      chosen.product = context.products().some(item => item.product_id === productID) ? productID : "";
      chosen.asset = chosen.product ? assetID : "";
      if (!leave.length) leave = [context.board.subscribe(() => { if (!busy && !context.drag.active) draw(); })];
      context.board.ensure();
      reload();
    },
    stop() {
      request?.abort();
      leave.forEach(value => value());
      leave = [];
      busy = false;
    },
  };
}

export const activityView = {
  id: "activity", label: "动态", icon: "activity", key: "4", place: "main",
  available: context => context.products().length > 0,
  setup,
  create,
};
