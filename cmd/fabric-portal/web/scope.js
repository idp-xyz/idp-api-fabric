// The product and workspace the settings work in, and the pages built for
// them.
import { accessBlockPanel } from "./access-blocks.js";
import { readsEvidence } from "./evidence.js";
import { historyOf } from "./request-history.js";
import { button, fill, list, node, productPath } from "./workbench.js";

const scopes = new WeakMap();

// A page whose module is loaded when it is first shown. actions is what it
// puts in the title bar.
function lazyPage(load) {
  const element = node("div");
  const actions = node("div", "", "set-actions");
  let loading;
  let query;
  return {
    element,
    actions,
    start(next) {
      query = next;
      loading ||= load().then(page => {
        element.replaceChildren(page.element);
        actions.replaceChildren(...page.actions || []);
        return page;
      });
      loading.then(page => page.start(query), () => {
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
  productSelect.setAttribute("aria-label", "产品");
  productSelect.dataset.f = "settings-product-select";
  const workspaceSelect = node("select");

  let product = "";
  let workspaces = [];
  let stale = false; // the list of workspaces is to be read again
  let failure = ""; // why it was not read
  let request = 0;
  let selected; // {controller, workspace}
  let pages = { controller: new AbortController() };
  let registration;

  const workspaceID = () => selected?.workspace || "";
  const roles = (workspace = workspaceID()) => context.roles(product, workspace);
  const productName = () => context.products().find(item => item.product_id === product)?.display_name || "";
  // The workspaces whose contracts, and so debug requests, the caller reads.
  const readable = () => workspaces.filter(item => {
    const held = roles(item.workspace_id);
    return readsEvidence(held.workspace, held.owner);
  });

  function dropWorkspace() {
    selected?.controller.abort();
    selected = undefined;
  }

  function drop() {
    dropWorkspace();
    pages.controller.abort();
    pages = { controller: new AbortController() };
  }

  function chooseWorkspace(id) {
    if (selected?.workspace === id) return;
    dropWorkspace();
    if (id) selected = { workspace: id, controller: new AbortController() };
    workspaceSelect.value = id;
  }

  // choose settles the product, keeping what already is, and reads its
  // workspaces. It answers false where a later call took over.
  async function choose(productID = "") {
    const products = context.products();
    const id = products.some(item => item.product_id === productID) ? productID
      : products.some(item => item.product_id === product) ? product : products[0]?.product_id || "";
    fill(productSelect, products, "product_id", item => item.display_name);
    productSelect.value = id;
    const ticket = ++request;
    if (id !== product) {
      drop();
      product = id;
      workspaces = [];
      stale = true;
    }
    if (stale) {
      const reads = context.roles(id).owner || context.caller(id)?.workspaces.length > 0;
      let found = [];
      let refused = "";
      // Only the request history needs this list: without it the other pages
      // still work.
      try {
        if (id && reads) found = await list(productPath(id) + "/workspaces", pages.controller.signal);
      } catch (error) {
        refused = error.message;
      }
      if (ticket !== request) return false;
      workspaces = found;
      failure = refused;
      stale = Boolean(refused);
    }
    const offered = readable();
    fill(workspaceSelect, offered, "workspace_id", item => item.display_name);
    chooseWorkspace(offered.some(item => item.workspace_id === workspaceID()) ? workspaceID() : offered[0]?.workspace_id || "");
    workspaceSelect.value = workspaceID();
    return true;
  }

  const forProduct = (name, load) => {
    const { signal } = pages.controller;
    const options = { context, product, productName: productName(), owner: context.roles(product).owner, signal };
    return pages[name] ||= lazyPage(() => load(options));
  };

  const scope = {
    productSelect,
    workspaceSelect,
    choose,
    chooseWorkspace,
    get product() { return product; },
    get workspaces() { return readable().length; },
    get failure() { return failure; },
    permissions: () => context.roles(product),
    readsContracts: () => readable().length > 0,
    reset() {
      drop();
      product = "";
    },

    // The debug requests of the workspace, which the contract view keeps.
    history(retry) {
      if (failure) {
        const element = node("p", "", "notice error");
        element.setAttribute("role", "alert");
        const again = button("重试", "small", "refresh");
        again.onclick = retry;
        element.append(node("span", "没有读到工作区。" + failure + " "), again);
        return { element, actions: node("div"), start() {} };
      }
      if (!selected) return null;
      if (!selected.history) {
        const element = historyOf(context).view(product, selected.workspace, { signal: selected.controller.signal });
        selected.history = { element, actions: node("div"), start() {} };
      }
      return selected.history;
    },

    productPage() {
      return forProduct("product", options => import("./management.js").then(({ productPage }) => productPage(options)));
    },

    workspacesPage() {
      return forProduct("workspaces", options => import("./management.js").then(({ workspacesPage }) => workspacesPage({
        ...options,
        async onCreated() {
          await context.reload();
          stale = true;
        },
      })));
    },

    audiences() {
      return forProduct("audiences", options => import("./management-targets.js").then(({ audiencesPage }) => audiencesPage(options)));
    },

    registration(onCreated) {
      registration ||= lazyPage(() => import("./management.js").then(({ registrationPage }) =>
        registrationPage({ context, signal: context.signal, onCreated })));
      return registration;
    },

    blocks() {
      const { securityAdmin, securityReviewer } = context.roles(product);
      if (!securityAdmin && !securityReviewer) return null;
      pages.blocks ||= accessBlockPanel({
        product, productName: productName(), canBlock: securityAdmin, canClear: securityReviewer, signal: pages.controller.signal,
        // The board knows which targets lost their audience.
        removed: async () => {
          if (!context.board.product(product)?.read) await context.board.refresh(product);
          return context.board.product(product)?.removed || [];
        },
      });
      return pages.blocks;
    },

    audit() {
      if (!context.roles(product).auditor) return null;
      const id = product;
      const { signal } = pages.controller;
      pages.audit ||= lazyPage(() => import("./audit.js").then(({ auditPanel }) => auditPanel({ product: id, signal })));
      return pages.audit;
    },
  };
  return scope;
}
