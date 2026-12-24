// The fields that say who answers for an API, in the registration form and in
// the panel of its information.
import { responsibleChoices } from "./asset-model.js";
import { formField, principalFields, textControl } from "./management-fields.js";
import { personName } from "./person-model.js";
import { list, node, workspacePath } from "./workbench.js";

const typed = "typed";

// contactControl takes how to reach who answers, in plain words.
export function contactControl(value = "") {
  const control = textControl(200, { value, required: false });
  control.placeholder = "如 企业微信群：物流接口";
  return control;
}

// responsibleField chooses who answers for an API of a workspace. Only the
// product owner can list the members; everybody else chooses themselves,
// keeps who is named, or names an account. preset is chosen to begin with.
export function responsibleField({ self, owner, product, workspace, current = null, preset = current, prefix, signal }) {
  const select = node("select");
  const account = principalFields(self.issuer, prefix);
  const other = node("div", "", "person-account");
  other.append(...account.fields);
  const box = formField("负责人", select, prefix, {
    note: owner ? "从这个工作区的成员里选。" : "成员名单只有产品负责人能看。可以选自己，或填对方账号；对方须是这个工作区的成员。",
  });
  let people = [];
  let shown = false;

  function show(members) {
    const chosen = !shown ? preset : select.value === typed ? typed : people[Number(select.value || NaN)] || null;
    shown = true;
    const choices = responsibleChoices({ self, current, members });
    people = choices.people;
    select.replaceChildren(new Option("不指定", ""),
      ...people.map((who, index) => new Option(personName(who, self, people), String(index), who === chosen)),
      ...choices.typed ? [new Option("填写账号…", typed)] : []);
    const at = people.findIndex(who => chosen && who.issuer === chosen.issuer && who.subject === chosen.subject);
    select.value = chosen === typed ? typed : at < 0 ? "" : String(at);
    toggle();
  }
  function toggle() {
    other.hidden = select.value !== typed;
    account.subject.required = account.issuer.required = !other.hidden;
  }
  select.required = false;
  select.onchange = toggle;
  show(null);
  if (owner) {
    list(workspacePath(product, workspace) + "/memberships", signal)
      .then(items => show(items.map(item => item.member)), () => { /* without the list an account can still be named */ });
  }
  return {
    fields: [box, other],
    value: () => select.value === typed ? account.value() : people[Number(select.value || NaN)] || null,
  };
}
