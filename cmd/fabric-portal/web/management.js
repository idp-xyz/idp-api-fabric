import { api, button, card, empty, facts, field, node, productPath, timestamp } from "./workbench.js";
import { keyPattern, liveStatus, principalFields, setStatus, settingsForm, textControl } from "./management-fields.js";
import { productAssignments, workspaceMemberships } from "./management-roles.js";
import { publicationSettings } from "./management-targets.js";

function productRegistration({ caller, signal, onProductCreated }) {
  const section = card("登记产品", { level: "h2", iconName: "asset" });
  const name = textControl(120);
  const key = textControl(63, { pattern: keyPattern });
  const issuer = textControl(255, { value: caller.issuer });
  const org = textControl(255);
  const group = node("div", "", "registration-owners");
  const list = node("div", "", "management-section");
  const add = button("添加所有者", "secondary small");
  const owners = [];
  let sequence = 0;
  group.append(list, add);
  const form = settingsForm("登记产品", [
    field("产品名称", name, "register-product-name"), field("产品键", key, "register-product-key"),
    field("组织标识", org, "register-product-org"), field("组织身份提供方", issuer, "register-product-org-provider"), group,
  ], signal, async () => {
    const created = await api("/v1/products", { signal, data: {
      product_key: key.value, display_name: name.value.trim(),
      owner_organization: { identity_provider: issuer.value.trim(), organization: org.value.trim() },
      owners: owners.map(owner => owner.principal.value()),
    } });
    if (!signal.aborted) await onProductCreated(created);
    return "已登记 " + created.display_name + "。";
  });
  section.append(form);

  function sync() {
    add.disabled = owners.length === 10;
    for (const owner of owners) owner.remove.hidden = owners.length === 1;
  }

  function addOwner() {
    const principal = principalFields(caller.issuer, "product-owner-" + ++sequence, "所有者主体");
    const remove = button("移除此所有者", "ghost small");
    const inputs = node("div", "", "settings-owner");
    inputs.append(...principal.fields, remove);
    const entry = { principal, remove };
    owners.push(entry);
    remove.onclick = () => {
      owners.splice(owners.indexOf(entry), 1);
      inputs.remove();
      sync();
      add.focus();
    };
    list.append(inputs);
    sync();
    return inputs;
  }
  add.onclick = () => addOwner().querySelector("input").focus();
  addOwner();
  return section;
}

function workspaceCreation({ product, signal, onWorkspaceCreated }) {
  const section = card("创建工作区", { level: "h2", iconName: "folder" });
  const name = textControl(120);
  const key = textControl(63, { pattern: keyPattern });
  section.append(settingsForm("创建工作区", [
    field("工作区名称", name, "register-workspace-name"), field("工作区键", key, "register-workspace-key"),
  ], signal, async () => {
    const workspace = await api(productPath(product) + "/workspaces", {
      signal, data: { workspace_key: key.value, display_name: name.value.trim() },
    });
    if (!signal.aborted) await onWorkspaceCreated(workspace);
    return "已创建 " + workspace.display_name + "。";
  }));
  return section;
}

function productInfo({ product, owner, signal }) {
  const root = productPath(product);
  const refresh = button("刷新", "small secondary", "refresh");
  const section = card("产品信息", { level: "h2", iconName: "asset", actions: [refresh] });
  const body = node("div", "", "evidence-grid");
  const status = liveStatus();
  section.append(status, body);

  function render({ body: item, etag }) {
    const brand = item.brand;
    body.replaceChildren(facts([
      ["当前产品", item.display_name], ["产品键", item.product_key],
      ["状态", item.status === "ACTIVE" ? "启用" : "暂停"],
      ["组织", item.owner_organization.organization], ["产品 ID", item.product_id],
      ["创建时间", timestamp(item.created_at)],
      ...(owner ? [] : [["品牌名称", brand.name], ["标志 URL", brand.logo_url], ["品牌色", brand.primary_color]]),
    ], "facts grid"));
    if (!owner) return;
    const name = textControl(120, { value: brand.name });
    const logo = textControl(2048, { type: "url", value: brand.logo_url, required: false });
    const color = textControl(7, { value: brand.primary_color, required: false, pattern: "#[0-9a-fA-F]{6}" });
    color.placeholder = "#17624f";
    const edit = settingsForm("保存品牌", [
      field("品牌名称", name, "settings-brand-name"), field("标志 URL（可选）", logo, "settings-brand-logo"),
      field("品牌色（可选）", color, "settings-brand-color"),
    ], signal, async () => {
      refresh.disabled = true;
      try {
        const data = { name: name.value.trim() };
        if (logo.value.trim()) data.logo_url = logo.value.trim();
        if (color.value.trim()) data.primary_color = color.value.trim();
        const result = await api(root + "/brand", { method: "PUT", data, ifMatch: etag, signal, withStatus: true });
        if (!signal.aborted) {
          render(result);
          setStatus(status, "已保存品牌。");
          refresh.focus({ preventScroll: true });
        }
        return "已保存品牌。";
      } finally {
        if (!signal.aborted) refresh.disabled = false;
      }
    });
    body.append(edit);
  }

  async function load() {
    refresh.disabled = true;
    setStatus(status, "正在读取产品…");
    try {
      const result = await api(root, { withStatus: true, signal });
      if (!signal.aborted) {
        render(result);
        setStatus(status);
      }
    } catch (error) {
      if (!signal.aborted) setStatus(status, error.message, true);
    } finally {
      if (!signal.aborted) refresh.disabled = false;
    }
  }

  refresh.onclick = load;
  return { section, load };
}

export function managementPanel(options) {
  const { product, caller, administrator, owner, signal, onAccessChanged } = options;
  const element = node("div", "", "management-section");
  const info = product ? productInfo(options) : null;
  const rolePanel = product ? productAssignments(options) : null;
  const workspaces = owner ? workspaceCreation(options) : null;
  const publications = owner ? publicationSettings(options) : null;
  const members = node("div");
  if (info) element.append(info.section);
  if (administrator) element.append(productRegistration(options));
  if (workspaces) element.append(workspaces, members);
  if (rolePanel) element.append(rolePanel.section);
  if (publications) element.append(publications.element);

  let started = false;
  let membershipRequest;
  let membership;
  return {
    element,
    start() {
      if (started) return;
      started = true;
      info?.load();
      rolePanel?.load();
      publications?.load();
      membership?.load();
    },
    setWorkspace(workspace, workspaceName) {
      if (!owner) return;
      membershipRequest?.abort();
      membership = undefined;
      if (!workspace) {
        members.replaceChildren(empty("创建工作区后可为它添加成员。"));
        return;
      }
      membershipRequest = new AbortController();
      membership = workspaceMemberships({
        product, workspace, workspaceName, caller, onAccessChanged,
        signal: AbortSignal.any([signal, membershipRequest.signal]),
      });
      members.replaceChildren(membership.section);
      if (started) membership.load();
    },
  };
}
