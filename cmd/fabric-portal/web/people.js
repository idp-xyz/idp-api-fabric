// Who may do what. A product owner sees the members of each workspace against
// the roles, and the roles of the product, and grants and revokes them; a
// platform administrator does what it may of the product roles; everybody sees
// its own. A person is dragged, picked up or chosen from a menu onto a role.
// There is no company directory: whom to drag are those the product knows.
import { readsProduct } from "./access.js";
import { principalFields, selectControl } from "./management-fields.js";
import {
  columnsOf, failureWords, poolOf, principalKey, productRoles, productRules, reviewerRole, roleName, rowsOf, samePrincipal,
  workspaceRoles,
} from "./people-model.js";
import { pooled } from "./pool.js";
import { scopeOf } from "./scope.js";
import { api, button, field, list, node, productPath, segment, workspacePath } from "./workbench.js";

const chosen = { product: "", workspace: "" };

function setup(context) {
  context.palette.register(() => context.products().map(product => ({
    title: "权限：" + product.display_name, hint: "视图", icon: "people", keywords: "members roles quanxian chengyuan " + product.product_key,
    extra: true, run: () => context.navigate("people/" + product.product_id),
  })));
}

function create(context) {
  const element = node("div", "", "people-view");
  const top = node("div", "", "top");
  const productSelect = node("select");
  productSelect.setAttribute("aria-label", "产品");
  productSelect.dataset.f = "people-product";
  const again = button("", "ib", "refresh");
  again.setAttribute("aria-label", "刷新权限");
  again.title = "刷新";
  top.append(node("h1", "成员和权限"), productSelect, again);
  const notice = node("p", "", "notice error");
  notice.setAttribute("role", "alert");
  notice.hidden = true;
  const content = node("div", "", "people-content");
  element.append(top, notice, content);

  let data; // {product, viewer, workspaces, memberships, failed, roles, rolesError}
  let request;
  let busy = false;
  let leave = [];

  const productName = () => context.products().find(item => item.product_id === data.product)?.display_name || "";
  const rootOf = () => productPath(data.product);
  const membershipsPath = workspace => workspacePath(data.product, workspace) + "/memberships";
  const rolesPath = () => rootOf() + "/role-assignments";
  const workspaceName = id => data.workspaces.find(item => item.workspace_id === id)?.display_name || "";

  function say(text = "") {
    notice.textContent = text;
    notice.hidden = !text;
  }

  async function load() {
    request?.abort();
    request = new AbortController();
    const signal = AbortSignal.any([request.signal, context.signal]);
    const product = chosen.product;
    const viewer = { owner: context.roles(product).owner, administrator: context.identity.administrator };
    const next = { product, viewer, workspaces: [], memberships: new Map(), failed: new Map(), roles: [], rolesError: "" };
    if (data?.product !== product) {
      const wait = node("p", "正在读取权限…", "loading");
      wait.setAttribute("role", "status");
      content.replaceChildren(wait);
    }
    const reads = viewer.owner || readsProduct(context.caller(product));
    try {
      if (reads) next.workspaces = await list(productPath(product) + "/workspaces", signal);
    } catch (error) {
      next.workspaceError = error.message;
    }
    if (viewer.owner || viewer.administrator) {
      try {
        next.roles = await list(productPath(product) + "/role-assignments" + (viewer.owner ? "" : "?role=internal_auditor"), signal);
      } catch (error) {
        next.rolesError = error.message;
      }
    }
    if (viewer.owner) {
      await pooled(next.workspaces, async workspace => {
        try {
          next.memberships.set(workspace.workspace_id, await list(workspacePath(product, workspace.workspace_id) + "/memberships", signal));
        } catch (error) {
          next.failed.set(workspace.workspace_id, error.message);
        }
      });
    }
    if (signal.aborted) return;
    data = next;
    draw();
  }

  // change grants or revokes and reads the outcome again. A revocation, and
  // anything about the caller itself, is confirmed first.
  async function change({ principal, role, scope, revoke, requests }) {
    if (busy) return false;
    const own = samePrincipal(principal, context.identity.principal);
    if (revoke || own) {
      const ok = await context.confirm(revoke ? "撤销授权" : "给自己授权", [
        ["范围", scope], ["主体", principal.subject], ["签发方", principal.issuer], ["角色", role],
      ], revoke ? "确认撤销" : "确认授予", own ? "这是你自己的权限，改完马上生效。" : "");
      if (!ok) return false;
    }
    busy = true;
    say();
    content.setAttribute("aria-busy", "true");
    let done = true;
    // A request refused as it stands changed nothing: what was typed is kept.
    let unchanged = false;
    try {
      for (const send of requests) await send();
    } catch (error) {
      done = false;
      unchanged = error.status === 422;
      say(principal.subject + "：" + failureWords(error));
    }
    busy = false;
    content.removeAttribute("aria-busy");
    if (unchanged) return false;
    if (own) {
      // What the caller may do changed: everything is read again.
      scopeOf(context).reset();
      await context.reload().catch(error => say(error.message));
    } else await load();
    if (done) {
      const words = revoke ? "已撤销 " + principal.subject + " 的" + role : "已给 " + principal.subject + " " + role;
      context.toast(words);
      context.announce(words);
    }
    return done;
  }

  const grantMember = (workspace, principal, role) => change({
    principal, role: roleName(role), scope: workspaceName(workspace),
    requests: [() => api(membershipsPath(workspace), { data: { member: principal, role } })],
  });
  const revokeMember = (workspace, principal, held, role) => change({
    principal, role, scope: workspaceName(workspace), revoke: true,
    requests: held.map(id => () => api(membershipsPath(workspace) + "/" + segment(id), { method: "DELETE" })),
  });
  const grantRole = (principal, role) => change({
    principal, role: roleName(role), scope: productName(), requests: [() => api(rolesPath(), { data: { principal, role } })],
  });
  const revokeRole = (principal, id, role) => change({
    principal, role: roleName(role), scope: productName(), revoke: true,
    requests: [() => api(rolesPath() + "/" + segment(id), { method: "DELETE" })],
  });

  // --- the pieces -------------------------------------------------------------

  function who(principal) {
    const box = node("span", "", "person-name");
    box.append(node("b", principal.subject));
    if (principal.issuer !== context.identity.principal.issuer) box.append(node("small", principal.issuer, "mut"));
    if (samePrincipal(principal, context.identity.principal)) box.append(node("small", "你", "mut"));
    return box;
  }

  function check(row, role, { allowed, why, name, toggle }) {
    const input = node("input");
    input.type = "checkbox";
    input.checked = row.held.has(role.id);
    input.disabled = !allowed;
    input.dataset.f = "role-" + role.id + "-" + row.id;
    input.setAttribute("aria-label", row.principal.subject + "：" + role.name);
    if (why) input.title = why;
    input.onchange = async () => {
      const on = input.checked;
      // The box shows what is in force until the change is read back.
      input.checked = !on;
      await toggle(on, row.held.get(role.id), name);
    };
    return input;
  }

  function matrix({ caption, columns, rows, cell, head, last }) {
    const table = node("table", "", "matrix");
    table.append(node("caption", caption, "visually-hidden"));
    const thead = node("thead");
    const first = node("tr");
    const corner = node("th", "成员", "matrix-corner");
    corner.scope = "col";
    first.append(corner);
    for (const role of columns) {
      const th = node("th");
      th.scope = "col";
      th.append(node("span", role.name), node("small", role.about, "mut"));
      head?.(th, role);
      first.append(th);
    }
    if (last) {
      const end = node("th", "", "matrix-end");
      end.scope = "col";
      end.append(node("span", "移出", "visually-hidden"));
      first.append(end);
    }
    thead.append(first);
    const body = node("tbody");
    for (const row of rows) {
      const line = node("tr");
      const th = node("th");
      th.scope = "row";
      th.append(who(row.principal));
      line.append(th);
      for (const role of columns) {
        const td = node("td");
        td.dataset.l = role.name;
        td.append(cell(row, role));
        line.append(td);
      }
      if (last) {
        const td = node("td", "", "matrix-end");
        td.append(last(row));
        line.append(td);
      }
      body.append(line);
    }
    table.append(thead, body);
    const scroll = node("div", "", "matrix-scroll");
    scroll.append(table);
    return scroll;
  }

  // A form that names somebody the product may not know yet.
  function addForm({ title, id, roles, submit, send }) {
    const form = node("form", "", "add-person");
    const principal = principalFields(context.identity.principal.issuer, id);
    const role = selectControl(Object.fromEntries(roles.map(item => [item.id, item.name])), "请选择角色");
    role.dataset.f = id + "-role";
    principal.fields.forEach((item, index) => { item.querySelector("input").dataset.f = id + "-" + index; });
    const go = node("button", submit);
    go.type = "submit";
    go.dataset.f = id + "-submit";
    form.append(...principal.fields, field("角色", role, id + "-role"), go);
    form.onsubmit = async event => {
      event.preventDefault();
      if (await send(principal.value(), role.value)) content.querySelector("[data-f=\"" + id + "-1\"]")?.focus();
    };
    const box = node("section", "", "sec");
    box.append(node("h3", title), form);
    return box;
  }

  function membersSection() {
    const box = node("section", "", "pane");
    const workspace = chosen.workspace;
    if (!data.workspaces.length) {
      box.append(node("p", data.workspaceError || "这个产品还没有工作区。到「设置」里创建工作区后再添加成员。",
        data.workspaceError ? "notice error" : "mut"));
      return box;
    }
    const seg = node("div", "", "seg");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "工作区");
    for (const item of data.workspaces) {
      const control = button(item.display_name);
      control.dataset.f = "people-ws-" + item.workspace_id;
      control.setAttribute("aria-pressed", String(item.workspace_id === workspace));
      control.onclick = () => context.navigate("people/" + data.product + "/" + item.workspace_id);
      seg.append(control);
    }
    box.append(node("h2", "工作区成员"), seg);
    if (data.failed.has(workspace)) {
      const line = node("p", "", "notice error");
      const retry = button("再读一次", "", "refresh");
      retry.onclick = load;
      line.append(node("span", "没有读到这个工作区的成员。" + data.failed.get(workspace)), retry);
      box.append(line);
      return box;
    }
    const rows = rowsOf(data.memberships.get(workspace) || [], "member", "membership_id");
    const columns = columnsOf(rows);
    const known = poolOf(data.memberships, data.roles, workspace);
    const pool = node("div", "", "pool");
    pool.append(node("span", "产品里认识、还不在这里的人：", "mut"));
    for (const person of known) {
      const chip = node("button", person.principal.subject, "chip old");
      chip.type = "button";
      chip.dataset.drag = "";
      chip.dataset.person = person.id;
      chip.dataset.f = "pool-" + person.id;
      chip.setAttribute("aria-haspopup", "menu");
      chip.setAttribute("aria-label", person.principal.subject + "，回车选一个角色加入，空格拿起后放到角色列上");
      chip.onclick = () => context.menu(workspaceRoles.map(role => ({
        label: "加为" + role.name, icon: "plus", run: () => grantMember(workspace, person.principal, role.id),
      })), { anchor: chip, title: person.principal.subject });
      pool.append(chip);
    }
    pool.append(node("span", known.length ? "拖到下面某个角色上，就给对方这项权限。" : "没有。用下面的表单添加。", "mut"));
    box.append(pool);
    if (!rows.length) box.append(node("p", "这个工作区还没有成员。", "mut"));
    box.append(matrix({
      caption: workspaceName(workspace) + " 的成员和角色", columns, rows,
      head: (th, role) => {
        if (role.id === reviewerRole.id) return;
        th.dataset.drop = "";
        th.dataset.role = role.id;
        th.dataset.name = role.name;
      },
      cell: (row, role) => check(row, role, {
        allowed: role.id !== reviewerRole.id || row.held.has(role.id),
        toggle: (on, held) => on ? grantMember(workspace, row.principal, role.id)
          : revokeMember(workspace, row.principal, [held], role.name),
      }),
      last: row => {
        const control = button("", "ib", "close");
        control.dataset.f = "remove-" + row.id;
        control.setAttribute("aria-label", "把 " + row.principal.subject + " 移出这个工作区");
        control.title = "移出工作区";
        control.onclick = () => revokeMember(workspace, row.principal, [...row.held.values()],
          [...row.held.keys()].map(roleName).join("、"));
        return control;
      },
    }));
    box.append(addForm({
      title: "添加成员", id: "member", roles: workspaceRoles, submit: "添加",
      send: (principal, role) => grantMember(workspace, principal, role),
    }));
    return box;
  }

  function productSection() {
    const { viewer } = data;
    const box = node("section", "", "pane");
    box.append(node("h2", "产品角色"));
    if (data.rolesError) {
      const line = node("p", "", "notice error");
      const retry = button("再读一次", "", "refresh");
      retry.onclick = load;
      line.append(node("span", "没有读到产品角色。" + data.rolesError), retry);
      box.append(line);
    } else {
      const columns = productRoles.filter(role => productRules(role.id, viewer).read);
      const rows = rowsOf(data.roles, "principal", "role_assignment_id");
      if (!rows.length) box.append(node("p", viewer.owner ? "还没有授予任何产品角色。" : "还没有任命审计员。", "mut"));
      else {
        box.append(matrix({
          caption: productName() + " 的产品角色", columns, rows,
          cell: (row, role) => {
            const rules = productRules(role.id, viewer);
            const held = row.held.has(role.id);
            return check(row, role, {
              allowed: held ? rules.revoke : rules.grant,
              why: rules.grant ? "" : "只有平台管理员能任命和撤销审计员",
              toggle: (on, id) => on ? grantRole(row.principal, role.id) : revokeRole(row.principal, id, role.id),
            });
          },
        }));
      }
    }
    const grantable = productRoles.filter(role => productRules(role.id, viewer).grant);
    if (!viewer.owner) box.append(node("p", "你不是这个产品的所有者：可以指定所有者、任命或撤销审计员，看不到谁是所有者，也看不到工作区成员。", "mut"));
    box.append(addForm({
      title: viewer.owner ? "授予产品角色" : "指定所有者或任命审计员", id: "product-role", roles: grantable, submit: "授予",
      send: grantRole,
    }));
    return box;
  }

  function ownSection() {
    const caller = context.caller(data.product);
    const box = node("section", "", "pane");
    box.append(node("h2", "你在这个产品里的角色"));
    const items = node("ul", "", "own-roles");
    const add = (role, where) => {
      const about = [...productRoles, ...workspaceRoles, reviewerRole].find(item => item.id === role);
      const item = node("li");
      item.append(node("b", roleName(role)), node("span", where, "mut"), node("small", about?.about || "", "mut"));
      items.append(item);
    };
    for (const role of caller?.roles || []) add(role, "整个产品");
    for (const workspace of caller?.workspaces || []) {
      for (const role of workspace.roles) add(role, workspaceName(workspace.workspace_id) || "一个工作区");
    }
    if (items.childElementCount) box.append(items);
    else box.append(node("p", caller ? "你在这个产品里没有角色。" : "没有读到你的角色，请刷新。", "mut"));
    if (!data.viewer.owner) box.append(node("p", "别人的权限由产品所有者查看和修改。", "mut"));
    return box;
  }

  function draw() {
    const focused = element.contains(document.activeElement) ? document.activeElement.dataset.f : "";
    // The controls of the same sort: remove buttons, people to add, boxes.
    const sort = "[data-f^=\"" + CSS.escape(focused.split("-")[0] + "-") + "\"]:not(:disabled)";
    const at = focused ? [...element.querySelectorAll(sort)].indexOf(document.activeElement) : -1;
    const { viewer } = data;
    if (!data.workspaces.some(item => item.workspace_id === chosen.workspace)) {
      chosen.workspace = data.workspaces[0]?.workspace_id || "";
    }
    const parts = [];
    if (viewer.owner) parts.push(membersSection(), productSection());
    else {
      parts.push(ownSection());
      if (viewer.administrator) parts.push(productSection());
    }
    content.replaceChildren(...parts);
    if (focused && document.activeElement === document.body) {
      const target = element.querySelector("[data-f=\"" + CSS.escape(focused) + "\"]");
      // Where the control is gone, as a removed row is, the one now in its
      // place keeps the keyboard where it was.
      const controls = [...element.querySelectorAll(sort)];
      (target || controls[Math.min(at, controls.length - 1)] || document.getElementById("main")).focus({ preventScroll: true });
    }
  }

  const dragKind = {
    source(item) {
      const id = item.dataset.person;
      if (!id || !data) return null;
      return poolOf(data.memberships, data.roles, chosen.workspace).find(person => person.id === id) || null;
    },
    check(person, target) {
      const role = target.dataset.role;
      if (!role) return null;
      const held = (data.memberships.get(chosen.workspace) || []).some(item => item.role === role && principalKey(item.member) === person.id);
      return held ? { ok: false, text: "已经有这个角色" } : { ok: true, text: "加为" + roleName(role) };
    },
    drop: (person, target) => grantMember(chosen.workspace, person.principal, target.dataset.role),
  };

  function fillProducts() {
    const products = context.products();
    productSelect.replaceChildren(...products.map(item => new Option(item.display_name, item.product_id)));
    if (!products.some(item => item.product_id === chosen.product)) chosen.product = products[0]?.product_id || "";
    productSelect.value = chosen.product;
    productSelect.hidden = products.length < 2;
  }

  productSelect.onchange = () => context.navigate("people/" + productSelect.value);
  again.onclick = () => {
    say();
    load();
  };

  return {
    element,
    start([productID, workspaceID]) {
      if (productID) chosen.product = productID;
      if (workspaceID) chosen.workspace = workspaceID;
      say();
      fillProducts();
      if (!leave.length) {
        leave = [context.drag.register(dragKind), context.onProducts(() => {
          fillProducts();
          if (chosen.product) load();
        })];
      }
      if (!chosen.product) return content.replaceChildren(node("p", "当前身份没有可见的产品。", "nothing"));
      // Going between workspaces needs no new reading.
      if (data?.product === chosen.product && data.workspaces.some(item => item.workspace_id === workspaceID)) draw();
      load();
    },
    stop() {
      request?.abort();
      leave.forEach(value => value());
      leave = [];
    },
  };
}

export const peopleView = {
  id: "people", label: "权限", icon: "people", key: "5", place: "main",
  available: context => context.products().length > 0,
  setup,
  create,
};
