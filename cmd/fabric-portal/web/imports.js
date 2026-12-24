import { contactControl, responsibleField } from "./asset-fields.js";
import { formField } from "./management-fields.js";
import { api, button, field, icon, node, productPath } from "./workbench.js";

// What importRevision takes: at most 16 files and 1 MiB decoded.
const maxFiles = 16;
const maxBytes = 1048576;
const sourcePath = /^[a-zA-Z0-9._-]+(\/[a-zA-Z0-9._-]+)*$/;
const contractFile = /\.(ya?ml|json)$/i;
const keyPattern = "[a-z][a-z0-9\\-]{0,61}[a-z0-9]";
// The provider names the gateway takes (ADR-0009 §1).
const providerPattern = "[a-z][a-z0-9\\-]{1,63}";

const size = bytes => bytes < 1024 ? bytes + " B" : (bytes / 1024).toFixed(1) + " KB";

function base64(bytes) {
  let text = "";
  for (let start = 0; start < bytes.length; start += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(text);
}

function textInput(maxLength, placeholder = "") {
  const input = node("input");
  input.required = true;
  input.maxLength = maxLength;
  input.autocomplete = "off";
  input.spellcheck = false;
  if (placeholder) input.placeholder = placeholder;
  return input;
}

function say(status, text, error = false) {
  status.textContent = text;
  status.classList.toggle("publication-error", error);
}

// assetForm registers an API asset in a workspace, for the maintainers of
// the workspace. The workspace owns the asset, and the server gives it its
// identifier and the lifecycle it starts in. An asset is IDP's own API or
// the HTTP API of an external provider, named as the egress gateway names
// it; neither changes after registration.
export function assetForm({ product, workspace, signal, onRegistered, self, owner = false, suggested = {} }) {
  const name = textInput(120, "如 Shipments API");
  const key = textInput(63, "如 shipments-api");
  key.pattern = keyPattern;
  key.title = "小写字母、数字和连字符，2–63 个字符，以字母开头，不以连字符结尾";
  const domain = textInput(63, "如 shipping");
  domain.pattern = keyPattern;
  domain.title = key.title;
  const kind = node("select");
  kind.add(new Option("HTTP", "HTTP"));
  kind.add(new Option("事件", "EVENT"));
  const origin = node("select");
  origin.add(new Option("IDP 自有", "IDP_OWNED"));
  origin.add(new Option("外部提供方", "EXTERNAL_PROVIDER"));
  const provider = textInput(64, "如 wanbexpress");
  provider.pattern = providerPattern;
  provider.title = "与网关一致的提供方名：小写字母、数字和连字符，2–64 个字符，以字母开头";
  const providerField = field("提供方", provider, "asset-provider");
  const external = () => origin.value === "EXTERNAL_PROVIDER";
  const showOrigin = () => {
    providerField.hidden = !external();
    provider.required = provider.disabled = !external();
    if (external()) kind.value = "HTTP";
    kind.disabled = external();
  };
  origin.onchange = showOrigin;
  const responsible = responsibleField({ self, owner, product, workspace, preset: self, prefix: "asset-new-responsible", signal });
  const contact = contactControl();
  const submit = node("button", "", "primary");
  submit.type = "submit";
  submit.append(icon("asset"), node("span", "登记资产"));
  const status = node("p", "", "status-line");
  status.setAttribute("role", "status");
  const fields = node("div", "", "form operation-form import-fields");
  fields.append(field("名称", name, "asset-name"), field("资产键", key, "asset-key"), field("领域键", domain, "asset-domain"),
    field("类型", kind, "asset-kind"), field("来源", origin, "asset-origin"), providerField, ...responsible.fields,
    formField("联系方式", contact, "asset-new-contact", { note: "选填，最多 200 字。" }));
  name.value = suggested.name || "";
  key.value = suggested.key || "";
  showOrigin();
  const form = node("form", "", "form import-form");
  form.append(fields, node("p", "一个资产是一组一起出版本和发布的接口，对应一份契约，不要为单个接口登记资产。资产键在产品内唯一，登记后不能修改。资产属于当前 Workspace，从“试用”生命周期开始。" +
    "外部提供方 API 是 IDP 工作负载经出站网关调用的提供方接口，只能是 HTTP，只发布到内部门户；来源和提供方登记后不能修改。", "hint"), submit, status);
  form.onsubmit = async event => {
    event.preventDefault();
    submit.disabled = true;
    say(status, "正在登记…");
    try {
      const asset = await api(productPath(product) + "/assets", {
        signal,
        data: {
          workspace_id: workspace, asset_key: key.value, display_name: name.value.trim(), domain_key: domain.value, api_kind: kind.value,
          origin: origin.value, ...(external() ? { provider_id: provider.value } : {}),
          ...(responsible.value() ? { responsible: responsible.value() } : {}),
          ...(contact.value.trim() ? { contact: contact.value.trim() } : {}),
        },
      });
      if (signal.aborted) return;
      form.reset();
      showOrigin();
      say(status, "");
      onRegistered(asset);
    } catch (error) {
      if (!signal.aborted) say(status, error.message, true);
    } finally {
      if (!signal.aborted) submit.disabled = false;
    }
  };
  return form;
}

// importForm imports the asset's contract as a draft revision. Files picked
// one by one are named by their
// file names; the files of a folder keep their paths inside it, so that the
// relative references between them resolve. Only YAML and JSON files are
// taken, and none under a hidden folder. The source is recorded as an upload:
// a Git origin is declared by whoever imports from the repository, such as
// CI, through the API.
const contract = kind => kind === "EVENT" ? { spec: "AsyncAPI 3.1.0", key: "asyncapi" } : { spec: "OpenAPI 3.1", key: "openapi" };

// The files picked or dropped, as {path, file}: a file by its name, the files
// of a folder by their paths inside it.
export const pickedFiles = (chosen, fromFolder) => [...chosen].map(file => ({
  path: fromFolder ? file.webkitRelativePath.split("/").slice(1).join("/") : file.name, file,
}));

// readSources keeps the YAML and JSON files of those given, none under a
// hidden folder, and reads them. Too many or too big is said without reading
// them all.
export async function readSources(given) {
  const picked = given.filter(item => contractFile.test(item.path) && !item.path.split("/").some(part => part.startsWith(".")));
  const skipped = given.length - picked.length;
  const total = picked.reduce((sum, item) => sum + item.file.size, 0);
  if (picked.length > maxFiles || total > maxBytes) {
    return { skipped, files: picked.map(item => ({ path: item.path, bytes: { length: item.file.size }, text: "" })) };
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const files = await Promise.all(picked.map(async item => {
    const bytes = new Uint8Array(await item.file.arrayBuffer());
    let text = null;
    try {
      text = decoder.decode(bytes);
    } catch {
      // Said by sourceFaults.
    }
    return { path: item.path, bytes, text };
  }));
  return { skipped, files: files.sort((a, b) => a.path.localeCompare(b.path)) };
}

export function sourceFaults(files) {
  const faults = [];
  if (files.length > maxFiles) faults.push("文件超过 " + maxFiles + " 个。");
  if (files.reduce((sum, item) => sum + item.bytes.length, 0) > maxBytes) faults.push("文件合计超过 " + maxBytes / 1048576 + " MB。");
  for (const item of files) {
    if (!sourcePath.test(item.path) || item.path.length > 200) faults.push(item.path + "：路径只能用字母、数字、点、下划线和连字符。");
    if (item.text === null) faults.push(item.path + "：不是 UTF-8 文本。");
  }
  return faults;
}

// entryOf prefers the convention for the specification, then a file declaring
// it. sure says that there is no other reading.
export function entryOf(files, kind) {
  const { key } = contract(kind);
  const names = [key + ".yaml", key + ".yml", key + ".json"];
  const declaration = new RegExp("^(\\s*" + key + "\\s*:|\\s*\\{?\\s*\"" + key + "\"\\s*:)", "m");
  const top = files.filter(item => names.includes(item.path));
  const declared = files.filter(item => declaration.test(item.text || ""));
  const chosen = top[0] || (declared.length === 1 ? declared[0] : files[0]);
  return { path: chosen?.path || "", sure: files.length === 1 || top.length === 1 || declared.length === 1 };
}

export async function sendSources(path, files, entrypoint, signal) {
  const data = { entrypoint, files: files.map(item => ({ path: item.path, content_base64: base64(item.bytes) })) };
  const { status, body } = await api(path, { signal, data, withStatus: true });
  return { revision: body, created: status === 201 };
}

export function importForm({ path, kind, signal, onImported }) {
  const { spec } = contract(kind);
  const filePicker = node("input");
  filePicker.type = "file";
  filePicker.multiple = true;
  filePicker.accept = ".yaml,.yml,.json";
  const folderPicker = node("input");
  folderPicker.type = "file";
  folderPicker.webkitdirectory = true;
  for (const picker of [filePicker, folderPicker]) {
    picker.hidden = true;
    picker.tabIndex = -1;
  }
  const pickFiles = button("选择文件", "secondary", "file");
  const pickFolder = button("选择文件夹", "secondary", "folder");
  pickFiles.onclick = () => filePicker.click();
  pickFolder.onclick = () => folderPicker.click();
  const pickers = node("div", "", "control-row");
  pickers.append(pickFiles, pickFolder, filePicker, folderPicker);

  const listing = node("ul", "", "import-files");
  listing.setAttribute("aria-label", "要导入的文件");
  const totals = node("p", "", "hint");
  const problems = node("ul", "", "import-problems");
  const entry = node("select");
  const entryField = field("入口文件", entry, "import-entry");
  const submit = node("button", "", "primary");
  submit.type = "submit";
  submit.append(icon("publish"), node("span", "导入为新草稿"));
  const status = node("p", "", "status-line");
  status.setAttribute("role", "status");
  const form = node("form", "", "form import-form");
  form.append(pickers,
    node("p", "选择 " + spec + " 的 YAML 或 JSON 文件。契约分成多个文件、彼此相对引用时，选择包含它们的文件夹。最多 " + maxFiles +
      " 个文件，合计 " + maxBytes / 1024 + " KB。", "hint"),
    totals, listing, problems, entryField, submit, status);

  let files = [];
  let reading = false;
  sync();

  function sync() {
    const faults = sourceFaults(files);
    const bytes = files.reduce((sum, item) => sum + item.bytes.length, 0);
    problems.replaceChildren(...faults.map(text => node("li", text)));
    totals.textContent = files.length ? files.length + " 个文件，合计 " + size(bytes) + "。" : "";
    entryField.hidden = !files.length;
    submit.disabled = reading || !files.length || faults.length > 0 || !entry.value;
    filePicker.disabled = folderPicker.disabled = pickFiles.disabled = pickFolder.disabled = reading;
  }

  async function take(given) {
    reading = true;
    sync();
    say(status, "正在读取文件…");
    try {
      const read = await readSources(given);
      if (signal.aborted) return;
      files = read.files;
      listing.replaceChildren(...files.map(item => {
        const line = node("li");
        line.append(node("code", item.path, "digest"), node("span", size(item.bytes.length), "muted"));
        return line;
      }));
      entry.replaceChildren(...files.map(item => new Option(item.path, item.path)));
      entry.value = entryOf(files, kind).path;
      const rule = "只导入 YAML 和 JSON 文件，不含隐藏文件夹里的文件。";
      say(status, files.length ? (read.skipped ? "已略过 " + read.skipped + " 个文件：" + rule : "") : "没有可导入的文件：" + rule, !files.length);
    } catch (error) {
      if (!signal.aborted) say(status, "读取文件失败：" + error.message, true);
    } finally {
      reading = false;
      if (!signal.aborted) sync();
    }
  }

  filePicker.onchange = () => take(pickedFiles(filePicker.files, false)).finally(() => { filePicker.value = ""; });
  folderPicker.onchange = () => take(pickedFiles(folderPicker.files, true)).finally(() => { folderPicker.value = ""; });
  entry.onchange = sync;

  // A response lost on the way is answered the same when the files are sent
  // again: the revision recorded from them, with 200.
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    say(status, "正在导入…");
    try {
      const { revision, created } = await sendSources(path, files, entry.value, signal);
      if (signal.aborted) return;
      onImported(revision, created);
    } catch (error) {
      if (!signal.aborted) say(status, error.message, true);
    } finally {
      if (!signal.aborted) sync();
    }
  };
  // preload fills the form with files dropped elsewhere.
  // With the reason the server refused them, where it did.
  form.preload = async (given, refusal = "") => {
    await take(given);
    if (refusal && !signal.aborted) say(status, refusal, true);
  };
  return form;
}
