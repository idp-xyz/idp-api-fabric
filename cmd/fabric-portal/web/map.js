// The map: the teams of a product, their APIs, the drafts and versions, and
// the destinations they are in effect at, with a line for each relation. The
// page is a nested list, so the relations are there without the lines; where
// there is no room for the lines it is shown as that list. A draft or version
// is dragged, picked up or chosen from a menu onto a destination by the same
// rules as on the board.
import { endedWords } from "./asset-model.js";
import { readsProduct } from "./access.js";
import { destinationName } from "./board-model.js";
import { pagedList } from "./board-panels.js";
import { replaceRoute } from "./filters.js";
import { mapGraph, mapLimit, refusal, related, takers } from "./map-model.js";
import { pager } from "./pager.js";
import { readQuery } from "./route-model.js";
import { badge, button, node } from "./workbench.js";

const svgNS = "http://www.w3.org/2000/svg";
// What the map was left at, kept while other views are on show.
const chosen = { product: "", query: "", page: 0, open: new Set() };
// More products than this are chosen from a list.
const productButtons = 4;

const states = context => context.board.state().filter(state => state.status !== "denied");

function setup(context) {
  context.palette.register(() => states(context).map(state => ({
    title: "关系图：" + state.product.display_name, hint: "视图", icon: "map", keywords: "map guanxi " + state.product.product_key,
    extra: true, run: () => context.navigate("map/" + state.product.product_id),
  })));
}

function create(context) {
  const element = node("div", "", "map-view");
  const top = node("div", "", "top");
  const products = node("div", "", "seg");
  products.setAttribute("role", "group");
  products.setAttribute("aria-label", "产品");
  const search = node("input");
  search.type = "search";
  search.placeholder = "找 API";
  search.setAttribute("aria-label", "按名称、键或领域找 API");
  search.autocomplete = "off";
  search.dataset.f = "map-search";
  const productSelect = node("select");
  productSelect.setAttribute("aria-label", "产品");
  productSelect.dataset.f = "map-product";
  top.append(node("h1", "关系图"), search, products, productSelect);
  const notices = node("div", "", "view-notices");
  const content = node("div", "", "map-content");
  element.append(top, notices, content);
  const pages = pager({ id: "map-page", label: "关系图", resize() {}, to(index) {
    chosen.page = index;
    draw();
    address();
    content.scrollIntoView({ block: "start" });
    context.announce("第 " + (index + 1) + " 页");
  } });

  let graph;
  let map;
  let lines;
  let hot = "";
  let leave = [];
  let frame = 0;
  let wireFrame = 0;
  let dirty = false;

  const resize = new ResizeObserver(() => wire());

  const columnOf = key => graph?.destinations.find(column => column.key === key);

  function find(productID, assetID) {
    const state = context.board.product(productID);
    const item = context.board.asset(productID, assetID);
    return item ? { item, destinations: state.destinations, permissions: context.roles(productID, item.asset.workspace_id) } : null;
  }

  function answers(held, column) {
    const row = find(held.productID, held.assetID);
    if (!row) return null;
    const found = takers(row.item, held, column, row.permissions, row.destinations,
      dest => Boolean(context.runs.at(held.assetID, dest.target_id)?.busy()));
    return { row, found };
  }

  const openPlan = (held, dest) => context.actions.openPlan(held.productID, held.assetID, held, dest);

  const dragKind = {
    source: item => context.actions.dragKind.source(item),
    check(held, target) {
      const column = columnOf(target.dataset.column);
      // Shown as a list, the map has no destination nodes to drop on.
      if (column && !target.offsetParent) return { ok: false, text: "这个宽度下请按回车，从菜单里选去向" };
      const answer = column && answers(held, column);
      if (!answer) return null;
      const good = answer.found.filter(entry => entry.answer.ok);
      if (!good.length) return { ok: false, text: refusal(answer.row.item, column, answer.found) };
      return { ok: true, text: good.length === 1 ? good[0].answer.text : (good[0].answer.back ? "退回到" : "发布到") + column.name };
    },
    drop(held, target) {
      const column = columnOf(target.dataset.column);
      const answer = column && answers(held, column);
      const good = answer?.found.filter(entry => entry.answer.ok) || [];
      if (good.length === 1) openPlan(held, good[0].dest);
      // One API with several targets of an environment: say which.
      else if (good.length) {
        context.menu(good.map(entry => ({ label: entry.answer.text, icon: "publish", run: () => openPlan(held, entry.dest) })),
          { anchor: target, title: column.name });
      }
    },
  };

  // --- what a click opens ---------------------------------------------------

  function draftMenu(productID, api, version, anchor) {
    const row = find(productID, api.id);
    const held = { productID, assetID: api.id, draft: version.draft.revisionID };
    const items = [{ label: "看草稿 " + version.draft.sequence, icon: "file", run: () => context.actions.openDraft(productID, api.id) }];
    for (const column of graph.destinations) {
      for (const entry of takers(row.item, held, column, row.permissions, row.destinations,
        dest => Boolean(context.runs.at(api.id, dest.target_id)?.busy()))) {
        if (entry.answer.ok) {
          items.push({ label: entry.answer.text, icon: "publish", run: () => openPlan(held, entry.dest) });
        }
      }
    }
    context.menu(items, { anchor, title: api.asset.display_name + " " + version.label });
  }

  function openApi(productID, api, team) {
    const handle = context.openPanel({ title: api.asset.display_name, subtitle: team.name + "，" + api.asset.asset_key, key: "map-api:" + api.id });
    const places = node("ul", "", "versions-list");
    for (const place of api.places) {
      const item = node("li");
      const text = node("div");
      const name = destinationName(place.dest, context.board.product(productID).destinations);
      const version = api.versions.find(entry => entry.releaseID && entry.releaseID === place.releaseID)?.label;
      text.append(node("strong", name), node("p", (version ? version + "，" : "") + place.state.text, place.bad ? "bad" : "mut"));
      const see = button("查看", "small");
      see.setAttribute("aria-label", "查看" + name);
      see.onclick = () => context.actions.openSlot(productID, api.id, place.dest);
      item.append(text, see);
      places.append(item);
    }
    if (!api.places.length) places.append(node("li", "这个 API 还没有去向。", "mut"));
    const acts = node("div", "", "acts");
    const act = (label, iconName, run) => {
      const control = button(label, "", iconName);
      control.onclick = run;
      acts.append(control);
    };
    act("全部版本", "history", () => context.actions.openVersions(productID, api.id));
    act("看契约", "contract", () => context.navigate("contract/" + productID + "/" + api.id));
    act("看动态", "activity", () => context.navigate("activity/" + productID + "/" + api.id));
    handle.body.append(places, acts);
  }

  function openDestination(productID, column) {
    const handle = context.openPanel({ title: column.name, subtitle: column.apis + " 个 API 在这里", key: "map-dest:" + column.key });
    const place = entry => {
      const item = node("li");
      const text = node("div");
      text.append(node("strong", entry.item.asset.display_name),
        node("p", (entry.version ? entry.version + "，" : "") + entry.state.text, entry.state.state === "failed" ? "bad" : "mut"));
      const see = button("查看", "small");
      see.dataset.f = "map-see-" + entry.dest.target_id + "-" + entry.item.asset.api_asset_id;
      see.setAttribute("aria-label", "查看 " + entry.item.asset.display_name + " 在" + column.name);
      see.onclick = () => context.actions.openSlot(productID, entry.item.asset.api_asset_id, entry.dest);
      item.append(text, see);
      return item;
    };
    if (column.disabled) handle.body.append(node("p", "这个文档的受众已经停用：发不到这里，发布过的内容没人能打开。", "mut"));
    if (!column.publishable) handle.body.append(node("p", "伙伴和公开文档不从门户发布。", "mut"));
    if (column.there.length) {
      const items = pagedList({ label: column.name, placeholder: "找 API", words: entry => entry.item.asset.display_name, render: place });
      items.draw(column.there);
      handle.body.append(items.element);
    } else if (!column.disabled) handle.body.append(node("p", "这里还没有发布任何 API。", "mut"));
  }

  // --- the nodes -------------------------------------------------------------

  function box(tag, id, name, sub, bad = false) {
    const item = node(tag, "", "map-node" + (bad ? " trouble" : ""));
    if (tag === "button") item.type = "button";
    item.dataset.node = id;
    item.dataset.g = "";
    item.dataset.f = "map-" + id;
    item.append(node("b", name), node("small", sub, bad ? "bad" : ""));
    return item;
  }

  function versionItem(productID, api, version, destinations) {
    const item = node("li", "", "map-version");
    const wrap = node("div", "", "map-leaf");
    wrap.dataset.node = version.node;
    const row = find(productID, api.id);
    const movable = row.permissions.publisher && (!version.draft || row.permissions.author);
    const control = node("button", version.label,
      "chip" + (version.draft ? " new" : version.latest ? "" : " old") + (version.places.some(place => place.state.blocked) ? " stop" : ""));
    control.type = "button";
    control.dataset.g = "";
    control.dataset.product = productID;
    control.dataset.asset = api.id;
    if (version.draft) control.dataset.draft = version.draft.revisionID;
    else control.dataset.release = version.releaseID;
    if (movable) control.dataset.drag = "";
    control.dataset.f = "map-" + version.node;
    control.setAttribute("aria-haspopup", "menu");
    const names = version.places.map(place => destinationName(place.dest, destinations) + (place.bad ? "（" + place.state.text + "）" : ""));
    control.setAttribute("aria-label", api.asset.display_name + " " + version.label + "，" +
      (names.length ? "在" + names.join("、") + "生效" : version.draft ? "还没有发布" : "现在没有去向在用") +
      "。回车看能做的事" + (movable ? "，空格拿起后可发到去向" : ""));
    const menu = () => {
      if (version.draft) draftMenu(productID, api, version, control);
      else context.actions.versionMenu(productID, api.id, version.releaseID, control);
    };
    control.onclick = menu;
    control.oncontextmenu = event => {
      event.preventDefault();
      menu();
    };
    wrap.append(control);
    const trouble = version.draft ? version.bad && "检查没通过"
      : [...new Set(version.places.filter(place => place.bad).map(place => place.state.text))].join("、");
    if (trouble) wrap.append(node("small", trouble, "bad"));
    item.append(wrap);
    // Where the version is in effect, in words and, without lines, to press.
    if (names.length) {
      item.append(node("p", "在" + names.join("、") + "生效", "visually-hidden map-said"));
      const where = node("div", "", "map-where");
      where.append(node("span", "在", "mut"));
      for (const place of version.places) {
        const name = destinationName(place.dest, destinations);
        const see = button(name + (place.bad ? "：" + place.state.text : ""), "small" + (place.bad ? " red" : ""));
        see.dataset.f = "map-at-" + api.id + "-" + place.dest.target_id;
        see.onclick = () => context.actions.openSlot(productID, api.id, place.dest);
        where.append(see);
      }
      item.append(where);
    }
    return item;
  }

  function apiItem(productID, team, api, destinations) {
    const item = node("li", "", "map-api");
    const own = node("div", "", "map-own");
    const troubles = api.troubles.map(place => destinationName(place.dest, destinations) + "：" + place.state.text);
    const kind = api.asset.origin === "EXTERNAL_PROVIDER" ? "外部提供方" : "自有";
    const control = box("button", api.node, api.asset.display_name,
      troubles.length ? troubles.join("；") : api.bad ? "草稿检查没通过" : kind, api.bad);
    if (endedWords(api.asset)) control.append(badge(api.asset.lifecycle, endedWords(api.asset)));
    control.onclick = () => openApi(productID, api, team);
    own.append(control);
    if (api.expandable) {
      const open = chosen.open.has(api.id);
      const more = button(open ? "收起版本" : api.hidden ? "还有 " + api.hidden + " 个版本" : "展开版本", "map-more");
      more.dataset.f = "map-more-" + api.id;
      more.setAttribute("aria-expanded", String(open));
      more.setAttribute("aria-label", api.asset.display_name + " " + more.textContent);
      more.onclick = () => {
        if (open) chosen.open.delete(api.id);
        else chosen.open.add(api.id);
        draw();
      };
      own.append(more);
    }
    const versions = node("ul", "", "map-versions");
    versions.setAttribute("aria-label", api.asset.display_name + " 的草稿和版本");
    versions.append(...api.versions.map(version => versionItem(productID, api, version, destinations)));
    if (!api.versions.length) versions.append(node("li", "还没有版本", "mut map-version"));
    item.append(own, versions);
    return item;
  }

  // What is wrong at a destination, and at how many APIs.
  function troubleWords(column) {
    const kinds = new Map();
    for (const { item, state } of column.there.filter(entry => entry.state.state === "failed")) {
      if (!kinds.has(state.text)) kinds.set(state.text, new Set());
      kinds.get(state.text).add(item.asset.api_asset_id);
    }
    return [...kinds].map(([text, apis]) => apis.size + " 个" + text).join("、");
  }

  function destinationItem(productID, column) {
    const item = node("li");
    const sub = column.disabled ? "受众已停用，没人能打开"
      : column.apis + " 个 API" + (column.bad ? "，" + troubleWords(column) : column.apis ? "，全部正常" : "");
    const control = box("button", column.node, column.name, sub, column.bad > 0);
    control.classList.add("map-dest");
    control.dataset.drop = "";
    control.dataset.column = column.key;
    control.dataset.name = column.name;
    control.onclick = () => openDestination(productID, column);
    item.append(control);
    if (column.there.length) {
      item.append(node("p", "现在有：" + column.there.map(entry => entry.item.asset.display_name + " " + entry.version +
        (entry.state.state === "failed" ? "（" + entry.state.text + "）" : "")).join("、"), "visually-hidden"));
    }
    return item;
  }

  function chart(state) {
    const productID = state.product.product_id;
    const root = node("div", "", "map");
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    svg.setAttribute("class", "map-lines");
    const heads = node("div", "", "map-heads");
    const order = graph.found > mapLimit ? "要处理、有草稿和生产落后的排在前面。" : "";
    for (const [title, words] of [["团队", "谁负责。权限按团队给。"], ["API", "一组长期维护的接口。" + order],
      ["草稿和版本", "版本生成后不能再改。"], ["去向", "版本在这里生效。"]]) {
      const head = node("div");
      head.append(node("h2", title), node("p", words, "mut"));
      heads.append(head);
    }
    const tree = node("ul", "", "map-teams");
    tree.setAttribute("aria-label", "团队、API、草稿和版本");
    for (const team of graph.teams) {
      const item = node("li", "", "map-team");
      const own = box("button", team.node, team.name, team.total + " 个 API");
      own.onclick = () => context.navigate("people/" + productID + "/" + team.id);
      own.append(node("span", "。查看成员和权限", "visually-hidden"));
      const apis = node("ul", "", "map-apis");
      apis.setAttribute("aria-label", team.name + " 的 API");
      apis.append(...team.apis.map(api => apiItem(productID, team, api, state.destinations)));
      item.append(own, apis);
      tree.append(item);
    }
    const dests = node("ul", "", "map-dests");
    dests.setAttribute("aria-label", "去向");
    dests.append(...graph.destinations.map(column => destinationItem(productID, column)));
    const body = node("div", "", "map-body");
    body.append(tree, dests);
    root.append(svg, heads, body);
    root.addEventListener("pointerover", event => show(event.target.closest("[data-node]")?.dataset.node || ""));
    root.addEventListener("pointerleave", () => show(focusedNode()));
    root.addEventListener("focusin", event => show(event.target.closest("[data-node]")?.dataset.node || ""));
    root.addEventListener("focusout", event => {
      if (!root.contains(event.relatedTarget)) show("");
    });
    return { root, svg };
  }

  const focusedNode = () => map?.contains(document.activeElement) && document.activeElement.matches(":focus-visible")
    ? document.activeElement.closest("[data-node]")?.dataset.node || "" : "";

  // show leaves only what leads to and from a node.
  function show(id) {
    if (!map || context.drag.active || id === hot) return;
    hot = id;
    paint();
  }

  function paint() {
    const set = hot ? related(graph.edges, hot) : null;
    map.classList.toggle("focusing", Boolean(set));
    for (const item of map.querySelectorAll("[data-node]")) item.classList.toggle("hot", Boolean(set?.has(item.dataset.node)));
    for (const path of lines.children) {
      path.classList.toggle("hot", Boolean(set?.has(path.dataset.from) && set.has(path.dataset.to)));
    }
  }

  // The lines follow where the nodes are on the page now.
  function wire() {
    cancelAnimationFrame(wireFrame);
    wireFrame = requestAnimationFrame(() => {
      if (!map?.isConnected) return;
      // The destinations stay under the titles, the teams too.
      const under = map.querySelector(".map-heads").offsetHeight;
      for (const item of map.querySelectorAll(".map-dests, .map-team > .map-node")) {
        item.style.top = under ? "calc(" + under + "px - var(--main-top))" : "";
      }
      const origin = map.getBoundingClientRect();
      const at = new Map([...map.querySelectorAll("[data-node]")].map(item => [item.dataset.node, item.getBoundingClientRect()]));
      // Lines that are good are drawn first, so that the others lie on top.
      const paths = graph.edges.toSorted((a, b) => Number(a[2]) - Number(b[2])).flatMap(([from, to, bad]) => {
        const a = at.get(from);
        const b = at.get(to);
        if (!a?.width || !b?.width) return [];
        const x = a.right - origin.left;
        const y = a.top + a.height / 2 - origin.top;
        const u = b.left - origin.left;
        const v = b.top + b.height / 2 - origin.top;
        const half = (u - x) / 2;
        const path = document.createElementNS(svgNS, "path");
        path.setAttribute("d", `M${x} ${y}C${x + half} ${y} ${u - half} ${v} ${u} ${v}`);
        if (bad) path.setAttribute("class", "bad");
        path.dataset.from = from;
        path.dataset.to = to;
        return [path];
      });
      lines.replaceChildren(...paths);
      paint();
    });
  }

  function draw() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (context.drag.active) {
      dirty = true;
      return;
    }
    const focused = element.contains(document.activeElement) ? document.activeElement.dataset.f : "";
    const all = context.board.state();
    const shown = states(context);
    if (!shown.some(state => state.product.product_id === chosen.product)) {
      chosen.product = shown.find(state => state.items.length)?.product.product_id || shown[0]?.product.product_id || "";
    }
    const few = shown.length <= productButtons;
    products.hidden = shown.length < 2 || !few;
    productSelect.hidden = few;
    productSelect.replaceChildren(...few ? [] : shown.map(state => new Option(state.product.display_name, state.product.product_id)));
    productSelect.value = chosen.product;
    products.replaceChildren(...!few ? [] : shown.map(state => {
      const control = button(state.product.display_name);
      const id = state.product.product_id;
      control.dataset.f = "map-product-" + id;
      control.setAttribute("aria-pressed", String(id === chosen.product));
      control.onclick = () => context.navigate("map/" + id);
      return control;
    }));
    if (search.value !== chosen.query) search.value = chosen.query;

    const state = shown.find(entry => entry.product.product_id === chosen.product);
    const said = [];
    for (const entry of all.filter(item => item.status === "error")) {
      const line = node("p", "", "notice error");
      const retry = button("再读一次", "", "refresh");
      retry.dataset.f = "map-retry-" + entry.product.product_id;
      retry.onclick = () => context.board.refresh(entry.product.product_id);
      line.append(node("span", entry.product.display_name + (entry.items.length ? " 没有读到最新情况，这是上一次读到的。" : " 没有读到。") + entry.error),
        retry);
      said.push(line);
    }
    const denied = all.filter(entry => entry.status === "denied").map(entry => entry.product.display_name);
    if (denied.length) said.push(node("p", denied.join("、") + "：当前身份看不到这里的 API。", "notice"));
    notices.replaceChildren(...said);

    resize.disconnect();
    map = undefined;
    const parts = [];
    search.hidden = !state?.items.length;
    if (state?.items.length) {
      graph = mapGraph(state, { query: chosen.query, page: chosen.page, open: chosen.open });
      // While the product is still being read the page asked for may not be there yet.
      if (state.read && !state.loading) chosen.page = graph.page;
      if (graph.teams.length) {
        const drawn = chart(state);
        map = drawn.root;
        lines = drawn.svg;
        parts.push(map);
        const foot = node("div", "", "map-foot");
        foot.append(node("p", "指到或用键盘走到任何一项，只看它的上下游。版本可以直接拖到去向上发布。", "hint"));
        pages.draw({ index: graph.page, size: mapLimit, sizes: [mapLimit], noun: "个 API", total: graph.found });
        foot.append(pages.element);
        parts.push(foot);
      } else {
        const none = node("div", "", "nothing");
        none.append(node("p", "没有符合条件的 API。"));
        const reset = button("清除筛选");
        reset.onclick = () => {
          chosen.query = "";
          chosen.page = 0;
          draw();
          address();
          search.focus();
        };
        none.append(reset);
        parts.push(none);
      }
    } else if (all.some(entry => entry.loading && !entry.read) ||
      !all.length && context.products().some(item => readsProduct(context.caller(item.product_id)))) {
      const wait = node("p", "正在读取关系…", "loading");
      wait.setAttribute("role", "status");
      parts.push(wait);
    } else if (state?.status !== "error") {
      parts.push(node("div", shown.length ? "这个产品还没有 API。" : "当前身份看不到任何产品的 API。", "nothing"));
    }
    content.replaceChildren(...parts);
    if (map) {
      resize.observe(map);
      resize.observe(map.querySelector(".map-body"));
      if (hot && !map.querySelector("[data-node=\"" + CSS.escape(hot) + "\"]")) hot = "";
      paint();
      wire();
    }
    if (focused && document.activeElement === document.body) {
      element.querySelector("[data-f=\"" + CSS.escape(focused) + "\"]")?.focus({ preventScroll: true });
    }
  }
  const later = () => { frame ||= requestAnimationFrame(draw); };

  // The address says what is on show, so that it comes back after a reload.
  function address() {
    if (!leave.length || !chosen.product) return;
    replaceRoute(["map", chosen.product], { q: chosen.query, page: chosen.page ? String(chosen.page + 1) : "" });
  }

  search.oninput = () => {
    chosen.query = search.value;
    chosen.page = 0;
    draw();
    address();
  };
  productSelect.onchange = () => context.navigate("map/" + productSelect.value);

  // Arrows move to the nearest node in that direction.
  function move(event) {
    const items = [...content.querySelectorAll("[data-g]")].filter(item => item.offsetParent);
    const from = event.target;
    if (!items.includes(from)) {
      if (from !== document.body && from.id !== "main" || !items.length) return false;
      items[0].focus();
      return true;
    }
    const box = from.getBoundingClientRect();
    const across = event.key === "ArrowLeft" || event.key === "ArrowRight";
    const sign = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
    let best;
    let distance = Infinity;
    for (const item of items) {
      const other = item.getBoundingClientRect();
      const x = other.left - box.left;
      const y = other.top + other.height / 2 - box.top - box.height / 2;
      const along = (across ? x : y) * sign;
      const aside = Math.abs(across ? y : x);
      if (along < 8 || !across && aside > 90) continue;
      if (along + aside * 2 < distance) [best, distance] = [item, along + aside * 2];
    }
    best?.focus();
    return true;
  }

  return {
    element,
    // An address that says nothing of them keeps the search and the page.
    start(params) {
      const { path: [productID], query } = readQuery(params);
      if (productID && productID !== chosen.product) {
        chosen.product = productID;
        chosen.page = 0;
        chosen.query = "";
        hot = "";
      }
      if (Object.keys(query).length) {
        chosen.query = query.q || "";
        const page = Number(query.page);
        chosen.page = Number.isInteger(page) && page > 1 ? page - 1 : 0;
      }
      if (!leave.length) {
        const scrolled = () => wire();
        leave = [
          context.board.subscribe(later), context.drag.register(dragKind),
          context.drag.onEnd(() => {
            if (dirty) {
              dirty = false;
              later();
            }
          }),
          () => removeEventListener("scroll", scrolled, true),
        ];
        // The destinations stay in view while the rest scrolls.
        addEventListener("scroll", scrolled, true);
      }
      context.board.refresh();
      draw();
      address();
    },
    stop() {
      leave.forEach(stop => stop());
      leave = [];
      resize.disconnect();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(wireFrame);
      frame = 0;
    },
    keydown(event) {
      if (event.key === "/") search.focus();
      else if (!event.key.startsWith("Arrow") || !move(event)) return false;
      event.preventDefault();
      return true;
    },
  };
}

export const mapView = {
  id: "map", label: "关系图", icon: "map", key: "2", place: "main",
  available: context => context.products().length > 0,
  setup,
  create,
};
