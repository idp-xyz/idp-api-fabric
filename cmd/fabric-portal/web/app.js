// The shell of the portal: who is signed in, the products, the rail, the
// hash routes, the keys that work everywhere, and the context every view is
// given.
//
// A view is a module in the list below whose export is
//   { id, label, icon, key, place: "main" | "foot",
//     available(context), badge?(context), setup?(context), create(context) }
// setup runs once after sign-in, whether or not the view is ever shown (for
// palette providers). create runs when the view is first shown,
// and returns
//   { element, start(params), stop(), keydown?(event) → handled,
//     filter?() }
// start is called each time the route leads to the view or changes within it;
// params are the parts of the hash after the view's id, decoded. stop is
// called when the route leaves the view. key is the digit that opens it.
//
// The context:
//   identity          { principal, administrator }
//   products()        the products the caller sees
//   caller(productId) the answer of getCallerInProduct, or null
//   roles(productId, workspaceId) → what the caller may do (access.js)
//   onProducts(fn)    called when products or roles were read again
//   reload()          reads products and roles again
//   board             the board data of every product (store.js)
//   runs              publications under way (publish-run.js)
//   openPanel(options), closePanel(), panel  (panel.js)
//   toast(text, actionLabel, action), announce(text)
//   publish(productId, assetId)  starts publishing an API from any view
//   openDraft(productId, assetId) the draft of an API in the panel
//   navigate(route, { replace })   as in navigate("contract/p/a")
//   confirm(title, values, action, guidance, { danger }) → Promise of true or false
//   menu(items, at), palette.register(provider), palette.open(text), drag.register(kind)
//   renderRail()      to be called when a badge changed
import { permissions } from "./access.js";
import { activityView } from "./activity.js";
import { board } from "./board.js";
import { blockedBy, destinationName } from "./board-model.js";
import { contractView } from "./contract-view.js";
import { createDrag } from "./drag.js";
import { readDetails } from "./evidence.js";
import { mapView } from "./map.js";
import { createMenu } from "./menu.js";
import { createPalette } from "./palette.js";
import { createPanel } from "./panel.js";
import { peopleView } from "./people.js";
import { personName, signIn } from "./person-model.js";
import { pooled } from "./pool.js";
import { createRunner } from "./publish-run.js";
import { settingsView } from "./settings-view.js";
import { boardStore } from "./store.js";
import { idText } from "./table.js";
import { announce, toast } from "./ui.js";
import { usageView } from "./usage.js";
import { api, button, confirmChange, facts, helpFor, helpIndex, howTo, icon, list, node, productPath } from "./workbench.js";

// A view that is read when it is first opened: none of it is part of the first
// screen. load gives what makes it of the context and its element.
const later = (about, load) => ({
  key: "", available: () => true, ...about,
  create(context) {
    const element = node("div", "", "view");
    let view;
    let params;
    let shown = false;
    return {
      element,
      start(next) {
        params = next;
        shown = true;
        if (view) return view.start(params);
        load().then(make => {
          view ||= make(context, element);
          if (shown) view.start(params);
        }, () => element.replaceChildren(node("p", about.label + "没有加载出来，刷新页面再试。", "notice error")));
      },
      stop() {
        shown = false;
        view?.stop?.();
      },
      keydown: event => view?.keydown?.(event),
    };
  },
});

// Publishing an application is reached from the board and the search, not from
// the rail.
const publishAppView = later({ id: "publish-app", label: "发布应用", icon: "publish", place: "none" },
  () => import("./publish-app.js").then(module => module.publishApp));
const helpView = later({ id: "help", label: "帮助", icon: "help", place: "foot" },
  () => import("./help-view.js").then(module => (context, element) => {
    const page = module.helpPage(context);
    element.replaceChildren(page.element);
    return page;
  }));

// The views in the order of the rail. A view that is not yet built is simply
// not in the list.
const views = [board, mapView, contractView, activityView, peopleView, usageView, settingsView, publishAppView, helpView];

const el = id => document.getElementById(id);
const main = el("main");
const app = el("app");
const session = new AbortController();

let identity;
let products = [];
const callers = new Map();
const productListeners = new Set();
const made = new Map();
let current;

async function readProducts() {
  const items = await list("/v1/products", session.signal);
  const answers = await pooled(items, item => api(productPath(item.product_id) + "/caller", { signal: session.signal }).catch(() => null));
  products = items;
  callers.clear();
  items.forEach((item, index) => callers.set(item.product_id, answers[index]));
}

function parse(hash) {
  return hash.replace(/^#/, "").split("/").map(part => {
    try {
      return decodeURIComponent(part);
    } catch {
      return "";
    }
  }).filter(Boolean);
}

function navigate(route, { replace = false } = {}) {
  const hash = "#" + route.split("/").map(encodeURIComponent).join("/");
  if (hash === location.hash) return show();
  if (replace) {
    history.replaceState(null, "", hash);
    show();
  } else location.hash = hash;
}

const panel = createPanel({ aside: el("side"), app, main });
const menu = createMenu(el("menu"));
const palette = createPalette(el("palette"));
const drag = createDrag({ ghost: el("ghost"), hint: el("drag-hint"), announce, scroller: main });

const context = {
  signal: session.signal,
  get identity() { return identity; },
  api,
  products: () => products,
  caller: id => callers.get(id) || null,
  roles: (product, workspace) => permissions(callers.get(product), workspace),
  onProducts(listener) {
    productListeners.add(listener);
    return () => productListeners.delete(listener);
  },
  async reload() {
    await readProducts();
    productListeners.forEach(listener => listener());
    renderRail();
    await context.board.refresh();
  },
  openPanel: panel.open,
  closePanel: panel.close,
  panel,
  toast,
  announce,
  navigate,
  confirm: (title, values, action, guidance, options) => confirmChange(title, values, action, session.signal, guidance, options),
  menu: menu.open,
  palette,
  drag,
  renderRail: () => renderRail(),
  // Not part of the first screen: read when it is first asked for.
  assetInfo: (productID, assetID) => import("./asset-info.js")
    .then(module => module.openAssetInfo(context, productID, assetID), () => toast("这一页没有加载出来，刷新页面再试。")),
};
context.board = boardStore({ api, context });
context.runs = createRunner({
  api,
  async blocked(run) {
    await context.board.refresh(run.productID);
    const item = context.board.asset(run.productID, run.assetID);
    const destinations = context.board.product(run.productID)?.destinations || [];
    return item ? destinations.filter(dest => run.targets.includes(dest.target_id)).flatMap(dest => {
      const why = blockedBy(item, dest, run.releaseID);
      return why ? [destinationName(dest, destinations) + "：" + why] : [];
    }) : [];
  },
});

const offered = () => views.filter(view => view.available(context));

function renderRail() {
  const rail = el("rail");
  const focused = rail.contains(document.activeElement) ? document.activeElement.dataset.f : "";
  const logo = node("p", "", "logo");
  logo.append(icon("board"), node("span", "API Fabric"));
  const entry = (label, iconName, key, act, className = "") => {
    const control = button(label, className, iconName);
    control.setAttribute("aria-label", key ? label + " " + key : label);
    control.title = label;
    if (key) control.append(node("kbd", key));
    control.onclick = act;
    return control;
  };
  const find = entry("搜索", "search", "Ctrl K", () => palette.open(), "find");
  find.dataset.f = "rail-find";
  const place = view => {
    const control = entry(view.label, view.icon, "", () => navigate(view.id));
    control.dataset.f = "rail-" + view.id;
    if (view === current) control.setAttribute("aria-current", "page");
    const count = view.badge?.(context);
    if (count) {
      const badge = node("b", String(count), "count");
      control.append(badge);
      control.setAttribute("aria-label", view.label + "，" + count + " 个要处理");
    }
    return control;
  };
  const who = entry(personName(identity.principal), "person", "", openIdentity, "aux who");
  who.setAttribute("aria-label", "当前身份（" + personName(identity.principal) + "）和服务信息");
  who.dataset.f = "rail-who";
  const shown = offered();
  rail.replaceChildren(logo, find, ...shown.filter(view => !["foot", "none"].includes(view.place)).map(place), node("span", "", "spring"),
    ...shown.filter(view => view.place === "foot").map(place), who);
  if (focused) rail.querySelector("[data-f=\"" + focused + "\"]")?.focus({ preventScroll: true });
}

function openIdentity() {
  const handle = context.openPanel({ title: "当前身份", key: "identity" });
  handle.body.append(facts([
    ["账号", idText(identity.principal.subject)], ["签发方", idText(identity.principal.issuer)],
    ["平台管理员", identity.administrator ? "是" : "否"],
  ], "facts compact"), readDetails("服务信息", signal => Promise.all([
    api("/healthz", { signal }), api("/version", { signal }),
  ]), ([health, build]) => facts([
    ["API", health.status === "ok" ? "可用" : health.status], ["版本", build.version],
    ["提交", build.commit], ["构建时间", build.built_at],
  ], "facts compact"), handle.signal));
}

const keys = [
  ["Ctrl K", "搜 API、接口和字段，或直接输入要做的事"], ["1 到 6", "切换视图"], ["方向键", "在表格里移动"],
  ["空格", "拿起版本，再用方向键选去向"], ["回车", "打开，或放下拿起的版本"], ["P", "发布当前这一行的 API"],
  ["X", "选中这一行，用来批量发布"], ["/", "筛选"], ["右键或菜单键", "这一格能做的事"], ["Esc", "取消或关闭"],
];

function openKeys() {
  const dialog = el("help");
  if (dialog.open) return;
  const title = node("h2", "快捷键");
  title.id = "help-title";
  const items = node("dl");
  for (const [key, words] of keys) {
    const name = node("dt");
    name.append(node("kbd", key));
    items.append(name, node("dd", words));
  }
  const done = button("知道了", "go");
  done.autofocus = true;
  done.onclick = () => dialog.close();
  dialog.replaceChildren(title, items, done);
  dialog.showModal();
}

const showHelp = what => import("./help-view.js").then(module => module.showHelp(context, what),
  () => toast("帮助没有加载出来，刷新页面再试。"));

// Beside the title of every view but the help itself. A view that draws its
// head anew gets the button back.
const pageHelp = button("这一页怎么用", "ghost small page-help", "help");
pageHelp.dataset.f = "page-help";
pageHelp.setAttribute("aria-label", "这一页怎么用");
pageHelp.onclick = () => showHelp({ view: current.id, from: pageHelp, section: current.id === "settings" ? parse(location.hash)[1] : "" });
new MutationObserver(() => {
  const title = current?.id !== "help" && main.querySelector("h1:not(.visually-hidden)");
  if (title && title.nextElementSibling !== pageHelp) title.after(pageHelp);
}).observe(main, { childList: true, subtree: true });

// An error of the API ends in its code, wherever it is shown; the way to what
// to do about it is put after the sentence.
const coded = /。 ?([A-Z][A-Z_]+)(?: · 请求 \S+)?\s*$/;
new MutationObserver(changes => {
  for (const added of changes.flatMap(change => [...change.addedNodes])) {
    const texts = document.createTreeWalker(added, NodeFilter.SHOW_TEXT);
    for (let text = added.nodeType === Node.TEXT_NODE ? added : texts.nextNode(); text; text = texts.nextNode()) {
      const code = coded.exec(text.data)?.[1];
      if (code && Object.hasOwn(helpFor, code) && !text.nextSibling?.classList?.contains("how-to") &&
        !text.parentElement?.closest(".help-article, .how-to")) text.after(howTo(code));
    }
  }
}).observe(document.body, { childList: true, subtree: true });

addEventListener("click", event => {
  const link = event.target.closest?.("a[data-help]");
  if (!link || event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  showHelp({ ref: link.dataset.help, from: link });
});

function show() {
  const [id, ...params] = parse(location.hash);
  const shown = offered();
  const view = shown.find(item => item.id === id) || shown[0];
  const changed = view !== current;
  if (changed) {
    if (current) made.get(current.id).stop();
    menu.close(false);
    drag.active || panel.close({ focus: false });
    current = view;
    if (!made.has(view.id)) made.set(view.id, view.create(context));
    main.replaceChildren(made.get(view.id).element);
    main.scrollTop = 0;
    document.title = view.label + " · API Fabric";
  }
  made.get(view.id).start(params);
  renderRail();
}

// The routes are in the hash, so skipping to the content only moves focus.
document.querySelector(".skip").onclick = event => {
  event.preventDefault();
  el("main").focus();
};

addEventListener("hashchange", () => {
  if (identity) show();
});

addEventListener("keydown", event => {
  if (!identity) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (palette.isOpen) palette.close();
    else if (!document.querySelector("dialog[open]")) palette.open();
    return;
  }
  if (event.defaultPrevented || document.querySelector("dialog[open]") || menu.isOpen) return;
  if (event.key === "Escape") {
    if (panel.isOpen) panel.close();
    return;
  }
  const target = event.target;
  const typing = target.isContentEditable || /^(TEXTAREA|SELECT)$/.test(target.tagName) ||
    target.tagName === "INPUT" && !["checkbox", "radio", "button"].includes(target.type);
  if (typing || event.ctrlKey || event.metaKey || event.altKey) return;
  if (made.get(current?.id)?.keydown?.(event)) return;
  const view = offered().find(item => item.key === event.key);
  if (view) {
    event.preventDefault();
    navigate(view.id);
  } else if (event.key === "?") {
    event.preventDefault();
    openKeys();
  }
});

context.palette.remote({
  label: "接口和字段", pending: "正在搜索…",
  find: async (text, signal) => (await import("./contract-search.js")).searchContracts(context, text, signal),
});

context.palette.register(() => offered().filter(view => view.place !== "none").map(view => ({
  title: view.label, hint: "视图", icon: view.icon, keywords: view.id, run: () => navigate(view.id),
})));

// The articles are found by the palette once it has been opened.
let articles;
context.palette.register(() => {
  if (!articles) {
    articles = [];
    helpIndex().then(index => { articles = index.articles; }, () => { articles = undefined; });
  }
  return articles.map(article => ({
    title: article.title, hint: "帮助", icon: "help", keywords: "帮助 " + article.keywords + " " + article.summary, extra: true,
    run: () => showHelp({ ref: article.id, from: document.activeElement }),
  }));
});

async function start() {
  const answer = await api("/v1/caller", { signal: session.signal });
  const principal = answer.principal;
  signIn(principal);
  await readProducts();
  identity = { principal, administrator: answer.platform_administrator };
  for (const view of views) view.setup?.(context);
  show();
  context.board.ensure();
}

start().catch(error => {
  const retry = button("重试", "", "refresh");
  retry.onclick = () => location.reload();
  main.replaceChildren(node("h1", "打不开门户"), node("p", error.message, "notice error"), retry);
});
