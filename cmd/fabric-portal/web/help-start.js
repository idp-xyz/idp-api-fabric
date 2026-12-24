// "从这里开始" on the board while nothing has been published yet: the few steps
// to the first publication. Read only then.
import { button, howTo, node } from "./workbench.js";

export function drawStart(slot, context, { ingress }) {
  const owned = context.products().find(product => context.roles(product.product_id).owner);
  const may = context.canPublishApp();
  // Drawn again only when what it offers changes, so that focus stays.
  const signature = [ingress, owned?.product_id, may].join();
  if (slot.dataset.drawn === signature && slot.childNodes.length) return;
  slot.dataset.drawn = signature;

  const step = (name, words, control, without = "") => {
    const item = node("li");
    item.append(node("strong", name), node("p", words));
    if (control) item.append(control);
    else if (without) item.append(node("p", without, "mut"));
    return item;
  };
  const act = (key, label, run) => {
    const control = button(label, "small");
    control.dataset.f = "start-" + key;
    control.onclick = run;
    return control;
  };
  const steps = node("ol");
  if (!ingress) {
    steps.append(step("登记网关入口", "只做一次：把网关给的摘录贴进来，网关上的应用就会列出来。",
      owned && act("ingress", "打开网关入口设置", () => context.navigate("settings/ingress/" + owned.product_id)), "请产品负责人做。"));
  }
  steps.append(
    step("放入应用的契约", "选应用，放入它自己生成的 OpenAPI 文件。登记和导入由门户替你做，网关上什么都不变。",
      may && act("publish", "发布应用", () => context.publishApp()), ingress ? "要产品负责人或契约作者来做。" : ""),
    step("看变化，确认发布", "写明会新开和关掉哪些接口，确认以后外面才会变。"),
  );
  const head = node("h2", "从这里开始");
  head.id = "start-title";
  const more = node("p");
  more.append(howTo("start", "完整做法：把一个新应用发布到网关"));
  const box = node("section", "", "start-here");
  box.setAttribute("aria-labelledby", head.id);
  box.append(head, steps, more);
  slot.replaceChildren(box);
}
