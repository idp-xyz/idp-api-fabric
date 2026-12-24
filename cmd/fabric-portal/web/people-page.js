// Who may do what. A product owner sees the members of each workspace against
// the roles, and the roles of the product, and grants and revokes them; a
// platform administrator does what it may of the product roles; everybody sees
// its own. A person is dragged, picked up or chosen from a menu onto a role.
// There is no company directory: whom to drag are those the product knows.
// #people/<product>/<workspace>, then the tab, the search and the table.
import { readsProduct } from "./access.js";
import { dateText } from "./date-model.js";
import { filterBar, filterField, onText, replaceRoute } from "./filters.js";
import { panelForm, personFields } from "./management-fields.js";
import {
  columnsOf, failureWords, filterPeople, headcount, matches, poolOf, principalKey, productRoles, productRules,
  reviewerRole, roleName, rowsOf, samePrincipal, workspaceRoles,
} from "./people-model.js";
import { fullName, personName } from "./person-model.js";
import { copySubject, person as personSpan } from "./person.js";
import { pooled } from "./pool.js";
import { popover } from "./popover.js";
import { readQuery } from "./route-model.js";
import { scopeOf } from "./scope.js";
import { readTableQuery, writeTableQuery } from "./table-model.js";
import { dataTable } from "./table.js";
import { api, button, icon, list, node, productPath, segment, timeText, workspacePath } from "./workbench.js";

const opens = { sort: [{ id: "who", desc: false }], size: 25 };
const shownInPool = 12;
const segmented = 6; // workspaces that fit side by side

export function peoplePage(context, element) {
  const top = node("div", "", "top");
  const productSelect = node("select");
  productSelect.setAttribute("aria-label", "产品");
  productSelect.dataset.f = "people-product";
  const primary = button("添加成员", "primary", "plus");
  primary.dataset.f = "people-add";
  primary.hidden = true;
  top.append(node("h1", "成员和权限"), productSelect, primary);
  const notice = node("p", "", "notice error");
  notice.setAttribute("role", "alert");
  notice.hidden = true;
  const content = node("div", "", "people-content");
  element.replaceChildren(top, notice, content);

  const chosen = { product: "", workspace: "", tab: "members" };
  // What the address says of the lists, and what was typed since.
  const view = { members: { q: "", role: "", table: {} }, roles: { q: "", role: "", table: {} } };
  let data; // {product, viewer, workspaces, memberships, failed, roles, rolesError}
  let request;
  let busy = false;
  let leave = [];
  let lists = {}; // by tab: the table and its filter bar

  const productName = () => context.products().find(item => item.product_id === data.product)?.display_name || "";
  const rootOf = () => productPath(data.product);
  const membershipsPath = workspace => workspacePath(data.product, workspace) + "/memberships";
  const rolesPath = () => rootOf() + "/role-assignments";
  const workspaceName = id => data.workspaces.find(item => item.workspace_id === id)?.display_name || "";

  // Everybody the product knows: two of them are never called the same.
  const everyone = () => [...data.roles.map(item => item.principal), ...[...data.memberships.values()].flat().map(item => item.member)];
  const nameOf = principal => personName(principal, undefined, everyone());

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
      primary.hidden = true;
      data = undefined;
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
  // anything about the caller itself, is confirmed first. It answers whether
  // all was done, whether anything may have been, and the words of a refusal,
  // which are shown here unless quiet.
  async function change({ principal, role, scope, revoke, requests, quiet }) {
    const nothing = { done: false, changed: false };
    if (busy) return nothing;
    const own = samePrincipal(principal, context.identity.principal);
    const name = nameOf(principal);
    if (revoke || own) {
      const ok = await context.confirm(revoke ? "撤销授权" : "给自己授权", [
        ["范围", scope], ["主体", name === principal.subject ? name : name + " · " + principal.subject], ["签发方", principal.issuer], ["角色", role],
      ], revoke ? "确认撤销" : "确认授予", own ? "这是你自己的权限，改完马上生效。" : "");
      if (!ok) return nothing;
    }
    busy = true;
    say();
    content.setAttribute("aria-busy", "true");
    let sent = 0;
    let failed;
    try {
      for (const send of requests) {
        await send();
        sent++;
      }
    } catch (error) {
      failed = error;
    }
    busy = false;
    content.removeAttribute("aria-busy");
    const words = failed && name + "：" + failureWords(failed);
    if (failed && !quiet) say(words);
    // A request refused as it stands changed nothing: what was typed is kept.
    if (failed?.status === 422 && !sent) return { done: false, changed: false, words, code: failed.code };
    if (own) {
      // What the caller may do changed: everything is read again.
      scopeOf(context).reset();
      await context.reload().catch(error => say(error.message));
    } else await load();
    if (!failed) {
      const done = revoke ? "已撤销 " + name + " 的" + role : "已给 " + name + " " + role;
      context.toast(done);
      context.announce(done);
    }
    return { done: !failed, changed: true, words, code: failed?.code };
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

  // --- adding somebody -------------------------------------------------------

  // A panel that names somebody the product may not know yet, and gives one
  // or several roles.
  function addPanel({ title, subtitle, submit, roles, scope, known, except, held, send }) {
    const principal = personFields({ self: context.identity.principal, prefix: "member", known, except });
    const boxes = node("fieldset", "", "set-roles");
    boxes.append(node("legend", "角色"));
    const choices = roles.map(role => {
      const box = node("input");
      box.type = "checkbox";
      box.value = role.id;
      box.dataset.f = "member-role-" + role.id;
      const label = node("label", "", "check-row");
      const words = node("span");
      words.append(node("b", role.name), node("small", role.about, "mut"));
      label.append(box, words);
      boxes.append(label);
      return box;
    });
    const fault = node("p", "", "field-error");
    fault.id = "member-roles-error";
    boxes.setAttribute("aria-describedby", fault.id);
    boxes.append(fault);
    boxes.onchange = () => { fault.textContent = ""; };
    const form = panelForm(context, {
      title, subtitle, submit, key: "people:add", signal: context.signal, fields: [principal.element, boxes],
      codes: { get MEMBER_ISSUER_NOT_TRUSTED() { return principal.at; }, get OWNER_ISSUER_NOT_TRUSTED() { return principal.at; } },
      check() {
        const none = !choices.some(box => box.checked);
        fault.textContent = none ? "至少选一个角色" : "";
        return none ? [choices[0], "至少选一个角色"] : null;
      },
      async save() {
        const who = principal.value();
        const wanted = choices.filter(box => box.checked).map(box => box.value).filter(role => !held(who, role));
        if (!wanted.length) throw new Error("对方已经有所选的角色了。");
        const words = wanted.map(roleName).join("、");
        const result = await change({
          principal: who, role: words, scope, quiet: true,
          requests: wanted.map(role => () => send(who, role)),
        });
        if (result.done) {
          if (!form.handle.signal.aborted) form.handle.close();
          return "";
        }
        if (!result.words) return ""; // not confirmed
        const error = new Error(result.words + (result.changed && wanted.length > 1 ? " 有的角色可能已经授予，请在列表里核对。" : ""));
        error.code = result.code;
        if (form.handle.signal.aborted) say(error.message);
        throw error;
      },
    });
  }

  function addMember() {
    const workspace = chosen.workspace;
    addPanel({
      title: "添加成员", subtitle: "加入「" + workspaceName(workspace) + "」", submit: "添加", roles: workspaceRoles,
      scope: workspaceName(workspace), known: everyone(), except: (data.memberships.get(workspace) || []).map(item => item.member),
      held: (who, role) => (data.memberships.get(workspace) || [])
        .some(item => item.role === role && samePrincipal(item.member, who)),
      send: (member, role) => api(membershipsPath(workspace), { data: { member, role } }),
    });
  }

  function addRole() {
    const { viewer } = data;
    addPanel({
      title: viewer.owner ? "授予产品角色" : "指定所有者或任命审计员", subtitle: productName(), submit: "授予",
      roles: productRoles.filter(role => productRules(role.id, viewer).grant), scope: productName(),
      known: everyone(), except: data.roles.map(item => item.principal),
      held: (who, role) => data.roles.some(item => item.role === role && samePrincipal(item.principal, who)),
      send: (principal, role) => api(rolesPath(), { data: { principal, role } }),
    });
  }

  // --- the pieces -------------------------------------------------------------

  function who(principal) {
    const box = node("span", "", "person-name");
    const name = node("span", "", "id-text");
    const bold = node("b");
    bold.append(personSpan(principal, everyone()));
    name.append(bold);
    if (!samePrincipal(principal, context.identity.principal) && nameOf(principal) !== principal.subject) {
      name.append(copySubject(principal, nameOf(principal)));
    }
    box.append(name);
    if (principal.issuer !== context.identity.principal.issuer) box.append(node("small", principal.issuer, "mut"));
    return box;
  }

  function check(row, role, { allowed, why, toggle }) {
    const input = node("input");
    input.type = "checkbox";
    input.checked = row.held.has(role.id);
    input.disabled = !allowed;
    input.dataset.f = "role-" + role.id + "-" + row.id;
    input.setAttribute("aria-label", nameOf(row.principal) + "：" + role.name);
    if (why) input.title = why;
    input.onchange = async () => {
      const on = input.checked;
      // The box shows what is in force until the change is read back.
      input.checked = !on;
      await toggle(on, row.held.get(role.id));
    };
    const target = node("label", "", "role-box");
    target.append(input);
    return target;
  }

  function roleHelp(roles) {
    const control = button("角色说明", "ghost", "help");
    control.dataset.f = "people-roles-help";
    const help = popover(control, { label: "角色说明", className: "role-help" });
    const items = node("dl");
    for (const role of roles) items.append(node("dt", role.name), node("dd", role.about));
    help.element.append(items);
    const box = node("div", "", "filter-popover");
    box.append(control, help.element);
    return box;
  }

  const personColumn = {
    // The empty value sorts the caller before everybody.
    id: "who", header: "成员", sort: "text",
    value: row => samePrincipal(row.principal, context.identity.principal) ? "" : row.principal.subject, rowHeader: true, card: "head",
    className: "people-who", cell: row => who(row.principal),
  };
  const sinceColumn = {
    id: "since", header: "加入时间", sort: "time", firstSort: "desc", hideable: true, className: "dt-nowrap people-since",
    value: row => row.since,
    cell: row => row.since ? timeText(row.since, dateText(row.since)) : null,
  };

  function roleColumn(role, cell) {
    const head = node("span", "", "role-head");
    head.append(node("span", role.name), node("small", role.about));
    return { id: role.id, header: head, label: role.name, className: "people-role", cell };
  }

  // makeList builds the table of a tab with its search and filter. A list is
  // built again only when its columns change.
  function makeList(tab, { key, caption, columns, roles, headProps, empty, rows }) {
    if (lists[tab]?.key === key) return lists[tab];
    const state = view[tab];
    const search = node("input");
    search.type = "search";
    search.placeholder = "主体、短编号或「我」";
    search.setAttribute("aria-label", "查找成员");
    search.dataset.f = "people-search-" + tab;
    search.autocomplete = "off";
    const role = node("select");
    role.add(new Option("全部", ""));
    for (const item of roles) role.add(new Option(item.name, item.id));
    role.dataset.f = "people-role-" + tab;
    const made = { key, search, role };
    const set = onText(search, value => {
      state.q = value;
      narrow(tab);
    });
    search.addEventListener("search", () => {
      if (search.value) return;
      set("");
      state.q = "";
      narrow(tab);
    });
    role.onchange = () => {
      state.role = role.value;
      narrow(tab);
    };
    made.table = dataTable({
      id: tab === "members" ? "members" : "product-roles", caption, columns, rowId: row => row.id, headProps,
      sort: opens.sort, page: { size: opens.size, noun: "人" }, stack: "40rem", empty,
      onChange: (current, what) => {
        if (what === "columns") return;
        state.table = current;
        remember();
      },
    });
    made.table.element.classList.add("people-table");
    made.bar = filterBar({
      label: "查找" + caption, search, filters: [filterField("角色", role)],
      tools: [roleHelp(roles), made.table.columnsButton, refresher()],
      clear: () => {
        set("");
        role.value = "";
        state.q = state.role = "";
        narrow(tab);
      },
    });
    made.show = () => {
      set(state.q);
      role.value = roles.some(item => item.id === state.role) ? state.role : "";
      state.role = role.value;
      made.bar.update(state.role || state.q ? 1 : 0);
      made.table.setRows(filterPeople(rows(), state));
    };
    made.table.setState(state.table);
    lists[tab] = made;
    return made;
  }

  function refresher() {
    const again = button("", "ib", "refresh");
    again.dataset.f = "people-refresh";
    again.setAttribute("aria-label", "刷新权限");
    again.title = "刷新";
    again.onclick = () => {
      say();
      load();
    };
    return again;
  }

  // narrow applies what was typed or chosen, from the first page.
  function narrow(tab) {
    view[tab].table = { ...view[tab].table, page: 0 };
    lists[tab].table.setState({ page: 0 });
    lists[tab].show();
    if (tab === "members") drawPool();
    remember();
  }

  function remember() {
    if (!data?.viewer.owner && !data?.viewer.administrator) return;
    const state = view[chosen.tab];
    replaceRoute(["people", chosen.product, chosen.workspace], {
      tab: chosen.tab === "roles" && data.viewer.owner ? "roles" : "",
      q: state.q, role: state.role, ...writeTableQuery(state.table, opens),
    });
  }

  // --- the members of a workspace ---------------------------------------------

  const members = node("section", "", "people-pane");
  const workspaceBar = node("div", "", "people-workspaces");
  const pool = node("div", "", "pool");
  const membersFault = node("p", "", "notice error");
  const membersList = node("div");
  members.append(node("h2", "工作区成员", "visually-hidden"), membersFault, pool, membersList);

  const memberRows = () => rowsOf(data.memberships.get(chosen.workspace) || [], "member", "membership_id");

  function goToWorkspace(id) {
    context.navigate("people/" + data.product + "/" + id);
  }

  function workspaceSwitch() {
    const count = id => data.failed.has(id) ? "—" : headcount(data.memberships.get(id));
    const current = data.workspaces.find(item => item.workspace_id === chosen.workspace);
    if (data.workspaces.length <= segmented) {
      const group = node("div", "", "seg");
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", "工作区");
      for (const item of data.workspaces) {
        const control = button(item.display_name);
        control.dataset.f = "people-ws-" + item.workspace_id;
        control.setAttribute("aria-pressed", String(item === current));
        control.setAttribute("aria-label", item.display_name + "，" + count(item.workspace_id) + " 人");
        control.append(node("small", String(count(item.workspace_id))));
        control.onclick = () => goToWorkspace(item.workspace_id);
        group.append(control);
      }
      return group;
    }
    const control = button("", "workspace-pick");
    control.dataset.f = "people-ws-pick";
    control.setAttribute("aria-label", "工作区：" + current.display_name + "，" + count(current.workspace_id) + " 人。换一个");
    control.append(node("span", "工作区", "mut"), node("b", current.display_name), node("small", count(current.workspace_id) + " 人", "mut"),
      icon("sort"));
    const search = node("input");
    search.type = "search";
    search.placeholder = "查找工作区";
    search.setAttribute("aria-label", "查找工作区");
    search.dataset.first = "";
    const items = node("ul");
    const pop = popover(control, {
      label: "选择工作区", className: "workspace-pop",
      opening: () => {
        search.value = "";
        fillItems();
      },
    });
    function fillItems() {
      const wanted = search.value.trim().toLowerCase();
      const found = data.workspaces.filter(item =>
        item.display_name.toLowerCase().includes(wanted) || item.workspace_key.includes(wanted));
      items.replaceChildren(...found.map(item => {
        const choose = button(item.display_name);
        choose.append(node("small", count(item.workspace_id) + " 人", "mut"));
        if (item === current) choose.setAttribute("aria-current", "true");
        choose.dataset.f = "people-ws-" + item.workspace_id;
        choose.onclick = () => {
          pop.close();
          goToWorkspace(item.workspace_id);
        };
        const line = node("li");
        line.append(choose);
        return line;
      }));
      if (!found.length) items.append(node("li", "没有符合的工作区。", "mut"));
    }
    search.oninput = () => {
      fillItems();
      pop.place();
    };
    search.onkeydown = event => {
      if (event.key === "Enter" && !event.isComposing) items.querySelector("button")?.click();
    };
    pop.element.append(search, items);
    const box = node("div");
    box.append(control, pop.element);
    return box;
  }

  function drawPool() {
    if (!data?.viewer.owner || data.failed.has(chosen.workspace)) return;
    const known = poolOf(data.memberships, data.roles, chosen.workspace);
    const query = view.members.q;
    const found = known.filter(person => matches(person.principal, query));
    pool.hidden = !known.length || !found.length;
    pool.replaceChildren(node("span", "产品里认识、还不在这里的人", "pool-title"));
    for (const person of found.slice(0, shownInPool)) {
      const chip = node("button", nameOf(person.principal), "chip old");
      chip.type = "button";
      chip.dataset.drag = "";
      chip.dataset.person = person.id;
      chip.dataset.f = "pool-" + person.id;
      chip.title = fullName(person.principal);
      chip.setAttribute("aria-haspopup", "menu");
      chip.setAttribute("aria-label", nameOf(person.principal) + "，回车选一个角色加入，空格拿起后放到角色列上");
      const workspace = chosen.workspace;
      chip.onclick = () => context.menu(workspaceRoles.map(role => ({
        label: "加为" + role.name, icon: "plus", run: () => grantMember(workspace, person.principal, role.id),
      })), { anchor: chip, title: nameOf(person.principal) });
      pool.append(chip);
    }
    const more = found.length - shownInPool;
    pool.append(node("span", more > 0 ? "还有 " + more + " 人，在下面的查找框里找。" : "点名字，或拖到角色列上加入。", "mut pool-hint"));
  }

  function drawMembers() {
    if (!data.workspaces.length) {
      workspaceBar.replaceChildren();
      pool.hidden = true;
      membersList.replaceChildren();
      membersFault.hidden = !data.workspaceError;
      membersFault.textContent = data.workspaceError || "";
      if (data.workspaceError) return;
      const nothing = node("p", "这个产品还没有工作区。", "empty");
      const link = node("a", "到「设置」里新建工作区");
      link.href = "#settings/workspaces/" + segment(data.product);
      nothing.append(" ", link);
      membersList.replaceChildren(nothing);
      return;
    }
    const picker = workspaceSwitch();
    workspaceBar.replaceChildren(...picker.matches(".seg") ? [node("span", "工作区", "mut")] : [], picker);
    const workspace = chosen.workspace;
    const failed = data.failed.get(workspace);
    membersFault.hidden = !failed;
    if (failed) {
      const retry = button("再读一次", "small", "refresh");
      retry.onclick = load;
      membersFault.replaceChildren(node("span", "没有读到这个工作区的成员。" + failed + " "), retry);
      pool.hidden = true;
      membersList.replaceChildren();
      return;
    }
    const columns = columnsOf(memberRows());
    const made = makeList("members", {
      key: data.product + " " + columns.length, caption: "成员", roles: columns, rows: memberRows,
      empty: () => view.members.q || view.members.role
        ? { text: "这个工作区里没有符合条件的成员。", action: { label: "清除筛选", run: () => membersList.querySelector(".filters-clear").click() } }
        : { text: "这个工作区还没有成员。", action: { label: "添加成员", run: addMember } },
      headProps: (meta, th) => {
        const role = workspaceRoles.find(item => item.id === meta.id);
        if (!role) return;
        th.dataset.drop = "";
        th.dataset.role = role.id;
        th.dataset.name = role.name;
        th.title = role.about;
      },
      columns: [
        personColumn,
        ...columns.map(role => roleColumn(role, row => check(row, role, {
          allowed: role.id !== reviewerRole.id || row.held.has(role.id),
          toggle: (on, held) => on ? grantMember(chosen.workspace, row.principal, role.id)
            : revokeMember(chosen.workspace, row.principal, [held], role.name),
        }))),
        sinceColumn,
        {
          id: "remove", header: node("span", "移出", "visually-hidden"), label: "移出", card: "head", className: "people-end",
          cell: row => {
            const control = button("", "ib", "close");
            control.dataset.f = "remove-" + row.id;
            control.setAttribute("aria-label", "把 " + nameOf(row.principal) + " 移出这个工作区");
            control.title = "移出工作区";
            control.onclick = () => revokeMember(chosen.workspace, row.principal, [...row.held.values()],
              [...row.held.keys()].map(roleName).join("、"));
            return control;
          },
        },
      ],
    });
    if (membersList.firstChild !== made.bar.element) membersList.replaceChildren(made.bar.element, made.table.element);
    made.show();
    drawPool();
  }

  // --- the roles of the product ------------------------------------------------

  const roles = node("section", "", "people-pane");
  const rolesFault = node("p", "", "notice error");
  const rolesNote = node("p", "", "mut people-note");
  const rolesList = node("div");
  roles.append(node("h2", "产品角色", "visually-hidden"), rolesFault, rolesNote, rolesList);

  const roleRows = () => rowsOf(data.roles, "principal", "role_assignment_id");

  function drawRoles() {
    const { viewer } = data;
    rolesNote.textContent = viewer.owner ? "" : "你不是这个产品的所有者：可以指定所有者、任命或撤销审计员，看不到谁是所有者，也看不到工作区成员。";
    rolesNote.hidden = viewer.owner;
    rolesFault.hidden = !data.rolesError;
    if (data.rolesError) {
      const retry = button("再读一次", "small", "refresh");
      retry.onclick = load;
      rolesFault.replaceChildren(node("span", "没有读到产品角色。" + data.rolesError + " "), retry);
      rolesList.replaceChildren();
      return;
    }
    const columns = productRoles.filter(role => productRules(role.id, viewer).read);
    const made = makeList("roles", {
      key: data.product + " " + columns.length + " " + viewer.owner, caption: "产品角色", roles: columns, rows: roleRows,
      empty: () => view.roles.q || view.roles.role
        ? { text: "没有符合条件的人。", action: { label: "清除筛选", run: () => rolesList.querySelector(".filters-clear").click() } }
        : { text: viewer.owner ? "还没有授予任何产品角色。" : "还没有任命审计员。" },
      columns: [
        personColumn,
        ...columns.map(role => roleColumn(role, row => {
          const rules = productRules(role.id, data.viewer);
          const held = row.held.has(role.id);
          return check(row, role, {
            allowed: held ? rules.revoke : rules.grant,
            why: rules.grant ? "" : "只有平台管理员能任命和撤销审计员",
            toggle: (on, id) => on ? grantRole(row.principal, role.id) : revokeRole(row.principal, id, role.id),
          });
        })),
        sinceColumn,
      ],
    });
    if (rolesList.firstChild !== made.bar.element) rolesList.replaceChildren(made.bar.element, made.table.element);
    made.show();
  }

  // --- the caller's own ---------------------------------------------------------

  function ownSection() {
    const caller = context.caller(data.product);
    const box = node("section", "", "set-card people-own");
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
    if (!data.viewer.owner) box.append(node("p", "别人的权限由产品负责人查看和修改。", "mut"));
    return box;
  }

  // --- the page -------------------------------------------------------------------

  const tabs = node("div", "", "seg people-tabs");
  tabs.setAttribute("role", "group");
  tabs.setAttribute("aria-label", "看什么");
  const tabControls = [["members", "工作区成员"], ["roles", "产品角色"]].map(([id, label]) => {
    const control = button(label);
    control.dataset.f = "people-tab-" + id;
    control.onclick = () => {
      chosen.tab = id;
      draw();
      remember();
    };
    tabs.append(control);
    return [id, control];
  });

  const head = node("div", "", "people-head");
  head.append(tabs, workspaceBar);

  function draw() {
    const focused = element.contains(document.activeElement) ? document.activeElement.dataset.f : "";
    // The controls of the same sort: remove buttons, people to add, boxes.
    const sort = focused && "[data-f^=\"" + CSS.escape(focused.split("-")[0] + "-") + "\"]:not(:disabled)";
    const at = focused ? [...element.querySelectorAll(sort)].indexOf(document.activeElement) : -1;
    const { viewer } = data;
    if (!data.workspaces.some(item => item.workspace_id === chosen.workspace)) {
      chosen.workspace = data.workspaces[0]?.workspace_id || "";
    }
    // Held while something is in the air over the role columns.
    lists.members?.table.hold(context.drag.active);
    let parts;
    let offer = "";
    if (viewer.owner) {
      for (const [id, control] of tabControls) control.setAttribute("aria-pressed", String(id === chosen.tab));
      if (chosen.tab === "roles") {
        drawRoles();
        workspaceBar.hidden = true;
        parts = [head, roles];
        offer = data.rolesError ? "" : "授予产品角色";
      } else {
        drawMembers();
        workspaceBar.hidden = !workspaceBar.childElementCount;
        parts = [head, members];
        offer = data.workspaces.length && !data.failed.has(chosen.workspace) ? "添加成员" : "";
      }
    } else {
      parts = [ownSection()];
      if (viewer.administrator) {
        drawRoles();
        parts.push(roles);
        offer = "指定所有者或任命审计员";
      }
    }
    // Nodes left where they are keep the focus.
    if (parts.length !== content.children.length || parts.some((part, index) => content.children[index] !== part)) {
      content.replaceChildren(...parts);
    }
    primary.hidden = !offer;
    if (offer) {
      primary.querySelector("span").textContent = offer;
      primary.onclick = offer === "添加成员" ? addMember : addRole;
    }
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

  function closeOwnPanel() {
    if (context.panel.key.startsWith("people:")) context.closePanel();
  }

  productSelect.onchange = () => context.navigate("people/" + productSelect.value);

  return {
    start(params) {
      const { path: [productID, workspaceID], query } = readQuery(params);
      const before = chosen.product + " " + chosen.workspace;
      if (productID) chosen.product = productID;
      if (workspaceID) chosen.workspace = workspaceID;
      chosen.tab = query.tab === "roles" ? "roles" : "members";
      view[chosen.tab] = { q: query.q || "", role: query.role || "", table: readTableQuery(query, opens) };
      lists[chosen.tab]?.table.setState(view[chosen.tab].table);
      say();
      fillProducts();
      if (before !== chosen.product + " " + chosen.workspace) closeOwnPanel();
      if (!leave.length) {
        leave = [context.drag.register(dragKind), context.drag.onEnd(() => lists.members?.table.hold(false)), context.onProducts(() => {
          fillProducts();
          if (chosen.product) load();
        })];
      }
      if (!chosen.product) return content.replaceChildren(node("p", "当前身份没有可见的产品。", "nothing"));
      // Going between workspaces needs no new reading.
      if (data?.product === chosen.product && (!workspaceID || data.workspaces.some(item => item.workspace_id === workspaceID))) draw();
      load();
    },
    stop() {
      request?.abort();
      leave.forEach(value => value());
      leave = [];
    },
    keydown(event) {
      const search = lists[chosen.tab]?.search;
      if (event.key !== "/" || !search?.isConnected) return false;
      event.preventDefault();
      search.focus();
      return true;
    },
  };
}
