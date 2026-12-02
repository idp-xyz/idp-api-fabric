import { api, facts, fill, list, productPath } from "./workbench.js";
import { accessBlockPanel } from "./access-blocks.js";
import { auditPanel } from "./audit.js";
import { catalogPanel } from "./catalog.js";
import { dashboardPanel } from "./dashboard.js";
import { documentationPanel } from "./documentation.js";
import { readDetails, readsEvidence } from "./evidence.js";
import { managementPanel } from "./management.js";

const el = id => document.getElementById(id);
const productSelect = el("product");
const workspaceSelect = el("workspace");

// Each view is one entry of the sidebar. The workspace views need a
// workspace, and the interface documentation, with the history of the debug
// requests sent from it, a role in the workspace that reads contracts;
// access control is for the security roles of the product, and the audit
// records for its auditors.
const pages = {
  dashboard: {
    title: "工作台",
    subtitle: "查看当前工作区的 API 资产、契约检查和发布状态。",
  },
  catalog: {
    title: "API 目录",
    subtitle: "每个 API 资产是一组一起出版本和发布的接口。选择一个，查看它的接口、契约修订、检查结果和发布状态。",
  },
  reference: {
    title: "接口文档",
    subtitle: "阅读当前工作区 HTTP API 已生效的接口文档，并在登记的调试环境中调试。",
  },
  history: {
    title: "请求历史",
    subtitle: "回看在「接口文档」里发送过的调试请求，并还原到调试中。",
  },
  management: {
    title: "管理设置",
    subtitle: "管理产品、工作区、角色和发布目标。",
  },
  security: {
    title: "发布访问控制",
    subtitle: "查看发布目标的访问状态、阻断记录和边缘传播结果。",
  },
  audit: {
    title: "审计记录",
    subtitle: "按操作、人员和时间查询当前产品的审计记录。",
  },
};
const defaultTitle = "契约检查与发布";

let productRequest;
let view;
let caller;
let administrator = false;
let blocks;
let audit;
let management;
let shownView = "dashboard";
let detailName = "";
const available = new Set();

function notice(text = "", error = false) {
  const item = el("notice");
  item.hidden = !text;
  item.classList.toggle("error", error);
  item.textContent = text;
}

function report(error) {
  if (error.name === "AbortError") return;
  notice(error.message, true);
}

function heading(title, subtitle = "") {
  el("workbench-title").textContent = title;
  el("subtitle").textContent = subtitle;
  el("subtitle").hidden = !subtitle;
}

// The breadcrumb ends with the open asset while the catalog shows one.
function trail() {
  const detail = shownView === "catalog" && !el("catalog-view").hidden ? detailName : "";
  const current = el("crumb-detail");
  current.textContent = detail;
  current.hidden = !detail;
  el("page-head").classList.toggle("visually-hidden", Boolean(detail));
  el("crumb-view").textContent = available.has(shownView) ? pages[shownView].title : defaultTitle;
  for (const item of [el("crumb-view"), current]) item.removeAttribute("aria-current");
  (detail ? current : el("crumb-view")).setAttribute("aria-current", "page");
}

function offer(names) {
  available.clear();
  for (const name of names) available.add(name);
  for (const name of Object.keys(pages)) el("nav-" + name).closest("li").hidden = !available.has(name);
  el("nav-workspace").hidden = !available.has("dashboard");
  el("nav-product").hidden = !available.has("management") && !available.has("security") && !available.has("audit");
}

function showView(name) {
  if (name && !available.has(name)) name = [...available][0] || "";
  for (const mode of Object.keys(pages)) {
    el(mode + "-view").hidden = name !== mode;
    const item = el("nav-" + mode);
    if (name === mode) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
  if (name) {
    shownView = name;
    heading(pages[name].title, pages[name].subtitle);
  }
  el("page-head").classList.toggle("workspace-overview", name === "dashboard");
  el("open-catalog").hidden = name !== "dashboard" || !view || !available.has("catalog");
  trail();
  if (name === "catalog") view?.catalog.start();
  if (name === "reference") view?.reference?.start();
  if (name === "dashboard") view?.dashboard.start();
  if (name === "management") management?.start();
  if (name === "security") blocks?.start();
  if (name === "audit") audit?.start();
}

// On a narrow screen the sidebar is a drawer over the page, closed by a
// choice in it, by Escape or by a tap beside it.
const narrow = matchMedia("(max-width: 48rem)");
const menu = el("menu");
const isOpen = () => document.body.classList.contains("drawer-open");

function drawer(open, restore = true) {
  const wasOpen = isOpen();
  document.body.classList.toggle("drawer-open", open);
  menu.setAttribute("aria-expanded", String(open));
  menu.setAttribute("aria-label", open ? "关闭导航" : "打开导航");
  el("shade").hidden = !open;
  el("main-area").inert = open;
  if (open) (el("sidebar").querySelector(".nav-item[aria-current]") ||
    el("sidebar").querySelector(".nav-group:not([hidden]) li:not([hidden]) > .nav-item"))?.focus();
  else if (wasOpen && restore) menu.focus();
}

function navigate(name) {
  showView(name);
  scrollTo(0, 0);
  if (isOpen()) {
    drawer(false, false);
    el("main").focus();
  }
}

async function refreshProducts(preferred, signal) {
  const products = await list("/v1/products", signal);
  if (signal?.aborted) return;
  fill(productSelect, products, "product_id", item => item.display_name);
  if (products.some(item => item.product_id === preferred)) productSelect.value = preferred;
  el("scope").hidden = !products.length;
}

function mountManagement({ product, productName, owner, signal }) {
  management = managementPanel({
    product, productName, owner, signal, caller, administrator,
    onProductCreated: async created => {
      await refreshProducts(created.product_id, signal);
      if (signal.aborted) return;
      await chooseProduct();
      if (productSelect.value === created.product_id) notice("已登记 " + created.display_name + "。");
    },
    onWorkspaceCreated: async created => {
      await chooseProduct({ workspaceId: created.workspace_id });
      if (workspaceSelect.value === created.workspace_id) notice("已创建 " + created.display_name + "。");
    },
    onAccessChanged: async () => {
      const workspaceId = workspaceSelect.value;
      await refreshProducts(product, signal);
      if (!signal.aborted) await chooseProduct({ workspaceId });
    },
  });
  el("management-view").replaceChildren(management.element);
}

async function chooseProduct({ workspaceId } = {}) {
  productRequest?.abort();
  view?.controller.abort();
  view = null;
  blocks = null;
  audit = null;
  management = null;
  notice();
  clearWorkspace();
  el("security-view").replaceChildren();
  el("audit-view").replaceChildren();
  el("management-view").replaceChildren();
  el("workspace-field").hidden = true;
  offer([]);
  showView("");
  heading(defaultTitle);
  workspaceSelect.replaceChildren();
  workspaceSelect.onchange = null;
  workspaceSelect.disabled = true;
  const controller = new AbortController();
  productRequest = controller;
  const { signal } = controller;
  const product = productSelect.value;
  if (!product) {
    el("context").textContent = administrator ? "" : "当前身份没有可见的产品。";
    if (administrator) {
      mountManagement({ signal });
      offer(["management"]);
      showView("management");
    }
    return;
  }
  el("context").textContent = "正在读取产品和工作区…";
  const callerInProduct = await api(productPath(product) + "/caller", { signal });
  if (signal.aborted) return;
  const { roles } = callerInProduct;
  const owner = roles.includes("product_owner");
  const canSeeWorkspace = owner || callerInProduct.workspaces.length > 0;
  const canBlock = roles.includes("security_admin");
  const canClear = roles.includes("security_reviewer");
  const canAudit = roles.includes("internal_auditor");
  const productName = productSelect.selectedOptions[0].text;
  if (administrator || owner) mountManagement({ product, productName, owner, signal });
  if (canBlock || canClear) {
    blocks = accessBlockPanel({ product, productName, caller, canBlock, canClear, signal });
    el("security-view").replaceChildren(blocks.element);
  }
  if (canAudit) {
    audit = auditPanel({ product, signal });
    el("audit-view").replaceChildren(audit.element);
  }
  const productViews = [
    ...(management ? ["management"] : []), ...(blocks ? ["security"] : []), ...(audit ? ["audit"] : []),
  ];
  const workspaces = canSeeWorkspace ? await list(productPath(product) + "/workspaces", signal) : [];
  if (signal.aborted) return;
  if (!workspaces.length && productViews.length) {
    management?.setWorkspace("");
    el("context").textContent = "";
    offer(productViews);
    showView(shownView);
    return;
  }
  if (!canSeeWorkspace) {
    el("context").textContent = "当前身份在此产品下没有可用的工作区。";
    return;
  }
  el("context").textContent = "";
  el("workspace-field").hidden = false;
  // The workspace decides the rest of what is offered, and shows the view.
  offer(["dashboard", "catalog", ...productViews]);
  fill(workspaceSelect, workspaces, "workspace_id", item => item.display_name);
  if (workspaces.some(item => item.workspace_id === workspaceId)) workspaceSelect.value = workspaceId;
  workspaceSelect.onchange = () => chooseWorkspace(product, callerInProduct, productViews);
  chooseWorkspace(product, callerInProduct, productViews);
}

function clearWorkspace() {
  detailName = "";
  el("dashboard-view").replaceChildren();
  el("catalog-view").replaceChildren();
  el("reference-view").replaceChildren();
  el("history-view").replaceChildren();
  el("nav-history-count").textContent = "";
  trail();
}

// The catalog, the documentation and the dashboard read on their own and
// report in place. The roles of the workspace decide what the catalog lets
// the caller do, and whether there is documentation for the caller to read.
function chooseWorkspace(product, callerInProduct, productViews) {
  view?.controller.abort();
  view = null;
  clearWorkspace();
  notice();
  const workspace = workspaceSelect.value;
  const productName = productSelect.selectedOptions[0].text;
  management?.setWorkspace(workspace, workspaceSelect.selectedOptions[0]?.text);
  if (!workspace) {
    showView(shownView);
    el("open-catalog").hidden = true;
    el("context").textContent = "当前产品没有可见的工作区。";
    return;
  }
  const roles = callerInProduct.workspaces.find(item => item.workspace_id === workspace)?.roles || [];
  const owner = callerInProduct.roles.includes("product_owner");
  const reads = readsEvidence(roles, owner);
  offer(["dashboard", "catalog", ...(reads ? ["reference", "history"] : []), ...productViews]);
  el("context").textContent = "";
  const selection = { controller: new AbortController() };
  view = selection;
  const { signal } = selection.controller;
  selection.catalog = catalogPanel({
    product, productName, workspace, roles, owner, signal,
    onDetail: name => {
      detailName = name;
      trail();
    },
    onReference: reads ? (asset, revisionId, operation) => {
      navigate("reference");
      selection.reference.open(asset, revisionId, operation);
    } : null,
  });
  if (reads) {
    selection.reference = documentationPanel({
      product, workspace, signal,
      openAsset: (asset, revisionId) => {
        navigate("catalog");
        selection.catalog.open(asset, revisionId);
      },
      show: () => navigate("reference"),
      // The count beside the entry says that a request sent was kept.
      onHistory: count => {
        el("nav-history-count").textContent = count ? String(count) : "";
      },
    });
    el("reference-view").replaceChildren(selection.reference.element);
    el("history-view").replaceChildren(selection.reference.history);
  }
  selection.dashboard = dashboardPanel({
    product, workspace, signal,
    openAsset: asset => {
      showView("catalog");
      selection.catalog.open(asset);
    },
  });
  el("catalog-view").replaceChildren(selection.catalog.element);
  el("dashboard-view").replaceChildren(selection.dashboard.element);
  showView(shownView);
}

async function start() {
  el("context").textContent = "正在验证登录…";
  const identity = await api("/v1/caller");
  caller = identity.principal;
  administrator = identity.platform_administrator;
  el("account-foot").textContent = caller.subject;
  el("account").textContent = "当前身份 " + caller.subject;
  el("account-chip").title = caller.subject;
  el("avatar").textContent = caller.subject.slice(0, 1).toUpperCase();
  el("account-chip").hidden = el("sidebar-foot").hidden = false;
  el("system-foot").append(readDetails("服务信息", signal => Promise.all([
    api("/healthz", { signal }), api("/version", { signal }),
  ]), ([health, build]) => facts([
    ["API", health.status === "ok" ? "可用" : health.status], ["版本", build.version],
    ["提交", build.commit], ["构建时间", build.built_at],
  ]), new AbortController().signal));
  await refreshProducts();
  el("workbench").hidden = false;
  await chooseProduct();
}

productSelect.onchange = () => chooseProduct().catch(report);
for (const name of Object.keys(pages)) el("nav-" + name).onclick = () => navigate(name);
el("open-catalog").onclick = () => {
  navigate("catalog");
  view?.catalog.showList();
  el("workbench-title").focus();
};
menu.onclick = () => drawer(!isOpen());
el("shade").onclick = () => drawer(false);
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && isOpen()) drawer(false);
});
narrow.addEventListener("change", () => {
  if (!narrow.matches && isOpen()) drawer(false, false);
});
start().catch(error => {
  el("context").textContent = "";
  report(error);
});
