import { field, node } from "./workbench.js";

export const keyPattern = "[a-z][a-z0-9\\-]{0,61}[a-z0-9]";

export function textControl(maxLength, { value = "", required = true, pattern = "", type = "text" } = {}) {
  const control = node("input");
  control.type = type;
  control.maxLength = maxLength;
  control.required = required;
  control.defaultValue = value;
  control.autocomplete = "off";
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

export function principalFields(issuer, prefix, label = "主体") {
  const issuerField = textControl(255, { value: issuer });
  const subject = textControl(255);
  return {
    fields: [field("签发方", issuerField, prefix + "-issuer"), field(label, subject, prefix + "-subject")],
    value: () => ({ issuer: issuerField.value.trim(), subject: subject.value.trim() }),
  };
}

export function setStatus(status, text = "", error = false) {
  status.textContent = text;
  status.className = error ? "status-line publication-error" : "status-line";
}

export function liveStatus() {
  const status = node("p", "", "status-line");
  status.setAttribute("role", "status");
  return status;
}

export function settingsForm(label, fields, signal, save) {
  const form = node("form", "", "form settings-form");
  const inputs = node("fieldset", "", "settings-fields");
  inputs.append(...fields);
  const submit = node("button", label, "primary");
  submit.type = "submit";
  const status = liveStatus();
  form.append(inputs, submit, status);
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled || signal.aborted) return;
    inputs.disabled = submit.disabled = true;
    setStatus(status, "正在保存…");
    try {
      const text = await save();
      if (!signal.aborted) setStatus(status, text);
    } catch (error) {
      if (!signal.aborted) setStatus(status, error.message, true);
    } finally {
      if (!signal.aborted) inputs.disabled = submit.disabled = false;
    }
  };
  return form;
}
