// The settings: the management of a product, the access control of its
// publication targets, its audit records and the history of the debug
// requests sent from the contract view. Each tab is offered to the roles that
// can use it. #settings/<tab>/<product>, then what the tab keeps of its filters
// as name=value.
import { permissions as permitted } from "./access.js";
import { readsEvidence } from "./evidence.js";
import { readQuery } from "./route-model.js";
import { scopeOf } from "./scope.js";
import { button, node } from "./workbench.js";

const tabs = [
  { id: "management", label: "管理设置", panel: scope => scope.management(), none: "管理设置需要平台管理员或产品负责人。" },
  { id: "security", label: "发布访问控制", panel: scope => scope.blocks(), none: "发布访问控制需要安全角色。" },
  { id: "audit", label: "审计记录", panel: scope => scope.audit(), none: "审计记录需要产品审计员角色。" },
  { id: "history", label: "请求历史", panel: scope => scope.history(), none: "当前身份不能读取这个工作区的契约。" },
];

function create(context) {
  const scope = scopeOf(context);
  const element = node("div", "", "legacy-view");
  const top = node("div", "", "top");
  const group = node("div", "", "seg");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "设置内容");
  const controls = tabs.map(tab => {
    const control = button(tab.label);
    control.onclick = () => context.navigate("settings/" + tab.id + (scope.product ? "/" + scope.product : ""));
    group.append(control);
    return control;
  });
  top.append(node("h1", "设置"), group);
  const body = node("div");
  element.append(top, scope.bar, body);
  let params = [];
  let ticket = 0;
  let leave;

  async function show() {
    const current = ++ticket;
    const { path: [wanted, productID], query } = readQuery(params);
    try {
      if (!await scope.choose(productID) || current !== ticket) return;
    } catch (error) {
      if (current === ticket) body.replaceChildren(node("p", error.message, "notice error"));
      return;
    }
    const permissions = scope.permissions();
    const offered = [
      context.identity.administrator || permissions.owner, permissions.securityAdmin || permissions.securityReviewer,
      permissions.auditor, scope.readsContracts(),
    ];
    const index = tabs.findIndex((tab, i) => tab.id === wanted && offered[i]);
    const at = index >= 0 ? index : offered.findIndex(Boolean);
    controls.forEach((control, i) => {
      control.hidden = !offered[i];
      control.setAttribute("aria-pressed", String(i === at));
    });
    group.hidden = at < 0;
    if (at < 0) {
      body.replaceChildren(node("p", "当前身份在这个产品里没有可以设置的内容。", "empty"));
      return;
    }
    const tab = tabs[at];
    const panel = tab.panel(scope);
    if (body.firstChild !== panel.element) body.replaceChildren(panel.element);
    panel.start?.(query);
  }

  return {
    element,
    start(next) {
      params = next;
      leave ||= scope.onChange(() => {
        params = readQuery(params).path.slice(0, 1);
        show();
      });
      if (scope.bar.parentNode !== element) top.after(scope.bar);
      show();
    },
    stop() {
      ticket++;
      leave?.();
      leave = undefined;
    },
  };
}

// offersSettings tells whether any tab has something for the caller, given the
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
