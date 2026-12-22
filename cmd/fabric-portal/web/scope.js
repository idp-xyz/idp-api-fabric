// The product and workspace the views of one asset and of the settings work
// in, and the panels of before built for them. One scope serves both views,
// so that the debug history of the documentation is there in the settings.
import { accessBlockPanel } from "./access-blocks.js";
import { auditPanel } from "./audit.js";
import { catalogPanel } from "./catalog.js";
import { documentationPanel } from "./documentation.js";
import { readsEvidence } from "./evidence.js";
import { managementPanel } from "./management.js";
import { field, fill, list, node, productPath } from "./workbench.js";

const scopes = new WeakMap();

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
  let selected; // {controller, workspace, roles, catalog, documentation}
  let productPanels = { controller: new AbortController() };
  const listeners = new Set();
  const hooks = { detail() {}, publish() {}, reference() {}, openAsset() {}, showReference() {}, history() {} };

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
    hooks,
    choose,
    get product() { return product; },
    get workspace() { return workspaceID(); },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    permissions: roles,
    readsDocumentation: () => Boolean(selected) && readsEvidence(roles().workspace, roles().owner),
    reset() {
      dropProduct();
      product = "";
    },

    catalog() {
      if (!selected) return null;
      const current = selected;
      current.catalog ||= catalogPanel({
        product, productName: productName(), workspace: current.workspace, roles: roles().workspace, owner: roles().owner,
        signal: current.controller.signal,
        onDetail: (name, asset) => hooks.detail(asset),
        onPublish: asset => hooks.publish(asset),
        onReference: scope.readsDocumentation() ? (asset, revisionID, operation) => hooks.reference(asset, revisionID, operation) : null,
      });
      return current.catalog;
    },

    documentation() {
      if (!scope.readsDocumentation()) return null;
      const current = selected;
      current.documentation ||= documentationPanel({
        product, workspace: current.workspace, signal: current.controller.signal,
        openAsset: (asset, revisionID) => hooks.openAsset(asset, revisionID),
        show: () => hooks.showReference(),
        onHistory: count => hooks.history(count),
      });
      return current.documentation;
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
      });
      return productPanels.blocks;
    },

    audit() {
      if (!roles().auditor) return null;
      productPanels.audit ||= auditPanel({ product, signal: productPanels.controller.signal });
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
