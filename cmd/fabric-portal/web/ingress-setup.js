// Connecting an own API to an application of an ingress, and what the product
// owner does to an ingress target: registering it from the excerpt the gateway
// makes, replacing the excerpt, taking a binding away and resuming it
// (ADR-0010). Loaded when first asked for.
import {
  addressOf, excerptChanges, freeBackends, handwrittenCount, ingressName, readExcerpt, scopeWords,
} from "./ingress-model.js";
import { formField, mark, panelForm, textControl } from "./management-fields.js";
import { api, button, facts, list, node, productPath, segment } from "./workbench.js";

const targetsPath = productID => productPath(productID) + "/ingress-targets";
const targetPath = target => targetsPath(target.product_id) + "/" + segment(target.ingress_target_id);
const bindingPath = (target, key) => targetPath(target) + "/backends/" + segment(key) + "/binding";

const keyPattern = "[a-z0-9][a-z0-9\\-]{0,62}";
const basePattern = "https://[a-z0-9]([a-z0-9.\\-]*[a-z0-9])?(:[0-9]{1,5})?(/[A-Za-z0-9._~\\-]+)*";

function baseControl(value = "") {
  const control = textControl(200, { value, required: false, pattern: basePattern, type: "url" });
  control.placeholder = "https://api.example.test";
  return control;
}
const baseField = (control, id) => formField("对外地址（可选）", control, id, {
  note: "调用方在这个网关入口前面用的地址，应用在它的 /应用键 下面。只用于显示。",
  invalid: "写 https:// 开头的地址，结尾不带 /",
});

// applications lists what an excerpt says of each application.
function applications(backends) {
  const items = node("ul", "", "applications");
  items.append(...backends.map(backend => {
    const line = node("li");
    line.append(node("strong", backend.backend_key, "mono"), node("span", backend.public_hostname, "mut"),
      node("span", "开放 " + scopeWords(backend), "mut"), node("span", "手写接口 " + handwrittenCount(backend) + " 个", "mut"));
    return line;
  }));
  return items;
}

// excerptField takes the excerpt pasted, dropped or picked as a file, and
// shows what was read from it before anything is saved.
function excerptField({ required, about }) {
  const text = node("textarea");
  text.rows = 6;
  text.spellcheck = false;
  text.required = required;
  text.className = "mono";
  text.placeholder = "{ \"format\": \"idp-ingress-target/v1\", … }";
  const box = formField("网关给的摘录", text, "ingress-excerpt", { note: "贴进来，或把文件拖到框里。里面没有密钥。" });
  box.classList.add("excerpt");
  const picker = node("input");
  picker.type = "file";
  picker.accept = ".json,application/json";
  picker.hidden = true;
  picker.id = "ingress-excerpt-file";
  const pick = button("选择文件", "small", "file");
  pick.dataset.f = "ingress-excerpt-pick";
  pick.onclick = () => picker.click();
  const read = node("div", "", "excerpt-read");
  read.setAttribute("role", "status");
  box.append(pick, picker, read);
  let found = null;

  function update() {
    const result = text.value.trim() ? readExcerpt(text.value) : null;
    found = result?.description ? result : null;
    read.replaceChildren();
    if (!result) return;
    if (result.error) return read.append(node("p", result.error, "field-error"));
    const { description } = result;
    read.append(node("p", "读到了：网关池 " + description.gateway_pool + "（" +
      (result.environment === "production" ? "生产" : "沙箱") + "），" + description.backends.length + " 个应用"),
      applications(description.backends), ...about?.(description) || []);
  }
  async function take(file) {
    if (!file) return;
    text.value = file.size > 1 << 20 ? "" : await file.text();
    mark(text);
    update();
  }
  text.addEventListener("input", update);
  picker.onchange = () => take(picker.files[0]).then(() => { picker.value = ""; });
  text.ondragover = event => event.preventDefault();
  text.ondrop = event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    take(event.dataTransfer.files[0]);
  };
  return {
    box, control: text,
    value: () => found,
    check: () => !text.value.trim() || found ? null : [text, "这份摘录读不出来"],
  };
}

// registerPanel registers an ingress target. environment, where given, is the
// one the excerpt must be of. done hears the target.
export function registerPanel(context, { productID, environment = "", done, intro = [] }) {
  const excerpt = excerptField({ required: true });
  const key = textControl(63, { pattern: keyPattern });
  const base = baseControl();
  const generation = textControl(15, { value: "0", pattern: "[0-9]+" });
  generation.inputMode = "numeric";
  const made = panelForm(context, {
    title: environment ? "登记" + (environment === "production" ? "生产" : "沙箱") + "入口" : "登记网关入口", key: "settings:ingress-register",
    submit: "登记", signal: context.signal, intro,
    fields: [
      excerpt.box,
      formField("网关端点名", key, "ingress-key", { note: "部署 Worker 时给这个入口端点起的名字。", invalid: "小写字母、数字和短横线" }),
      baseField(base, "ingress-base"),
      formField("网关池现在的代次", generation, "ingress-generation", { note: "向网关负责人确认；新的池是 0。", invalid: "写数字" }),
    ],
    codes: { GATEWAY_KEY_TAKEN: key },
    check() {
      const found = excerpt.value();
      if (!found) return excerpt.check();
      if (environment && found.environment !== environment) {
        return [excerpt.control, "这份摘录是" + (found.environment === "production" ? "生产" : "沙箱") + "环境的，这里要接的是" +
          (environment === "production" ? "生产" : "沙箱") + "。"];
      }
      return null;
    },
    async save() {
      const { description, environment: of } = excerpt.value();
      const target = await api(targetsPath(productID), { data: {
        gateway_key: key.value, environment: of, known_generation: Number(generation.value), description,
        ...base.value.trim() ? { public_base_url: base.value.trim() } : {},
      } });
      await context.board.refresh(productID);
      // The next panel takes the place of this one.
      queueMicrotask(() => done(target));
      return "已登记" + ingressName(target) + "。";
    },
  });
  return made;
}

// connectPanel fills the panel of a cell that is not connected: the free
// applications of the ingress of that environment, or the way to register one.
export async function connectPanel(context, handle, { productID, asset, environment, name, wait }) {
  let targets;
  try {
    targets = await list(targetsPath(productID), handle.signal);
  } catch (error) {
    if (handle.signal.aborted) return;
    const again = button("再读一次", "", "refresh");
    again.onclick = () => connectPanel(context, handle, { productID, asset, environment, name, wait });
    handle.body.replaceChildren(node("p", "没有读到网关入口。" + error.message, "notice error"), again);
    return;
  }
  if (handle.signal.aborted) return;
  const free = freeBackends(targets, environment);
  // The other way: from the contract of the application to its publication.
  // chosen says which application, and null when one still has to be picked.
  const publishing = (chosen = () => undefined) => {
    const control = button("发布应用", "wide", "publish");
    control.dataset.f = "ingress-publish-app";
    control.onclick = () => {
      const of = chosen();
      if (of === null) return;
      context.navigate("publish-app" + (of ? "/" + of.target.ingress_target_id + "/" + of.backend.backend_key + "/" + asset.api_asset_id : ""));
    };
    return control;
  };
  const connected = node("p", "", "mut");
  const register = label => {
    const control = button(label, free.length ? "small" : "go wide", "plus");
    control.dataset.f = "ingress-register";
    control.onclick = () => registerPanel(context, {
      productID, environment,
      done: () => {
        const again = context.openPanel({ title: "接上" + name, subtitle: asset.display_name, key: "setup:" + asset.api_asset_id });
        connectPanel(context, again, { productID, asset, environment, name, wait: node("p") });
      },
    });
    return control;
  };
  if (!free.length) {
    const registered = targets.some(target => target.environment === environment);
    connected.textContent = registered
      ? name + "的应用都已经接了别的 API。要接上它：请网关负责人在网关上开放它的应用，再到「设置」的「网关入口」里更新摘录。"
      : "这个产品还没有登记" + name + "。向网关负责人要这个入口的摘录，登记以后就能接上。";
    const settings = button("去「网关入口」设置", "", "settings");
    settings.dataset.f = "ingress-settings";
    settings.onclick = () => context.navigate("settings/ingress/" + productID);
    handle.body.replaceChildren(connected,
      ...registered ? [publishing(), settings, register("登记另一个入口")] : [register("贴入网关给的摘录")]);
    return;
  }

  const form = node("form", "", "set-form connect");
  form.id = "ingress-connect";
  form.noValidate = true;
  const choices = node("fieldset", "", "sec choices");
  choices.append(node("legend", "接到哪个应用"));
  const radios = free.map(({ target, backend }, index) => {
    const radio = node("input");
    radio.type = "radio";
    radio.name = "ingress-backend";
    radio.value = String(index);
    radio.checked = free.length === 1;
    radio.dataset.f = "backend-" + backend.backend_key;
    const text = node("span");
    const address = addressOf(target.public_base_url, backend.backend_key);
    text.append(node("strong", backend.backend_key, "mono"), node("span", address || backend.public_hostname, "mut"),
      node("span", "开放 " + scopeWords(backend), "mut"),
      node("span", handwrittenCount(backend) ? "现在有 " + handwrittenCount(backend) + " 个手写接口在服务" : "现在没有手写接口", "mut"));
    const label = node("label", "", "choice");
    label.append(radio, text);
    choices.append(label);
    return radio;
  });
  const failure = node("p", "", "notice error");
  failure.setAttribute("role", "alert");
  failure.hidden = true;
  form.append(choices, node("p", "接上本身不改变现在的服务。第一次发布以后，这个应用开放哪些接口由契约决定。", "mut"), failure);
  const submit = node("button", "接上", "go wide");
  submit.type = "submit";
  submit.setAttribute("form", form.id);
  submit.dataset.f = "ingress-connect";
  const pick = () => {
    const chosen = radios.find(radio => radio.checked);
    failure.textContent = chosen ? "" : "请选一个应用。";
    failure.hidden = Boolean(chosen);
    if (!chosen) radios[0].focus();
    return chosen ? free[Number(chosen.value)] : null;
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const of = pick();
    if (!of) return;
    const { target, backend } = of;
    submit.disabled = true;
    try {
      await api(bindingPath(target, backend.backend_key), { method: "PUT",
        data: { expected_version: target.configuration_version, api_asset_id: asset.api_asset_id } });
    } catch (error) {
      if (handle.signal.aborted) return context.toast(error.message);
      // Somebody changed the target meanwhile: it is read again.
      if (error.status === 412) return connectPanel(context, handle, { productID, asset, environment, name, wait });
      submit.disabled = false;
      failure.textContent = error.message;
      failure.hidden = false;
      return;
    }
    await context.board.refresh(productID);
    if (!handle.signal.aborted) {
      handle.close();
      // The board draws the cell anew with its next frame.
      const cell = "[data-f=\"slot-" + asset.api_asset_id + "-" + target.ingress_target_id + "\"]";
      requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector(cell)?.focus()));
    }
    const words = asset.display_name + " 已接上" + name + "，把版本拖到这一格上发布";
    context.toast(words);
    context.announce(words);
  };
  handle.body.replaceChildren(form, node("p", "有契约文件的话，可以从导入一直做到发布：", "mut"),
    publishing(pick), register("登记另一个入口"));
  handle.foot.replaceChildren(submit);
  (radios.find(radio => radio.checked) || radios[0]).focus();
}

// excerptOf is the excerpt a target holds, as the gateway made it.
const excerptOf = target => ({
  format: "idp-ingress-target/v1", gateway_pool: target.gateway_pool, gateway_environment: target.gateway_environment,
  backends: target.backends.map(({ api_asset_id: _, serving: __, ...backend }) => backend),
});

export function replacePanel(context, { target, done }) {
  const excerpt = excerptField({ required: false, about: description => {
    if (description.gateway_pool !== target.gateway_pool) {
      return [node("p", "这份摘录是另一个网关池的（" + description.gateway_pool + "），不能用来更新这个入口。", "field-error")];
    }
    const changes = excerptChanges(target.backends, description.backends);
    const items = node("ul", "", "excerpt-changes");
    items.append(...(changes.length ? changes : ["应用没有变化"]).map(words => node("li", words)));
    return [node("p", "和现在登记的相比："), items];
  } });
  excerpt.box.querySelector(".field-note").textContent = "贴入新的摘录，整份替换。不贴就只改对外地址。";
  const base = baseControl(target.public_base_url || "");
  panelForm(context, {
    title: "更新" + ingressName(target), subtitle: target.gateway_pool + " / " + target.gateway_key, key: "settings:ingress-configure",
    submit: "保存", signal: context.signal,
    fields: [excerpt.box, baseField(base, "ingress-base")],
    check() {
      const found = excerpt.value();
      if (!found) return excerpt.check();
      return found.description.gateway_pool === target.gateway_pool ? null : [excerpt.control, "网关池和这个入口的不同。"];
    },
    async save() {
      await api(targetPath(target) + "/configuration", { method: "PUT", data: {
        expected_version: target.configuration_version, description: excerpt.value()?.description || excerptOf(target),
        ...base.value.trim() ? { public_base_url: base.value.trim() } : {},
      } });
      await Promise.all([done(), context.board.refresh(target.product_id)]);
      return "已更新" + ingressName(target) + "。";
    },
  });
}

export function resumePanel(context, { target, done }) {
  const generation = textControl(15, { value: String(target.reported_generation ?? target.known_generation), pattern: "[0-9]+" });
  generation.inputMode = "numeric";
  const reason = textControl(500);
  const note = target.reported_generation === undefined ? "向网关负责人核实后填写。"
    : "网关拒收时回答的代次是 " + target.reported_generation + "，已经填上；Fabric 原来记的是 " + target.known_generation + "。";
  panelForm(context, {
    title: "恢复" + ingressName(target), subtitle: target.gateway_pool + " / " + target.gateway_key, key: "settings:ingress-resume",
    submit: "恢复发布", signal: context.signal,
    intro: [node("p", "暂停期间什么都不会发给网关。恢复以后，排着的更新按这个代次重新提交。", "mut")],
    fields: [
      formField("网关池现在的代次", generation, "ingress-resume-generation", { note, invalid: "写数字" }),
      formField("原因", reason, "ingress-resume-reason"),
    ],
    async save() {
      await api(targetPath(target) + "/resumption", { data: { gateway_generation: Number(generation.value), reason: reason.value.trim() } });
      await Promise.all([done(), context.board.refresh(target.product_id)]);
      return "已恢复" + ingressName(target) + "。";
    },
  });
}

export async function unbind(context, { target, backend, apiName, done }) {
  const sure = await context.confirm("解绑 " + apiName, [["网关入口", ingressName(target) + "（" + target.gateway_pool + "）"],
    ["应用", backend.backend_key], ["API", apiName]], "解绑",
  "解绑后这个 API 不能再发布到这个应用。在这里发布过的，要先撤下并等网关确认。", { danger: true });
  if (!sure) return;
  try {
    await api(bindingPath(target, backend.backend_key) + "?expected_version=" + target.configuration_version, { method: "DELETE" });
  } catch (error) {
    context.toast(error.message);
    await done();
    return;
  }
  await Promise.all([done(), context.board.refresh(target.product_id)]);
  context.toast("已解绑 " + apiName);
}

// bindPanel connects a free application of a target to an own API, chosen by
// name.
export function bindPanel(context, { target, backend, assets, done }) {
  const control = node("select");
  control.required = true;
  control.add(new Option("请选择 API", ""));
  for (const asset of assets) control.add(new Option(asset.display_name + "（" + asset.asset_key + "）", asset.api_asset_id));
  panelForm(context, {
    title: "接上应用 " + backend.backend_key, subtitle: ingressName(target) + " · " + target.gateway_pool, key: "settings:ingress-bind",
    submit: "接上", signal: context.signal,
    intro: [facts([["开放范围", scopeWords(backend)], ["手写接口", handwrittenCount(backend) + " 个"]], "facts compact")],
    fields: [formField("API", control, "ingress-api", {
      note: assets.length ? "只列出还没有接在" + ingressName(target) + "上的自有 HTTP API。" : "没有可以接的 API：自有的 HTTP API 都已经接上了。",
    })],
    async save() {
      await api(bindingPath(target, backend.backend_key), { method: "PUT",
        data: { expected_version: target.configuration_version, api_asset_id: control.value } });
      await Promise.all([done(), context.board.refresh(target.product_id)]);
      return "已接上应用 " + backend.backend_key + "。";
    },
  });
}
