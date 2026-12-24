import { fullTime, shortTime } from "./date-model.js";

export const statuses = {
  IN_REVIEW: "待评审", APPROVED: "已批准", REJECTED: "已驳回", WITHDRAWN: "已撤回",
  DRAFT: "草稿", PASS: "通过", FAIL: "失败", WARN: "警告", UNKNOWN: "未知", NOT_RUN: "未执行",
};

export function node(tag, text, className) {
  const item = document.createElement(tag);
  if (text) item.textContent = text;
  if (className) item.className = className;
  return item;
}

// badge names a state in words; its colour, set by the state, only repeats
// what the words say.
export function badge(state, label = statuses[state] || state) {
  const item = node("span", label, "badge");
  item.dataset.state = state;
  return item;
}

// methodTag names an HTTP method; its colour only repeats the name.
export function methodTag(method) {
  const item = node("span", method, "reference-method");
  item.dataset.method = method;
  return item;
}

const icons = {
  refresh: ["M20 11.5A8 8 0 0 0 5.6 7.2L4 9", "M4 4.5V9h4.5", "M4 12.5a8 8 0 0 0 14.4 4.3L20 15", "M20 19.5V15h-4.5"],
  back: ["M19 12H5", "m11 18-6-6 6-6"],
  open: ["m9 6 6 6-6 6"],
  search: ["M10.8 18.1a7.3 7.3 0 1 0 0-14.6 7.3 7.3 0 0 0 0 14.6Z", "m20.5 20.5-4.4-4.4"],
  done: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z", "m8.2 12.4 2.6 2.6 5-5.4"],
  tick: ["m5 12 4.5 4.5L19 7"],
  alert: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z", "M12 7.5v5.5", "M12 16.5h.01"],
  pending: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z", "M12 7v5l3.2 2"],
  asset: ["M12 3 3.5 7.5 12 12l8.5-4.5L12 3Z", "M3.5 7.5v9L12 21l8.5-4.5v-9", "M12 12v9"],
  lock: ["M7 11V7.5a5 5 0 0 1 10 0V11", "M5.5 11h13a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1Z"],
  publish: ["M12 15.5V4", "m7 9 5-5 5 5", "M5 20h14"],
  check: ["M9 5H6.5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1H15", "M9 3.5h6v3H9z", "m9 14 2 2 4-4.5"],
  compare: ["M7 4v16", "M17 4v16", "m4 8 3-4 3 4", "m14 16 3 4 3-4"],
  release: ["M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z", "M7.5 7.5h.01"],
  history: ["M3.5 12a8.5 8.5 0 1 0 2.5-6", "M3.5 4v4.5H8", "M12 8v4.5l3 1.8"],
  revision: ["M6 3.5v11", "M18 9.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z", "M6 20.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z", "M18 9.5a9 9 0 0 1-9 9"],
  shield: ["M12 3 19 6v5.5c0 4.3-2.9 8-7 9.5-4.1-1.5-7-5.2-7-9.5V6l7-3Z"],
  filter: ["M3.5 5h17l-6.5 8v6l-4 1.5V13L3.5 5Z"],
  file: ["M14 3.5H6.5a1 1 0 0 0-1 1v15a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V8L14 3.5Z", "M14 3.5V8h4.5"],
  folder: ["M3.5 6.5a1 1 0 0 1 1-1h5l2 2.5h8a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1V6.5Z"],
  folderOpen: ["M3.5 18.5v-12a1 1 0 0 1 1-1h5l2 2.5h7a1 1 0 0 1 1 1V11",
    "M3.5 18.5 5.8 11.7a1 1 0 0 1 .95-.7H20.6a.9.9 0 0 1 .85 1.2l-2.2 6.6a1 1 0 0 1-.95.7H4.4a.9.9 0 0 1-.9-1Z"],
  copy: ["M9.5 8.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z", "M15.5 8.5v-3a1 1 0 0 0-1-1h-9a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h3"],
  send: ["M20.5 3.5 10 14", "m20.5 3.5-6.5 17-4-6.5-6.5-4 17-6.5Z"],
  plus: ["M12 5v14", "M5 12h14"],
  board: ["M4 5h16v14H4z", "M4 10h16", "M10 10v9"],
  contract: ["m8 7-5 5 5 5", "m16 7 5 5-5 5", "M14 4l-4 16"],
  map: ["M5.5 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z", "M18.5 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z", "M18.5 21a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z", "m7.3 11 9.5-5.2", "m7.3 13 9.5 5.2"],
  activity: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z", "M12 7.5V12l3.5 2"],
  people: ["M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z", "M2.5 20c0-6.5 13-6.5 13 0", "M16 5.2a3 3 0 0 1 0 5.8", "M18 14.5c2.3.6 3.5 2.4 3.5 5"],
  settings: ["M4 6h16M4 12h16M4 18h16", "M9 4v4", "M15 10v4", "M9 16v4"],
  help: ["M9 9a3 3 0 1 1 4.5 2.6c-1 .6-1.5 1.2-1.5 2.4", "M12 18h.01"],
  person: ["M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z", "M4 21c0-7 16-7 16 0"],
  more: ["M5 12h.01M12 12h.01M19 12h.01"],
  right: ["M5 12h14", "m13 6 6 6-6 6"],
  import: ["M12 4v11", "m7 10 5 5 5-5", "M5 20h14"],
  stop: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z", "m5.7 5.7 12.6 12.6"],
  close: ["m6 6 12 12", "M18 6 6 18"],
  columns: ["M4 5h16v14H4z", "M10 5v14", "M15 5v14"],
  link: ["M9.5 14.5 14.5 9.5", "M10.5 6.5 12 5a4.2 4.2 0 0 1 6 6l-1.5 1.5", "M13.5 17.5 12 19a4.2 4.2 0 0 1-6-6l1.5-1.5"],
  calendar: ["M5 5.5h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-12a1 1 0 0 1 1-1Z", "M4 10h16", "M8 3.5v4", "M16 3.5v4"],
  up: ["M12 19V5", "m6 11 6-6 6 6"],
  down: ["M12 5v14", "m6 13 6 6 6-6"],
  sort: ["m8 9 4-4 4 4", "m8 15 4 4 4-4"],
  prev: ["m15 6-6 6 6 6"],
  first: ["m17 6-6 6 6 6", "M7 6v12"],
  last: ["m7 6 6 6-6 6", "M17 6v12"],
};

// icon draws one of a few line icons. It is decoration only: the text next
// to it says what it stands for.
export function icon(name, className = "icon") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [key, value] of [["viewBox", "0 0 24 24"], ["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "1.8"],
    ["stroke-linecap", "round"], ["stroke-linejoin", "round"], ["aria-hidden", "true"], ["focusable", "false"], ["class", className]]) {
    svg.setAttribute(key, value);
  }
  for (const d of icons[name] || []) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

// button makes a button that does not submit, with an optional icon before
// its text.
export function button(text, className = "", iconName = "") {
  const item = node("button", "", className);
  item.type = "button";
  if (iconName) item.append(icon(iconName));
  if (text) item.append(node("span", text));
  return item;
}

// switcher is a group of buttons of which one is pressed. select presses the
// button of an option and hands the option to show.
export function switcher(label, options, show, className) {
  const group = node("div", "", className);
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", label);
  const controls = options.map(option => {
    const control = button(option.label);
    if (option.name) control.setAttribute("aria-label", option.name);
    if (option.code) control.dataset.code = option.code;
    control.onclick = () => select(option);
    group.append(control);
    return control;
  });
  function select(option) {
    controls.forEach((control, index) => control.setAttribute("aria-pressed", String(options[index] === option)));
    show(option);
  }
  return { group, select };
}

// copyButton copies what read returns. Where the page may not write to the
// clipboard it selects the text of fallback, to be copied by hand.
export function copyButton(label, read, fallback) {
  const control = button(label, "small ghost copy", "copy");
  const text = control.querySelector("span");
  text.setAttribute("aria-live", "polite");
  let restore;
  control.onclick = async () => {
    clearTimeout(restore);
    try {
      await navigator.clipboard.writeText(read());
      text.textContent = "已复制";
    } catch {
      const range = document.createRange();
      range.selectNodeContents(fallback);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      text.textContent = "已选中，可手动复制";
    }
    restore = setTimeout(() => { text.textContent = label; }, 2000);
  };
  return control;
}

// facts lists label and value pairs. A value may be text or a node.
export function facts(fields, className = "facts") {
  const items = node("dl", "", className);
  for (const [label, value] of fields) {
    const pair = node("div");
    const description = node("dd");
    description.append(value ?? "—");
    pair.append(node("dt", label), description);
    items.append(pair);
  }
  return items;
}

// card is a titled box of the page. Its heading names the section for
// assistive technology too.
export function card(title, { level = "h3", iconName = "", className = "", actions = [] } = {}) {
  const box = node("section", "", "card" + (className ? " " + className : ""));
  const head = node("div", "", "card-head");
  const heading = node(level, "", "card-title");
  if (iconName) heading.append(icon(iconName));
  heading.append(node("span", title));
  head.append(heading, ...actions);
  box.append(head);
  return box;
}

export const empty = text => node("p", text, "empty");

export const loading = text => node("p", text, "loading");

// Why the importer refused a source bundle (source_fault of
// CONTRACT_SOURCE_INVALID): what is wrong and what to do.
const sourceFaultWords = {
  entrypoint_missing: ["选作入口的文件不在上传的文件里", "重新选择入口文件，连同它一起导入"],
  invalid_file_path: ["有文件名或路径不能用", "文件名以 .yaml、.yml 或 .json 结尾，只用常见字符，路径不超过 200 个字符"],
  invalid_file_count: ["文件个数不对", "一次导入 1 到 16 个文件"],
  duplicate_file_path: ["有两个文件的路径相同", "给其中一个改名，或只导入一份"],
  bundle_too_large: ["这些文件合起来超过 1 MB", "删掉用不到的内容，或拆成几个 API"],
  not_utf8: ["文件不是 UTF-8 文本", "用 UTF-8 编码重新保存"],
  invalid_json: ["文件不是有效的 JSON", "按 JSON 语法改正后重新导入"],
  invalid_yaml: ["读不出这个 YAML 或 JSON 文件，也可能它是空的", "检查缩进、引号和冒号"],
  multiple_documents: ["一个文件里有多份 YAML 文档", "只保留一份，去掉分隔线 ---"],
  nesting_too_deep: ["内容嵌套超过 64 层", "把深层结构拆成组件，用 $ref 引用"],
  too_many_nodes: ["所有文件里的元素超过 262144 个", "删掉用不到的内容，或拆成几个 API"],
  yaml_alias: ["用了 YAML 别名（*名称）", "把被引用的内容直接写在这里，或改用 $ref"],
  unsupported_yaml_tag: ["用了 JSON 没有的 YAML 类型标记（如 !!binary 或合并键 <<）", "改成普通的文字、数字、列表或对象"],
  non_string_key: ["有的键不是文字（例如没加引号的 200:）", "给键加上引号，如 '200':"],
  duplicate_key: ["同一个对象里有重复的键", "删掉或合并其中一个"],
  reference_base_unsupported: ["这个文件里有 $id 或 $anchor（或 $dynamicRef 一类的关键字），导入不支持", "在要上传的那份副本里删掉这一行，引用一律写成 $ref 加路径"],
  both_openapi_and_asyncapi: ["入口文件同时声明了 openapi 和 asyncapi", "只保留和这个 API 类型相符的一个"],
  spec_version_missing: ["入口文件没有声明 openapi 或 asyncapi 版本", "在文件开头写上版本，例如 openapi: 3.1.0"],
  info_incomplete: ["缺少 info.title 或 info.version，或它们不是非空文字", "在 info 里补上标题和版本"],
  invalid_reference: ["$ref 不是非空文字，或超过 1024 字节", "改成指向本次导入内容的引用"],
  too_many_references: ["$ref 超过 16384 处", "减少引用，或拆成几个 API"],
  external_reference: ["$ref 指向了导入内容以外（网址、绝对路径、查询串或上级目录）", "把被引用的文件一起导入，用相对路径引用"],
  reference_file_missing: ["这一行 $ref 引用的文件没有一起上传", "把它引用的那个文件一起上传，或直接选择包含它们的整个文件夹"],
  invalid_reference_pointer: ["$ref 里 # 后面的部分写法不对", "写成 #/components/schemas/名称 这样的路径"],
  reference_unresolved: ["$ref 指向的内容在那个文件里不存在", "核对 # 后面的路径和名称"],
  reference_cycle: ["引用绕成了没有尽头的循环", "让这一圈经过某个字段、数组元素或映射值（树形结构就是这样），或者断开其中一处引用"],
  reference_too_deep: ["一串引用超过 16 层", "让引用直接指向最终的定义"],
};

// describeSourceFault says where in the bundle the fault is, as far as the
// server knows: never anything from inside the file.
export function describeSourceFault({ code, file, line, pointer }) {
  const [wrong, todo] = Object.hasOwn(sourceFaultWords, code) ? sourceFaultWords[code]
    : ["有一处不符合导入要求", "核对入口版本（OpenAPI 3.1 或 AsyncAPI 3.1.0）和引用写法后重新导入"];
  const where = [file, line ? "第 " + line + " 行" : pointer ? "位置 " + pointer : ""].filter(Boolean).join(" ");
  return "没法导入：" + (where ? where + "，" : "") + wrong + "。" + todo + "。";
}

// Where each refusal is explained: a help article and a section of it. It is
// the only such table; the codes with no place say all there is in their own
// sentence. testdata/help_test.mjs holds every code to one or the other.
export const helpFor = {};
const explain = (ref, codes) => codes.split(" ").forEach(code => { helpFor[code] = ref; });
explain("publish-failed/check", "RELEASE_BLOCKED WAIVER_REQUIRED WAIVER_FORBIDDEN RELEASE_CHECK_INCOMPLETE POLICY_STALE " +
  "CHECK_RUN_NOT_FOUND rule");
explain("publish-failed/import", "CONTRACT_SOURCE_INVALID REQUEST_TOO_LARGE UNSUPPORTED_SPEC_VERSION API_ASSET_KIND_UNSUPPORTED");
explain("publish-failed/version", "RELEASE_VERSION_CONFLICT PUBLISH_REASON_REQUIRED COMPATIBILITY_BASELINE_MISMATCH " +
  "COMPATIBILITY_BASELINE_AMBIGUOUS PRECONDITION_FAILED PRECONDITION_REQUIRED IDEMPOTENCY_CONFLICT RELEASE_ALREADY_ACTIVE");
explain("publish-failed/refused", "INGRESS_CLOSES_HANDWRITTEN_ROUTES INGRESS_ROUTES_REFUSED ROUTE_NOT_IN_RELEASE " +
  "INGRESS_BACKEND_NOT_FOUND gateway");
explain("publish-failed/paused", "GATEWAY_TARGET_PAUSED paused");
explain("publish-failed/undecided", "undecided");
explain("publish-failed/queued", "queued");
explain("publish-new", "start");
explain("page-settings/ingress", "INGRESS_ASSET_BOUND INGRESS_BACKEND_BOUND INGRESS_BINDING_IN_USE INGRESS_ASSET_NOT_BOUND " +
  "INGRESS_NOT_AVAILABLE");
explain("page-settings/audiences", "AUDIENCE_CONFIG_NOT_FOUND PUBLICATION_TARGET_NOT_FOUND PUBLICATION_TARGET_UNAVAILABLE");
explain("access/mine", "FORBIDDEN PRODUCT_NOT_ACTIVE ASSET_RESPONSIBLE_NOT_MEMBER");
explain("emergency/clear", "ACCESS_BLOCK_EXISTS ACCESS_BLOCK_CLEARED WITHDRAW_BEFORE_CLEARING PUBLICATION_BLOCKED " +
  "RELEASE_ACCESS_BLOCKED");
explain("retire/offline", "ASSET_IN_EFFECT ASSET_RETIRED ASSET_DELIVERY_PENDING ASSET_LIFECYCLE_TRANSITION");
explain("retire/delete", "ASSET_HAS_REVISIONS ASSET_REFERENCED");
explain("retire/deprecate", "ASSET_REPLACEMENT_INVALID ASSET_SUNSET_PAST");
explain("publish-carrier", "ASSET_ORIGIN_MISMATCH GATEWAY_WITHDRAW_UNAVAILABLE GATEWAY_ROUTE_REMOVAL_UNAVAILABLE");
explain("debug/errors", "DEBUG_TARGET_UNKNOWN DEBUG_OPERATION_UNKNOWN DEBUG_REQUEST_INVALID DEBUG_TARGET_UNREACHABLE " +
  "DEBUG_TARGET_TIMEOUT DEBUG_BUSY");
explain("consumers/steps", "ACCESS_GRANT_EXISTS ACCESS_GRANT_STATE ACKNOWLEDGEMENT_NOT_EXPECTED");
explain("start/trouble", "INTERNAL_ERROR IDENTITY_PROVIDER_UNAVAILABLE CREDENTIALS_MISSING TOKEN_INVALID FABRIC_UNAVAILABLE");

export const noHelp = new Set(("GATEWAY_KEY_TAKEN API_ASSET_KEY_TAKEN PRODUCT_KEY_TAKEN WORKSPACE_KEY_TAKEN AUDIENCE_CONFIG_EXISTS " +
  "PRODUCT_NOT_FOUND WORKSPACE_NOT_FOUND API_ASSET_NOT_FOUND RELEASE_NOT_FOUND PUBLISHED_ARTIFACT_NOT_FOUND ACCESS_BLOCK_NOT_FOUND " +
  "NO_ACTIVE_RELEASE CONSUMER_NOT_FOUND ACCESS_GRANT_NOT_FOUND ANNOUNCEMENT_NOT_FOUND ANNOUNCEMENT_WITHDRAWN " +
  "CONSUMER_SECRET_REJECTED REASON_REQUIRED OWNER_ISSUER_NOT_TRUSTED ROUTE_NOT_FOUND METHOD_NOT_ALLOWED REQUEST_INVALID " +
  "REQUEST_UNPROCESSABLE UNSUPPORTED_MEDIA_TYPE PAGE_TOKEN_INVALID RELEASE_NOT_IN_SLOT_HISTORY " +
  "CONTRACT_REFERENCE_UNAVAILABLE").split(" "));

// howTo links a refusal or a state to where it is explained, or is null. The
// shell opens it beside the page, so that what is being filled in stays.
export function howTo(code, words = "怎么处理") {
  const ref = helpFor[code];
  if (!ref) return null;
  const link = node("a", words, "how-to");
  link.href = "#help/" + ref;
  link.dataset.help = ref;
  return link;
}

let indexed;
// helpIndex reads the list of articles once, when it is first asked for.
export function helpIndex() {
  indexed ||= fetch("/help/index.json").then(response => {
    if (!response.ok) throw new Error("帮助没有读到，请稍后再试。");
    return response.json();
  }).catch(error => {
    indexed = undefined;
    throw error;
  });
  return indexed;
}

export function describeError(status, code, trace) {
  const messages = {
    FORBIDDEN: "当前身份没有所需权限。",
    ASSET_ORIGIN_MISMATCH: "资产的来源与目标不符：外部提供方 API 只发布到内部门户和它的网关路由目标；接入口的只能是 IDP 自有的 HTTP API。",
    GATEWAY_KEY_TAKEN: "这个网关端点已经被另一个发布目标使用。",
    GATEWAY_TARGET_PAUSED: "网关发布已暂停，产品负责人核实代次并恢复后才能操作。",
    INGRESS_ASSET_BOUND: "这个 API 在这个环境已经接在一个网关入口上了。",
    INGRESS_BACKEND_BOUND: "新的摘录里少了正接着 API 的应用。请先解绑，或向网关负责人要包含它的摘录。",
    INGRESS_BACKEND_NOT_FOUND: "这个网关入口的摘录里没有这个应用。",
    INGRESS_BINDING_IN_USE: "这个 API 在这个入口上发布过，要先撤下、并等网关确认撤下以后才能改。",
    INGRESS_ASSET_NOT_BOUND: "这个 API 没有接在这个网关入口上。",
    INGRESS_CLOSES_HANDWRITTEN_ROUTES: "这次发布会关掉网关上手写的路由，要逐条同意。",
    INGRESS_ROUTES_REFUSED: "这份契约里有网关入口不接受的内容。",
    INGRESS_NOT_AVAILABLE: "服务端还不支持发布到网关入口。",
    GATEWAY_WITHDRAW_UNAVAILABLE: "网关不能撤回路由，网关路由目标只能恢复、重试或重新下发。",
    GATEWAY_ROUTE_REMOVAL_UNAVAILABLE: "网关不能撤回路由，路由表不能删行。",
    ROUTE_NOT_IN_RELEASE: "路由表里有一条路由不是这个版本的操作。",
    ASSET_IN_EFFECT: "还有地方在用它，全部撤下以后才能下线。",
    ASSET_RETIRED: "这个 API 已下线，不再接受导入、检查、发布和接入。要用先恢复它。",
    ASSET_HAS_REVISIONS: "这个 API 导入过契约，不能删除登记；可以下线。",
    ASSET_REFERENCED: "接入关系、公告、网关路由目标、访问阻断或别的 API 的“替代 API”指着它，不能删除登记。",
    ASSET_DELIVERY_PENDING: "网关还有路由正在下发，等下发结束再下线。",
    ASSET_LIFECYCLE_TRANSITION: "生命周期已经变了，不能这样改。请重新读取。",
    ASSET_RESPONSIBLE_NOT_MEMBER: "负责人须是这个工作区的成员。",
    ASSET_REPLACEMENT_INVALID: "替代 API 须是同一产品里另一个没下线、你能看到的 API。",
    ASSET_SUNSET_PAST: "计划下线日期不能早于今天。",
    API_ASSET_KEY_TAKEN: "此产品已有使用该资产键的 API 资产。",
    API_ASSET_KIND_UNSUPPORTED: "此类资产暂不支持导入契约。",
    CONTRACT_SOURCE_INVALID: "文件不符合导入要求：入口须为 OpenAPI 3.1（3.1.0–3.1.2），引用只能指向本次导入的文件，不能有远程引用、包外路径或没有尽头的循环引用。",
    REQUEST_TOO_LARGE: "导入内容超过大小上限。",
    POLICY_STALE: "该检查不是按现行策略和工具完成的，请重新运行检查。",
    RELEASE_BLOCKED: "检查中有不可豁免的规则失败或未知，不能生成版本。",
    WAIVER_REQUIRED: "请为每条失败或未知的可豁免规则填写豁免理由。",
    WAIVER_FORBIDDEN: "不可豁免的规则不能豁免。",
    RELEASE_CHECK_INCOMPLETE: "检查中有必需规则未执行，不能生成版本。",
    CHECK_RUN_NOT_FOUND: "这份草稿没有该检查记录。",
    RELEASE_VERSION_CONFLICT: "这个版本号已经用过了，换一个。",
    PUBLISH_REASON_REQUIRED: "这次发布要写明原因。",
    COMPATIBILITY_BASELINE_MISMATCH: "这里上次生效的是另一个版本。请以它依据的草稿为对比基线再检查一次，在那次检查上生成版本后再发布。",
    ACCESS_BLOCK_EXISTS: "此范围已有访问阻断。",
    ACCESS_BLOCK_CLEARED: "此阻断已解除，请刷新记录。",
    WITHDRAW_BEFORE_CLEARING: "请由发布人先撤下受此阻断影响的发布。",
    PUBLICATION_BLOCKED: "访问阻断覆盖此发布操作。",
    RELEASE_NOT_IN_SLOT_HISTORY: "这个版本没有在这里生效过，不能恢复。要让它生效，操作请选「发布」。",
    PRECONDITION_FAILED: "服务上的数据已变化，请刷新后重新提交。",
    PRECONDITION_REQUIRED: "更新前需要重新读取当前版本。",
    PRODUCT_KEY_TAKEN: "已有产品使用这个产品键，换一个。",
    WORKSPACE_KEY_TAKEN: "这个产品已有工作区使用这个工作区键，换一个。",
    AUDIENCE_CONFIG_EXISTS: "这个受众和环境已经添加过了。",
    AUDIENCE_CONFIG_NOT_FOUND: "没有这项受众配置，它可能已经停用。",
    PUBLICATION_TARGET_NOT_FOUND: "没有这个发布目标，或它的受众配置已经停用。",
    PUBLICATION_TARGET_UNAVAILABLE: "这个发布目标现在不能用：它的受众配置可能已经停用。",
    PRODUCT_NOT_FOUND: "产品不存在，或不在当前可见范围内。",
    WORKSPACE_NOT_FOUND: "工作区不存在，或不在当前可见范围内。",
    API_ASSET_NOT_FOUND: "这个 API 不存在，或不在当前可见范围内。",
    RELEASE_NOT_FOUND: "这个版本不存在，或不在当前可见范围内。",
    PUBLISHED_ARTIFACT_NOT_FOUND: "这里没有已发布的内容。",
    ACCESS_BLOCK_NOT_FOUND: "没有这条访问阻断，请刷新记录。",
    NO_ACTIVE_RELEASE: "这里现在没有生效的版本。",
    CONSUMER_NOT_FOUND: "这个使用方不存在，或不在当前可见范围内。",
    ACCESS_GRANT_NOT_FOUND: "这条接入不存在，或不在当前可见范围内。",
    ANNOUNCEMENT_NOT_FOUND: "这条公告不存在，或不在当前可见范围内。",
    ACCESS_GRANT_EXISTS: "这个使用方在这个环境已经有一条申请或接入，先处理完它。",
    ACCESS_GRANT_STATE: "这条接入的状态已经变了，刷新后再看。",
    ASSET_RETIRED: "这个 API 已下线，不接受新的接入。",
    ANNOUNCEMENT_WITHDRAWN: "这条公告已经撤回。",
    ACKNOWLEDGEMENT_NOT_EXPECTED: "这个使用方没有接入这个 API，不用确认。",
    CONSUMER_SECRET_REJECTED: "填的内容像密钥。这里只填客户端号一类的编号，密钥不要写进来。",
    REASON_REQUIRED: "请写明理由。",
    OWNER_ISSUER_NOT_TRUSTED: "负责人的账号不是本系统认得的登录来源。",
    ROUTE_NOT_FOUND: "服务不支持这项操作。",
    METHOD_NOT_ALLOWED: "服务不支持这项操作。",
    REQUEST_INVALID: "提交的内容不符合要求，核对各项的格式后重试。",
    REQUEST_UNPROCESSABLE: "提交的内容和现有数据对不上，刷新后核对再试。",
    UNSUPPORTED_MEDIA_TYPE: "提交的内容格式不受支持。",
    IDEMPOTENCY_CONFLICT: "同一次提交的内容前后不一致，请刷新页面后重新操作。",
    PAGE_TOKEN_INVALID: "列表翻页的位置已经失效，请刷新。",
    INTERNAL_ERROR: "服务内部出错，请稍后重试；仍然不行时把请求编号交给管理员。",
    IDENTITY_PROVIDER_UNAVAILABLE: "身份服务暂时不可用，请稍后重试。",
    CREDENTIALS_MISSING: "登录已失效或尚未登录。请从内部登录入口进入。",
    TOKEN_INVALID: "登录已失效或尚未登录。请从内部登录入口进入。",
    UNSUPPORTED_SPEC_VERSION: "契约版本不受支持：HTTP API 用 OpenAPI 3.1.0、3.1.1 或 3.1.2，事件 API 用 AsyncAPI 3.1.0，改好入口文件里的版本后重新导入。",
    RELEASE_ACCESS_BLOCKED: "这个版本的制品受到访问阻断。",
    RELEASE_ALREADY_ACTIVE: "这个版本已经生效，没有要提交的内容。",
    PRODUCT_NOT_ACTIVE: "产品已暂停，暂不接受新的操作。",
    FABRIC_UNAVAILABLE: "Fabric API 暂不可用，请稍后重试。",
    CONTRACT_REFERENCE_UNAVAILABLE: "字段暂时读不出来，可以在「原文」里看契约。",
    DEBUG_TARGET_UNKNOWN: "所选调试环境没有为此产品登记。",
    DEBUG_OPERATION_UNKNOWN: "这份契约没有这个接口，不能调试。",
    DEBUG_REQUEST_INVALID: "调试请求没有发出：路径参数须逐个填写，且不能带连接类或转发类请求头。",
    DEBUG_TARGET_UNREACHABLE: "连接不上所选调试环境。",
    DEBUG_TARGET_TIMEOUT: "所选调试环境没有在 20 秒内返回。",
    DEBUG_BUSY: "门户正在发送的调试请求已到上限，请稍后重试。",
  };
  let text = messages[code];
  if (!text && status === 401) text = "登录已失效或尚未登录。请从内部登录入口进入。";
  if (!text && status === 404) text = "资源不存在，或不在当前可见范围内。";
  return (text || "请求失败。") + (code ? " " + code : " HTTP " + status) +
    (trace ? " · 请求 " + trace : "");
}

// withStatus also returns the status and ETag for conditional updates.
export async function api(path, {
  signal, data, idempotencyKey, post = Boolean(data), method = post ? "POST" : "GET",
  ifMatch, withStatus = false, artifact = false,
} = {}) {
  const accept = artifact ? "application/octet-stream, application/problem+json" : "application/json";
  const options = { method, signal, headers: { Accept: accept }, cache: "no-store" };
  if (data) {
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(data);
  }
  if (idempotencyKey) options.headers["Idempotency-Key"] = idempotencyKey;
  if (ifMatch) options.headers["If-Match"] = ifMatch;
  const response = await fetch("/api" + path, options).catch(error => {
    if (signal?.aborted) throw error;
    throw new Error("请求中断，请重试。", { cause: error });
  });
  if (artifact && response.ok) {
    if (response.headers.get("Content-Type")?.split(";")[0] !== "application/octet-stream") {
      throw new Error("Fabric API 未返回制品文件。");
    }
    return response.blob();
  }
  if (response.status === 204) return withStatus ? { status: 204, body: null, etag: null } : null;
  const body = await response.json().catch(error => {
    if (signal?.aborted) throw error;
    return null;
  });
  if (!response.ok) {
    const fault = body?.source_fault;
    const error = new Error(fault
      ? describeSourceFault(fault) + " " + body.error_code + (body.trace_id ? " · 请求 " + body.trace_id : "")
      : describeError(response.status, body?.error_code, body?.trace_id));
    error.status = response.status;
    // For a page that says of a refusal more than this sentence does.
    error.code = body?.error_code;
    error.trace = body?.trace_id;
    error.checkRunID = body?.check_run_id;
    error.activeDestinations = body?.active_destinations;
    error.problems = body?.problems;
    error.problemCount = body?.problem_count;
    throw error;
  }
  if (!body) throw new Error("Fabric API 返回了无法读取的结果。");
  return withStatus ? { status: response.status, body, etag: response.headers.get("ETag") } : body;
}

export const segment = value => encodeURIComponent(value);
export const productPath = id => "/v1/products/" + segment(id);
export const workspacePath = (product, workspace) => productPath(product) + "/workspaces/" + segment(workspace);
export const assetPath = (product, asset) => productPath(product) + "/assets/" + segment(asset);
// slotRequest is the address of the slot of an asset on a destination.
export const slotRequest = (product, dest, asset) => productPath(product) +
  { GATEWAY_ROUTE: "/gateway-route-targets/", GATEWAY_INGRESS: "/ingress-targets/", PORTAL: "/publication-targets/" }[dest.kind] +
  segment(dest.target_id) + "/assets/" + segment(asset);
export const revisionPath = (product, asset, revision) => assetPath(product, asset) + "/revisions/" + segment(revision);
export const timestamp = fullTime;

// timeText is a time as a list says it, the whole of it in its title.
export function timeText(value, words = shortTime(value)) {
  const time = node("time", words);
  time.dateTime = new Date(value).toISOString();
  time.title = fullTime(value);
  return time;
}

export function fill(select, items, key, label, placeholder) {
  select.replaceChildren();
  if (placeholder) select.add(new Option(placeholder, "", true, true));
  for (const item of items) select.add(new Option(label(item), item[key]));
  select.disabled = items.length === 0;
}

export async function page(path, limit, token, signal) {
  const url = new URL(path, location.origin);
  url.searchParams.set("page_size", String(limit));
  if (token) url.searchParams.set("page_token", token);
  return api(url.pathname + url.search, { signal });
}

export async function list(path, signal) {
  const items = [];
  const seen = new Set();
  let token;
  do {
    const result = await page(path, 100, token, signal);
    items.push(...result.items);
    token = result.next_page_token;
    if (token && seen.has(token)) throw new Error("列表分页无法继续，请刷新后重试。");
    seen.add(token);
  } while (token);
  return items;
}

export function field(text, control, id) {
  const field = node("div", "", "field");
  const label = node("label", text);
  control.id = id;
  label.htmlFor = id;
  field.append(label, control);
  return field;
}

export function confirmChange(title, values, action, signal, guidance = "", { danger = false } = {}) {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const dialog = node("dialog", "", "operation-dialog");
    const heading = node("h2", title);
    heading.id = "operation-confirm-title";
    dialog.setAttribute("aria-labelledby", heading.id);
    dialog.append(heading);
    if (guidance) dialog.append(node("p", guidance, "notice"));
    dialog.append(facts(values, "facts compact"));
    const controls = node("form", "", "dialog-actions");
    controls.method = "dialog";
    const cancel = node("button", "取消", "secondary");
    cancel.value = "cancel";
    cancel.autofocus = true;
    const confirm = node("button", action, danger ? "primary danger" : "primary");
    confirm.value = "confirm";
    controls.append(cancel, confirm);
    dialog.append(controls);
    const abort = () => dialog.close();
    signal.addEventListener("abort", abort, { once: true });
    dialog.onclose = () => {
      signal.removeEventListener("abort", abort);
      dialog.remove();
      resolve(dialog.returnValue === "confirm" && !signal.aborted);
    };
    document.body.append(dialog);
    dialog.showModal();
  });
}
