import { api, button, card, confirmChange, facts, field, list, node, productPath, segment, timestamp, workspacePath } from "./workbench.js";
import { readDetails } from "./evidence.js";
import { liveStatus, principalFields, selectControl, setStatus, settingsForm } from "./management-fields.js";

const productRoles = {
  product_owner: "产品所有者",
  security_admin: "安全管理员",
  security_reviewer: "安全评审人",
  internal_auditor: "产品审计员",
};
const workspaceGrantRoles = {
  workspace_maintainer: "工作区维护者",
  internal_author: "契约作者",
  internal_publisher: "发布人",
  internal_reader: "内部读者",
};
const workspaceRoles = { ...workspaceGrantRoles, internal_reviewer: "历史评审人" };
const samePrincipal = (a, b) => a.issuer === b.issuer && a.subject === b.subject;

function assignments({
  title, scope, path, filter = "", principalKey, idKey, caller, allRoles, grantRoles,
  canRevoke, signal, onAccessChanged,
}) {
  const refresh = button("刷新", "small secondary", "refresh");
  const section = card(title, { level: "h2", iconName: "shield", actions: [refresh] });
  const status = liveStatus();
  const records = node("ul", "", "settings-records");
  const role = selectControl(grantRoles, "请选择角色");
  const principal = principalFields(caller.issuer, idKey);
  const grant = settingsForm("授予角色", [...principal.fields, field("角色", role, idKey + "-role")], signal, async () => {
    const payload = { [principalKey]: principal.value(), role: role.value };
    const assignment = await api(path, { data: payload, signal });
    if (signal.aborted) return "";
    grant.reset();
    if (samePrincipal(assignment[principalKey], caller)) await onAccessChanged();
    else await load();
    return "已授予 " + allRoles[assignment.role] + "。";
  });
  section.append(grant, status, records);

  let pending;
  function render(assignment) {
    const row = node("li", "", "settings-record");
    const subject = assignment[principalKey];
    const heading = node("div", "", "settings-record-title");
    heading.append(node("strong", subject.subject), node("span", subject.issuer, "muted"));
    const roleName = allRoles[assignment.role] || assignment.role;
    const itemPath = path + "/" + segment(assignment[idKey]);
    const actions = node("div", "", "inline");
    actions.append(node("span", roleName, "badge"));
    const detail = readDetails("查看授权", current => api(itemPath, { signal: current }), item => facts([
      ["范围", scope], ["主体", item[principalKey].subject], ["签发方", item[principalKey].issuer],
      ["角色", allRoles[item.role] || item.role], ["授予时间", timestamp(item.granted_at)], ["授权 ID", item[idKey]],
    ], "facts compact"), signal);
    row.append(heading, actions, detail);
    if (canRevoke(assignment)) {
      const revoke = button("撤销", "small secondary");
      revoke.setAttribute("aria-label", "撤销 " + subject.subject + " 的" + roleName);
      revoke.onclick = async () => {
        revoke.disabled = true;
        setStatus(status);
        try {
          if (!(await confirmChange("撤销授权", [
            ["范围", scope], ["主体", subject.subject], ["签发方", subject.issuer], ["角色", roleName],
          ], "确认撤销", signal))) return;
          await api(itemPath, { method: "DELETE", signal });
          if (signal.aborted) return;
          if (samePrincipal(subject, caller)) await onAccessChanged();
          else await load();
          if (!signal.aborted) {
            setStatus(status, "已撤销 " + subject.subject + " 的" + roleName + "。");
            refresh.focus({ preventScroll: true });
          }
        } catch (error) {
          if (!signal.aborted) setStatus(status, error.message, true);
        } finally {
          if (!signal.aborted) revoke.disabled = false;
        }
      };
      actions.append(revoke);
    }
    return row;
  }

  async function load() {
    pending?.abort();
    pending = new AbortController();
    const current = AbortSignal.any([pending.signal, signal]);
    refresh.disabled = true;
    setStatus(status, "正在读取授权…");
    try {
      const items = await list(path + filter, current);
      if (current.aborted) return;
      records.replaceChildren(...items.map(render));
      setStatus(status, items.length ? "" : "当前范围还没有此类授权。");
    } catch (error) {
      if (!current.aborted) setStatus(status, error.message, true);
    } finally {
      if (!current.aborted) refresh.disabled = false;
    }
  }

  refresh.onclick = load;
  return { section, load };
}

export function productAssignments({ product, productName, caller, owner, signal, onAccessChanged }) {
  const grantRoles = owner ? {
    product_owner: productRoles.product_owner, security_admin: productRoles.security_admin, security_reviewer: productRoles.security_reviewer,
  } : { product_owner: productRoles.product_owner, internal_auditor: productRoles.internal_auditor };
  return assignments({
    title: owner ? "产品角色" : "产品所有者与审计员",
    scope: productName, path: productPath(product) + "/role-assignments",
    filter: owner ? "" : "?role=internal_auditor", principalKey: "principal", idKey: "role_assignment_id",
    caller, allRoles: productRoles, grantRoles, canRevoke: item => owner ? item.role !== "internal_auditor" : item.role === "internal_auditor",
    signal, onAccessChanged,
  });
}

export function workspaceMemberships({ product, workspace, workspaceName, caller, signal, onAccessChanged }) {
  const section = assignments({
    title: "成员 · " + workspaceName,
    scope: workspaceName, path: workspacePath(product, workspace) + "/memberships",
    principalKey: "member", idKey: "membership_id", caller,
    allRoles: workspaceRoles, grantRoles: workspaceGrantRoles, canRevoke: () => true, signal, onAccessChanged,
  });
  section.section.insertBefore(readDetails("查看工作区信息", current => api(workspacePath(product, workspace), { signal: current }),
    item => facts([["名称", item.display_name], ["键", item.workspace_key], ["工作区 ID", item.workspace_id],
      ["创建时间", timestamp(item.created_at)]], "facts compact"), signal), section.section.children[1]);
  return section;
}
