// The settings: what a product is, its workspaces, its audiences and
// publication targets, the ingress targets, registering a product, the access control of the
// publication targets, the audit records and the history of the debug requests
// sent from the contract view. Each page is offered to the roles that can use
// it. #settings/<page>/<product>, then what the page keeps of its filters as
// name=value.
import { permissions as permitted } from "./access.js";
import { readsEvidence } from "./evidence.js";
import { filterField } from "./filters.js";
import { readQuery, writeQuery } from "./route-model.js";
import { scopeOf } from "./scope.js";
import { node } from "./workbench.js";

const pages = [
  { id: "product", label: "产品", page: scope => scope.productPage(), offered: of => of.product && (of.administrator || of.owner) },
  { id: "workspaces", label: "工作区", page: scope => scope.workspacesPage(), offered: of => of.owner },
  { id: "audiences", label: "受众和发布目标", page: scope => scope.audiences(), offered: of => of.owner },
  { id: "ingress", label: "网关入口", page: scope => scope.ingress(), offered: of => of.owner },
  { id: "register", label: "登记产品", offered: of => of.administrator },
  { id: "security", label: "发布访问控制", page: scope => scope.blocks(), offered: of => of.securityAdmin || of.securityReviewer },
  { id: "audit", label: "审计记录", page: scope => scope.audit(), offered: of => of.auditor },
  { id: "history", label: "请求历史", page: (scope, retry) => scope.history(retry), offered: of => of.readsContracts },
];

// settingsPage answers which pages the caller is offered and which of them an
// address asks for. "management" is where the settings of a product were.
export function settingsPage(wanted, of) {
  const offered = pages.filter(page => page.offered(of)).map(page => page.id);
  const asked = wanted === "management" ? "product" : wanted;
  return { offered, id: offered.includes(asked) ? asked : offered[0] || "" };
}

function create(context) {
  const scope = scopeOf(context);
  const element = node("div", "", "settings-view");
  const top = node("div", "", "top");
  const title = node("h1", "设置");
  const actions = node("div", "", "set-actions-slot");
  top.append(title, scope.productSelect, actions);
  const frame = node("div", "", "settings-frame");
  const nav = node("nav", "", "settings-nav");
  nav.setAttribute("aria-label", "设置内容");
  const items = node("ul");
  const links = pages.map(page => {
    const link = node("a", page.label);
    link.dataset.f = "settings-" + page.id;
    const item = node("li");
    item.append(link);
    items.append(item);
    return link;
  });
  nav.append(items);
  const main = node("div", "", "settings-main");
  const heading = node("h2", "", "visually-hidden");
  scope.workspaceSelect.dataset.f = "settings-workspace";
  const workspace = node("div", "", "filters");
  workspace.append(filterField("工作区", scope.workspaceSelect, "settings-workspace"));
  const body = node("div");
  main.append(heading, workspace, body);
  nav.hidden = workspace.hidden = true;
  frame.append(nav, main);
  element.append(top, frame);

  let params = [];
  let ticket = 0;
  let shown = "";
  let leave;

  const closeOwnPanel = () => {
    if (context.panel.key.startsWith("settings:")) context.closePanel();
  };

  async function show() {
    const current = ++ticket;
    const { path: [wanted, productID], query } = readQuery(params);
    if (!await scope.choose(productID) || current !== ticket) return;
    const permissions = scope.permissions();
    const { offered, id } = settingsPage(wanted, {
      ...permissions, administrator: context.identity.administrator, product: Boolean(scope.product),
      // A list that was not read is said so on the page, not taken as none.
      readsContracts: scope.readsContracts() || Boolean(scope.failure),
    });
    pages.forEach((page, index) => {
      const link = links[index];
      link.parentNode.hidden = !offered.includes(page.id);
      link.href = writeQuery(["settings", page.id, scope.product].filter(Boolean));
      if (page.id === id) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    });
    const at = pages.find(page => page.id === id);
    const alone = offered.length < 2;
    nav.hidden = alone;
    frame.classList.toggle("alone", alone);
    title.textContent = alone && at ? at.label : "设置";
    heading.textContent = at?.label || "";
    heading.hidden = alone;
    scope.productSelect.hidden = context.products().length < 2 || id === "register";
    workspace.hidden = id !== "history" || scope.workspaces < 2;
    if (!at) {
      actions.replaceChildren();
      body.replaceChildren(node("p", "当前身份在这个产品里没有可以设置的内容。", "empty"));
      return;
    }
    const key = id + " " + scope.product;
    if (shown !== key) closeOwnPanel();
    shown = key;
    // The address says what is on show; the filters belong to the page asked.
    const address = writeQuery(["settings", id, scope.product].filter(Boolean), id === wanted ? query : {});
    if (location.hash !== address) history.replaceState(null, "", address);

    const page = id === "register" ? scope.registration(created) : at.page(scope, show);
    if (body.firstChild !== page.element) body.replaceChildren(page.element);
    if (actions.firstChild !== page.actions) actions.replaceChildren(page.actions);
    page.start(id === wanted ? query : {});
    // A narrow navigation is one row that scrolls: the page on show is in it.
    links[pages.indexOf(at)].scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  async function created(product) {
    await context.reload();
    context.navigate("settings/product/" + product.product_id);
    context.toast("已登记 " + product.display_name);
  }

  scope.productSelect.onchange = () => {
    const { path: [page] } = readQuery(params);
    context.navigate("settings/" + (page || "product") + "/" + scope.productSelect.value);
  };
  scope.workspaceSelect.onchange = () => {
    scope.chooseWorkspace(scope.workspaceSelect.value);
    show();
  };

  return {
    element,
    start(next) {
      params = next;
      leave ||= context.onProducts(() => queueMicrotask(show));
      show();
    },
    stop() {
      ticket++;
      leave?.();
      leave = undefined;
    },
    keydown(event) {
      const search = body.querySelector("input[type=\"search\"]");
      if (event.key !== "/" || !search) return false;
      event.preventDefault();
      search.focus();
      return true;
    },
  };
}

// offersSettings tells whether any page has something for the caller, given the
// answers of getCallerInProduct: a place in the rail that leads nowhere is not
// offered.
export function offersSettings(administrator, callers) {
  return Boolean(administrator) || callers.some(caller => {
    const own = permitted(caller);
    return own.owner || own.securityAdmin || own.securityReviewer || own.auditor ||
      Boolean(caller?.workspaces.some(item => readsEvidence(item.roles, false)));
  });
}

export const settingsView = {
  id: "settings", label: "设置", icon: "settings", place: "foot",
  available: context => offersSettings(context.identity.administrator,
    context.products().map(item => context.caller(item.product_id))),
  create,
};
