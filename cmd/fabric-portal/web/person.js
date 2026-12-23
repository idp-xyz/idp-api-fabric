// A principal on a page. What it is called is decided in person-model.js.
import { fullName, personName } from "./person-model.js";
import { toast } from "./ui.js";
import { button, node } from "./workbench.js";

export function person(principal, among) {
  const item = node("span", personName(principal, undefined, among));
  if (principal) item.title = fullName(principal);
  return item;
}

// copySubject copies the whole identifier of somebody whose name is cut short.
export function copySubject(principal, name) {
  const control = button("", "ib", "copy");
  control.setAttribute("aria-label", "复制 " + name + " 的完整编号");
  control.title = "复制完整编号";
  control.dataset.f = "copy-" + principal.issuer + "\n" + principal.subject;
  control.onclick = async () => {
    try {
      await navigator.clipboard.writeText(principal.subject);
      toast("已复制");
    } catch {
      toast("复制不了，完整编号是 " + principal.subject);
    }
  };
  return control;
}
