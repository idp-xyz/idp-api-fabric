// What the permission view decides without a page: the roles there are, who
// may grant and revoke which, the matrix of a workspace and whom the product
// knows. Tested by testdata/views_test.mjs.

import { namesMe } from "./person-model.js";

export const workspaceRoles = [
  { id: "workspace_maintainer", name: "工作区维护人", about: "登记和维护这里的 API" },
  { id: "internal_author", name: "契约作者", about: "导入契约，运行检查" },
  { id: "internal_publisher", name: "发布人", about: "生成版本，发到各个去向" },
  { id: "internal_reader", name: "内部读者", about: "看目录和版本，读和试调已发布的文档" },
];
// Nobody is made a reviewer any more; who still is one is shown.
export const reviewerRole = { id: "internal_reviewer", name: "历史评审人", about: "以前评审用，现在只能看，不再授予" };

export const productRoles = [
  { id: "product_owner", name: "产品负责人", about: "管工作区、成员和产品角色" },
  { id: "security_admin", name: "安全管理员", about: "出事时停止访问" },
  { id: "security_reviewer", name: "安全评审人", about: "解除停止" },
  { id: "internal_auditor", name: "产品审计员", about: "只看审计记录，由平台管理员任命" },
];

export const roleName = id => [...workspaceRoles, reviewerRole, ...productRoles].find(role => role.id === id)?.name || id;

export const principalKey = principal => principal.issuer + "\n" + principal.subject;
export const samePrincipal = (a, b) => principalKey(a) === principalKey(b);

// productRules says what the viewer may do with a product role. An owner
// grants and revokes all but that of an auditor; a platform administrator that
// does not own the product names owners, without reading who they are, and
// appoints and dismisses auditors.
export function productRules(role, { owner, administrator }) {
  if (owner) {
    const own = role !== "internal_auditor";
    return { grant: own, revoke: own, read: true };
  }
  return {
    grant: administrator && (role === "product_owner" || role === "internal_auditor"),
    revoke: administrator && role === "internal_auditor",
    read: administrator && role === "internal_auditor",
  };
}

const bySubject = (a, b) => a.principal.subject.localeCompare(b.principal.subject, "zh-CN") || a.principal.issuer.localeCompare(b.principal.issuer);

// rowsOf makes one row for each principal of the assignments: what it holds,
// role by role, with the id that revokes it, and since when the oldest of
// these is in force.
export function rowsOf(assignments, key, idKey) {
  const rows = new Map();
  for (const item of assignments) {
    const id = principalKey(item[key]);
    if (!rows.has(id)) rows.set(id, { id, principal: item[key], held: new Map(), since: undefined });
    const row = rows.get(id);
    row.held.set(item.role, item[idKey]);
    if (item.granted_at && (!row.since || new Date(item.granted_at) < new Date(row.since))) row.since = item.granted_at;
  }
  return [...rows.values()].sort(bySubject);
}

// matches tells whether what was typed names the principal, by 「我」, its
// subject (or the start of it that is shown) or its issuer.
export function matches(principal, query, self) {
  const wanted = query.trim().toLowerCase().replace(/…$/, "");
  return !wanted || namesMe(principal, wanted, self) ||
    principal.subject.toLowerCase().includes(wanted) || principal.issuer.toLowerCase().includes(wanted);
}

export const filterPeople = (rows, { q = "", role = "" }) =>
  rows.filter(row => matches(row.principal, q) && (!role || row.held.has(role)));

// The people of a workspace are counted once, whatever they hold in it.
export const headcount = memberships => new Set((memberships || []).map(item => principalKey(item.member))).size;

// columnsOf is the workspace roles to show: that of reviewers only while
// somebody has it.
export const columnsOf = rows => rows.some(row => row.held.has(reviewerRole.id)) ? [...workspaceRoles, reviewerRole] : workspaceRoles;

// poolOf lists whom the product knows, from the members of its workspaces and
// the holders of its roles, that are not members of the workspace shown. There
// is no company directory to add others from.
export function poolOf(memberships, roles, workspaceID) {
  const there = new Set((memberships.get(workspaceID) || []).map(item => principalKey(item.member)));
  const found = new Map();
  for (const items of memberships.values()) for (const item of items) found.set(principalKey(item.member), item.member);
  for (const item of roles) found.set(principalKey(item.principal), item.principal);
  return [...found].filter(([id]) => !there.has(id)).map(([id, principal]) => ({ id, principal })).sort(bySubject);
}

const failures = {
  LAST_OWNER: "产品至少要有一个所有者，这一项不能撤销。先让另一个人当所有者。",
  MEMBERSHIP_EXISTS: "对方已经有这个角色了。",
  ROLE_ASSIGNMENT_EXISTS: "对方已经有这个角色了。",
  MEMBERSHIP_NOT_FOUND: "这项授权已经被撤销了。",
  ROLE_ASSIGNMENT_NOT_FOUND: "这项授权已经被撤销了。",
  MEMBER_ISSUER_NOT_TRUSTED: "这个签发方不受本系统信任。",
  OWNER_ISSUER_NOT_TRUSTED: "这个签发方不受本系统信任。",
  AUDITOR_NOT_INDEPENDENT: "审计员必须独立：产品负责人和平台管理员不能当审计员，审计员也不能当负责人。",
  OUTCOME_UNCERTAIN: "不确定有没有做成，下面已重新读取，请核对。",
};

export const failureWords = error => failures[error.code] || error.message;
