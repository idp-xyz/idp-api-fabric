// The forms of the settings and of the permissions: labels on top, help under
// the control, what is wrong said where it is wrong.
import { choosable, isMe, personName } from "./person-model.js";
import { button, field, node } from "./workbench.js";

export const keyPattern = "[a-z][a-z0-9\\-]{0,61}[a-z0-9]";
export const keyNote = "小写字母开头，可含数字和短横线，2 到 63 个字符。建好后不能改。";
export const keyInvalid = "只能用小写字母、数字和短横线，以字母开头，至少 2 个字符";
export const httpsPattern = "https://.+";
export const httpsInvalid = "写以 https:// 开头的完整网址";

export function textControl(maxLength, { value = "", required = true, pattern = "", type = "text" } = {}) {
  const control = node("input");
  control.type = type;
  control.maxLength = maxLength;
  control.required = required;
  control.defaultValue = value;
  control.autocomplete = "off";
  control.spellcheck = false;
  if (pattern) control.pattern = pattern;
  return control;
}

export function selectControl(choices, placeholder) {
  const select = node("select");
  select.required = true;
  if (placeholder) select.add(new Option(placeholder, ""));
  for (const [value, label] of Object.entries(choices)) select.add(new Option(label, value));
  return select;
}

export function formField(label, control, id, { note = "", invalid = "" } = {}) {
  const box = field(label, control, id);
  const described = [id + "-error"];
  control.dataset.f = id;
  if (invalid) control.dataset.invalid = invalid;
  if (note) {
    const help = node("p", note, "field-note");
    help.id = id + "-note";
    box.append(help);
    described.unshift(help.id);
  }
  const error = node("p", "", "field-error");
  error.id = id + "-error";
  box.append(error);
  control.setAttribute("aria-describedby", described.join(" "));
  control.addEventListener("input", () => mark(control));
  return box;
}

export function principalFields(issuer, prefix) {
  const issuerField = textControl(255, { value: issuer });
  const subject = textControl(255);
  return {
    fields: [
      formField("账号", subject, prefix + "-subject", { note: "对方登录后，在左下角「我」里能复制。" }),
      formField("签发方", issuerField, prefix + "-issuer", { note: "对方登录用的身份服务地址，和你一样时不用改。" }),
    ],
    issuer: issuerField,
    subject,
    value: () => ({ issuer: issuerField.value.trim(), subject: subject.value.trim() }),
  };
}

const typed = "typed";

// personFields names one person: the caller, who is offered first and chosen
// unless preset says otherwise, somebody known, or an account typed in. at is
// the control to say on what is wrong with who was named.
export function personFields({ self, prefix, label = "谁", note = "", known = [], except = [], preset = null }) {
  const people = choosable({ self, known: [preset, ...known], except });
  const account = principalFields(self.issuer, prefix);
  const other = node("div", "", "person-account");
  other.append(...account.fields);
  const select = node("select");
  select.required = true;
  const chosen = people.find(who => preset ? isMe(who, preset) : isMe(who, self));
  if (!chosen) select.add(new Option("请选择", ""));
  people.forEach((who, index) => select.add(new Option(
    isMe(who, self) ? "我自己（当前登录）" : personName(who, self, people), String(index), who === chosen, who === chosen)));
  select.add(new Option("别人，填写账号…", typed));
  if (!people.length) select.value = typed;
  const box = formField(label, select, prefix + "-who", { note });
  box.hidden = !people.length;
  function toggle() {
    other.hidden = select.value !== typed;
    account.subject.required = account.issuer.required = !other.hidden;
  }
  select.addEventListener("change", () => {
    toggle();
    if (!other.hidden) account.subject.focus();
  });
  toggle();
  const element = node("div", "", "person-fields");
  element.append(box, other);
  return {
    element,
    first: people.length ? select : account.subject,
    get at() { return other.hidden ? select : account.issuer; },
    value: () => select.value === typed ? account.value() : people[Number(select.value || NaN)] || null,
  };
}

// mark says under a control what is wrong with it; no words take that back.
export function mark(control, words = "") {
  const error = control.closest(".field")?.querySelector(".field-error");
  if (error) error.textContent = words;
  if (words) control.setAttribute("aria-invalid", "true");
  else control.removeAttribute("aria-invalid");
}

function faultOf(control) {
  if (control.type === "checkbox") return "";
  if (control.required && !control.value.trim()) return control.tagName === "SELECT" ? "请选择" : "请填写";
  if (control.validity.patternMismatch) return control.dataset.invalid || "格式不对";
  if (control.validity.typeMismatch) return "写完整的网址，如 https://example.com";
  return control.validationMessage;
}

let forms = 0;

// saveForm returns { form, inputs, submit, check() }. The caller places the
// submit button, in the form or outside it. While save runs nothing can be
// changed or sent again; what it throws is shown, at the control codes names
// for its error code. check, if given, answers [control, words] for what a
// single control cannot know.
export function saveForm({ fields, submit: label, signal, save, codes = {}, check }) {
  const form = node("form", "", "set-form");
  form.id = "set-form-" + ++forms;
  form.noValidate = true;
  const inputs = node("fieldset", "", "set-fields");
  inputs.append(...fields);
  const failure = node("p", "", "notice error");
  failure.setAttribute("role", "alert");
  failure.hidden = true;
  form.append(inputs, failure);
  const submit = node("button", label, "primary");
  submit.type = "submit";
  submit.dataset.f = form.id + "-submit";
  submit.setAttribute("form", form.id);

  function valid() {
    const found = [...inputs.querySelectorAll("input, select, textarea")].map(control => [control, faultOf(control)]);
    for (const [control, words] of found) mark(control, words);
    const extra = check?.();
    if (extra) mark(...extra);
    const first = found.find(([, words]) => words)?.[0] || extra?.[0];
    first?.focus();
    return !first;
  }

  form.onsubmit = async event => {
    event.preventDefault();
    failure.hidden = true;
    if (submit.disabled || signal.aborted || !valid()) return;
    inputs.disabled = submit.disabled = true;
    submit.textContent = "正在保存…";
    form.setAttribute("aria-busy", "true");
    let refused;
    try {
      await save();
    } catch (error) {
      refused = error;
    }
    inputs.disabled = submit.disabled = false;
    submit.textContent = label;
    form.removeAttribute("aria-busy");
    if (!refused || signal.aborted) return;
    const control = codes[refused.code];
    if (control) {
      mark(control, refused.message);
      control.focus();
    } else {
      failure.textContent = refused.message;
      failure.hidden = false;
      failure.scrollIntoView({ block: "nearest" });
      // The button lost the focus when it was disabled.
      submit.focus({ preventScroll: true });
    }
  };
  return { form, inputs, submit, failure };
}

// panelForm is a saveForm in the side panel. save answers the words that say
// what was done; the panel then closes. Closing it does not stop what was
// sent.
export function panelForm(context, { title, subtitle = "", key, intro = [], save, ...options }) {
  const handle = context.openPanel({ title, subtitle, key });
  const made = saveForm({
    ...options,
    save: async () => {
      const words = await save();
      if (!words) return;
      if (!handle.signal.aborted) handle.close();
      context.toast(words);
      context.announce(words);
    },
  });
  handle.body.append(...intro, made.form);
  const cancel = button("取消");
  cancel.onclick = () => handle.close();
  handle.foot.append(made.submit, cancel);
  [...made.form.querySelectorAll("input:not([type=checkbox]), select")]
    .find(control => !control.value && !control.closest("[hidden]"))?.focus();
  return { ...made, handle };
}
