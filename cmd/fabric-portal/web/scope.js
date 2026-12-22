// The product and workspace the settings work in, and the panels built for
// them.
import { accessBlockPanel } from "./access-blocks.js";
import { readsEvidence } from "./evidence.js";
import { managementPanel } from "./management.js";
import { historyOf } from "./request-history.js";
import { field, fill, list, node, productPath } from "./workbench.js";

const scopes = new WeakMap();

// A panel whose module is loaded when it is first shown.
function lazyPanel(load) {
  const element = node("div");
  let loading;
  let query;
  return {
    element,
    start(next) {
      query = next;
      loading ||= load().then(panel => {
        element.replaceChildren(panel.element);
        return panel;
      });
      loading.then(panel => panel.start(query), () => {
        loading = undefined;
        element.replaceChildren(node("p", "这一页没有加载出来，刷新页面再试。", "notice error"));
      });
    },
  };
}

export function scopeOf(context) {
  if (!scopes.has(context)) scopes.set(context, createScope(context));
  return scopes.get(context);
}

function createScope(context) {
  const productSelect = node("select");
  const workspaceSelect = node("select");
  const bar = node("div", "", "scope");
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", "当前工作范围");
  const workspaceField = field("工作区", workspaceSelect, "workspace");
  bar.append(field("产品", productSelect, "product"), workspaceField);

  let product = "";
  let workspaces = [];
  let request = 0;
  let selected; // {controller, workspace}
  let productPanels = { controller: new AbortController() };
  const listeners = new Set();

  const workspaceID = () => selected?.workspace || "";
  const roles = () => context.roles(product, workspaceID());
  const productName = () => context.products().find(item => item.product_id === product)?.display_name || "";

  function dropWorkspace() {
    selected?.controller.abort();
    selected = undefined;
  }

  function dropProduct() {
    dropWorkspace();
    productPanels.controller.abort();
    productPanels = { controller: new AbortController() };
  }

  function chooseWorkspace(id) {
    if (selected?.workspace === id) return;
    dropWorkspace();
    if (id) selected = { workspace: id, controller: new AbortController() };
    workspaceSelect.value = id;
    productPanels.management?.setWorkspace(id, workspaces.find(item => item.workspace_id === id)?.display_name);
  }

  // choose settles the product and the workspace, keeping what already is.
  async function choose(productID = "", wantedWorkspace = "") {
    const products = context.products();
    const id = products.some(item => item.product_id === productID) ? productID
      : products.some(item => item.product_id === product) ? product : products[0]?.product_id || "";
    fill(productSelect, products, "product_id", item => item.display_name);
    productSelect.value = id;
    bar.hidden = !id;
    const ticket = ++request;
    if (id !== product) {
      dropProduct();
      product = id;
      workspaces = [];
      const permissions = context.roles(id);
      const reads = permissions.owner || context.caller(id)?.workspaces.length > 0;
      if (id && reads) workspaces = await list(productPath(id) + "/workspaces", productPanels.controller.signal);
      if (ticket !== request) return false;
      fill(workspaceSelect, workspaces, "workspace_id", item => item.display_name);
    }
    workspaceField.hidden = !workspaces.length;
    const target = workspaces.some(item => item.workspace_id === wantedWorkspace) ? wantedWorkspace
      : selected?.workspace || workspaces[0]?.workspace_id || "";
    chooseWorkspace(target);
    return true;
  }

  const scope = {
    bar,
    choose,
    get product() { return product; },
    get workspace() { return workspaceID(); },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    permissions: roles,
    readsContracts: () => Boolean(selected) && readsEvidence(roles().workspace, roles().owner),
    reset() {
      dropProduct();
      product = "";
    },

    // The debug requests of the workspace, which the contract view keeps.
    history() {
      if (!scope.readsContracts()) return null;
      selected.history ||= { element: historyOf(context).view(product, selected.workspace, { signal: selected.controller.signal }) };
      return selected.history;
    },

    management() {
      const owner = roles().owner;
      if (!context.identity.administrator && !owner) return null;
      if (!productPanels.management) {
        const id = product;
        productPanels.management = managementPanel({
          product: id || undefined, productName: productName(), owner, signal: productPanels.controller.signal,
          caller: context.identity.principal, administrator: context.identity.administrator,
          onProductCreated: async created => {
            await context.reload();
            await choose(created.product_id);
            listeners.forEach(listener => listener());
            context.toast("已登记 " + created.display_name);
          },
          onWorkspaceCreated: async created => {
            await context.reload();
            scope.reset();
            await choose(id, created.workspace_id);
            listeners.forEach(listener => listener());
            context.toast("已创建 " + created.display_name);
          },
          onAccessChanged: async () => {
            const workspace = workspaceID();
            await context.reload();
            scope.reset();
            await choose(id, workspace);
            listeners.forEach(listener => listener());
          },
        });
        if (id) productPanels.management.setWorkspace(workspaceID(), workspaces.find(item => item.workspace_id === workspaceID())?.display_name);
      }
      return productPanels.management;
    },

    blocks() {
      const { securityAdmin, securityReviewer } = roles();
      if (!securityAdmin && !securityReviewer) return null;
      productPanels.blocks ||= accessBlockPanel({
        product, productName: productName(), canBlock: securityAdmin, canClear: securityReviewer, signal: productPanels.controller.signal,
        // The board knows which targets lost their audience.
        removed: async () => {
          if (!context.board.product(product)?.read) await context.board.refresh(product);
          return context.board.product(product)?.removed || [];
        },
      });
      return productPanels.blocks;
    },

    audit() {
      if (!roles().auditor) return null;
      const id = product;
      const { signal } = productPanels.controller;
      productPanels.audit ||= lazyPanel(() => import("./audit.js").then(({ auditPanel }) => auditPanel({ product: id, signal })));
      return productPanels.audit;
    },
  };

  productSelect.onchange = () => choose(productSelect.value).then(ok => ok && listeners.forEach(listener => listener()),
    error => context.toast(error.message));
  workspaceSelect.onchange = () => {
    chooseWorkspace(workspaceSelect.value);
    listeners.forEach(listener => listener());
  };
  return scope;
}
