// "从这里开始" on the board while nothing has been published yet: a few steps,
// each leading to the real thing. Read only then.
import { button, howTo, node } from "./workbench.js";

export function drawStart(slot, context, { rows, pickFiles }) {
  const roles = context.products().flatMap(product => (context.caller(product.product_id)?.workspaces || []).flatMap(item => item.roles));
  const owned = context.products().find(product => context.caller(product.product_id)?.roles.includes("product_owner"));
  const ready = rows.find(row => row.permissions.publisher && row.permissions.author && row.item.asset.overview?.latest_revision);
  const author = roles.includes("internal_author") || roles.includes("workspace_maintainer");
  // Drawn again only when what it offers changes, so that focus stays.
  const signature = [author, owned?.product_id, ready?.item.asset.api_asset_id, rows.length > 0].join();
  if (slot.dataset.drawn === signature && slot.childNodes.length) return;
  slot.dataset.drawn = signature;

  const step = (name, words, key, label, act, without) => {
    const item = node("li");
    item.append(node("strong", name), node("p", words));
    if (act) {
      const control = button(label, "small");
      control.dataset.f = "start-" + key;
      control.onclick = act;
      item.append(control);
    } else item.append(node("p", without, "mut"));
    return item;
  };
  const steps = node("ol");
  steps.append(
    step("放进应用的契约", "应用自己生成的 OpenAPI 文件。导入后自动检查，网关上什么都不变。", "import", "导入契约",
      author && pickFiles, "要工作区维护者或契约作者来做。"),
    step("接上网关入口", "自有应用要先接到网关入口上的一个应用。", "ingress", "打开网关入口设置",
      owned && (() => context.navigate("settings/ingress/" + owned.product_id)), "请产品负责人做。"),
    step("发到沙箱", "看清会新开和关掉哪些接口，确认后才生效。", "publish", ready ? "发布「" + ready.item.asset.display_name + "」" : "",
      ready && (() => context.publish(ready.ps.product.product_id, ready.item.asset.api_asset_id)),
      rows.length ? "要同时有契约作者和发布人角色。" : "先导入一份契约。"),
  );
  const head = node("h2", "从这里开始");
  head.id = "start-title";
  const more = node("p");
  const link = howTo("start", "完整做法：把一个新应用发布到网关");
  more.append(link);
  const box = node("section", "", "start-here");
  box.setAttribute("aria-labelledby", head.id);
  box.append(head, steps, more);
  slot.replaceChildren(box);
}
