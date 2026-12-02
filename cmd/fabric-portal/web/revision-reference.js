import { button, copyButton, empty, methodTag, node, switcher } from "./workbench.js";
import { debugConsole } from "./reference-debug.js";
import { gatewayResponses } from "./gateway-responses.js";

const locations = [["path", "Path 参数"], ["query", "Query 参数"], ["header", "Header 参数"], ["cookie", "Cookie 参数"]];
const shown = value => typeof value === "string" ? value : JSON.stringify(value);

// signature is the line that names a parameter or a field: its name, its
// type and, where the contract says, whether it must be there.
function signature(name, type, required) {
  const line = node("div", "", "reference-signature");
  if (name) line.append(node("code", name, "reference-name"));
  if (type) line.append(node("span", type, "reference-type"));
  if (required != null) {
    const mark = node("span", required ? "必需" : "可选", "reference-required");
    mark.dataset.required = String(required);
    line.append(mark);
  }
  return line;
}

function group(title, ...content) {
  const box = node("div", "", "reference-group");
  const heading = node("h5");
  heading.append(...[title].flat());
  box.append(heading, ...content);
  return box;
}

// limitsView lists what narrows a value beyond its type.
function limitsView(limits) {
  const box = node("div", "", "reference-constraints");
  for (const limit of limits) box.append(node("span", limit));
  return box;
}

function parameterList(parameters) {
  const list = node("ul", "", "reference-params");
  for (const parameter of parameters) {
    const item = node("li", "", "reference-param");
    item.append(signature(parameter.name, parameter.type, parameter.required));
    if (parameter.description) item.append(node("p", parameter.description, "reference-description"));
    const limits = [];
    if (parameter.minimum != null) limits.push("≥ " + parameter.minimum);
    if (parameter.maximum != null) limits.push("≤ " + parameter.maximum);
    if (parameter.default != null) limits.push("默认值 " + shown(parameter.default));
    if (parameter.enum?.length) limits.push("枚举值 " + parameter.enum.join(" | "));
    if (limits.length) item.append(limitsView(limits));
    list.append(item);
  }
  return list;
}

// The reference words what a schema adds to its type in English, as the
// partner portal shows it. The sentences it is known to write are put here
// the way the limits of a parameter are; any other note is shown as written.
const noteShape = /^(?:Always (?<fixed>.*?)\.(?: |$))?(?:One of: (?<values>.*?)\.(?: |$))?(?<readOnly>Read-only\.(?: |$))?(?<writeOnly>Write-only\.(?: |$))?(?<deprecated>Deprecated\.)?$/;
const notes = {
  "Repeats an enclosing schema.": "与外层结构相同，不再展开。",
  "Nested fields are omitted; see the source bundle.": "更深一层的字段从略，见契约原文。",
  "Further fields are omitted; see the source bundle.": "其余字段从略，见契约原文。",
};

function noteView(note) {
  const parts = note.match(noteShape)?.groups;
  if (notes[note] || !parts) return node("p", notes[note] || note, "reference-note");
  const limits = [];
  if (parts.fixed != null) limits.push("固定值 " + parts.fixed);
  if (parts.values != null) limits.push("枚举值 " + parts.values.split(", ").join(" | "));
  if (parts.readOnly) limits.push("只读");
  if (parts.writeOnly) limits.push("只写");
  if (parts.deprecated) limits.push("已弃用");
  return limitsView(limits);
}

// The reference lists the fields of a schema in order, each with its depth.
// schemaTree nests them again, so that a reader can fold the fields of an
// object away.
function schemaTree(fields) {
  const tree = node("div", "", "schema");
  const top = [];
  const last = [];
  let closing = "";
  for (const field of fields) {
    if (!field.type) {
      closing = field.note || closing;
      continue;
    }
    const item = { field, children: [] };
    (last[field.depth - 1]?.children || top).push(item);
    last.length = field.depth;
    last[field.depth] = item;
  }
  const folds = [];
  function row({ field, children }) {
    const element = node("li", "", "schema-node");
    const line = node("div", "", "schema-row");
    const entry = node("div", "", "schema-entry");
    // "one of #1" names a choice, which is neither required nor optional.
    entry.append(signature(field.name, field.type, / of #\d+$/.test(field.name) ? null : field.required));
    if (field.description) entry.append(node("p", field.description, "reference-description"));
    if (field.note) entry.append(noteView(field.note));
    if (!children.length) {
      line.append(node("span", "", "schema-leaf"), entry);
      element.append(line);
      return element;
    }
    const nested = node("ul", "", "schema-children");
    for (const child of children) nested.append(row(child));
    const toggle = button("", "schema-toggle", "open");
    const fold = expanded => {
      toggle.setAttribute("aria-expanded", String(expanded));
      toggle.setAttribute("aria-label", (expanded ? "收起 " : "展开 ") + field.name + " 的字段");
      nested.hidden = !expanded;
    };
    toggle.onclick = () => fold(nested.hidden);
    fold(field.depth <= 1);
    folds.push(fold);
    line.append(toggle, entry);
    element.append(line, nested);
    return element;
  }

  // The schema itself has no name: its type heads the tree, its fields follow.
  const [root] = top;
  const rows = root && !root.field.name ? root.children : top;
  const list = node("ul", "", "schema-children");
  for (const item of rows) list.append(row(item));
  const head = node("div", "", "schema-head");
  if (root && !root.field.name) {
    const summary = node("div", "", "schema-entry");
    summary.append(signature("", root.field.type));
    if (root.field.description) summary.append(node("p", root.field.description, "reference-description"));
    if (root.field.note) summary.append(noteView(root.field.note));
    head.append(summary);
  }
  if (folds.length) {
    const all = button("全部展开", "small ghost");
    let expanded = false;
    all.onclick = () => {
      expanded = !expanded;
      for (const fold of folds) fold(expanded);
      all.querySelector("span").textContent = expanded ? "全部收起" : "全部展开";
    };
    head.append(all);
  }
  if (head.childElementCount) tree.append(head);
  if (rows.length) tree.append(list);
  if (closing) tree.append(noteView(closing));
  return tree;
}

function exampleView(example) {
  const box = node("div", "", "reference-example");
  const code = node("code", JSON.stringify(example.value, null, 2));
  const pre = node("pre", "", "reference-code");
  pre.tabIndex = 0;
  pre.append(code);
  const head = node("div", "", "reference-example-head");
  head.append(node("span", example.name || "示例"), copyButton("复制", () => code.textContent, code));
  box.append(head, pre);
  return box;
}

// mediaView shows the structure of a body beside its examples, when the
// contract gives both.
function mediaView(media) {
  const view = node("div", "", "reference-media");
  const fields = media.fields || [];
  const examples = media.examples || [];
  if (fields.length) {
    const structure = node("div", "", "reference-structure");
    structure.append(node("h5", "数据结构"), schemaTree(fields));
    view.append(structure);
  }
  if (examples.length) {
    const samples = node("div", "", "reference-examples");
    samples.append(node("h5", "示例"), ...examples.map(exampleView));
    view.append(samples);
  }
  if (fields.length && examples.length) view.dataset.columns = "2";
  if (!view.childElementCount) view.append(node("p", "契约没有描述这部分内容的结构。", "muted"));
  return view;
}

function requestView(operation) {
  const section = node("section", "", "reference-section");
  section.append(node("h4", "请求参数"));
  const credentials = operation.credentials || [];
  if (credentials.length || operation.other_credentials) {
    const list = node("ul", "", "reference-params");
    for (const credential of credentials) {
      const item = node("li", "", "reference-param");
      item.append(signature(credential.header, credential.prefix ? credential.prefix.trim() + " 令牌" : "密钥", true),
        node("p", "按契约的安全方案，在请求头中携带。", "reference-description"));
      list.append(item);
    }
    const content = credentials.length ? [list] : [];
    if (operation.other_credentials) content.push(node("p", "契约还要求其他凭据，见契约原文的安全方案。", "reference-note"));
    section.append(group("认证", ...content));
  }
  for (const [location, title] of locations) {
    const parameters = (operation.parameters || []).filter(parameter => parameter.in === location);
    if (parameters.length) section.append(group(title, parameterList(parameters)));
  }
  const body = operation.request_body;
  if (body) {
    const mark = node("span", body.required ? "必需" : "可选", "reference-required");
    mark.dataset.required = String(body.required);
    const content = body.description ? [node("p", body.description, "reference-description")] : [];
    for (const media of body.contents || []) content.push(node("code", media.media_type, "reference-media-type"), mediaView(media));
    section.append(group(["Body 参数", mark], ...content));
  }
  if (section.childElementCount === 1) section.append(node("p", "此接口不需要请求参数。", "muted"));
  return section;
}

function samplesView(samples) {
  const section = node("section", "", "reference-section reference-samples");
  const code = node("code");
  const pre = node("pre", "", "reference-code");
  pre.tabIndex = 0;
  pre.append(code);
  const options = samples.map(sample => ({ label: sample.language, sample }));
  const languages = switcher("示例语言", options, option => { code.textContent = option.sample.code; }, "reference-pills");
  const head = node("div", "", "reference-section-head");
  head.append(node("h4", "请求示例代码"), languages.group, copyButton("复制代码", () => code.textContent, code));
  section.append(head, pre);
  languages.select(options[0]);
  return section;
}

// gatewayView lists what the egress gateway itself may answer a call to an
// external provider API: the contract of the provider declares none of it.
function gatewayView(responses) {
  const box = node("div", "", "reference-gateway");
  const declared = new Set(responses.map(response => response.code));
  const table = node("table", "", "data reference-gateway-codes");
  table.append(node("caption", "IDP 出站网关可能返回的状态码"), node("thead"), node("tbody"));
  const head = node("tr");
  for (const title of ["状态码", "什么时候", "请求到达提供方了吗"]) head.append(node("th", title));
  table.tHead.append(head);
  for (const item of gatewayResponses) {
    const row = node("tr");
    const code = node("td");
    code.append(node("code", item.code));
    row.append(code, node("td", item.meaning + (declared.has(item.code) ? "契约也声明了这个状态码，也可能是提供方返回的。" : "")), node("td", item.reached));
    table.tBodies[0].append(row);
  }
  const wrap = node("div", "", "table-wrap");
  wrap.append(table);
  box.append(node("h5", "经 IDP 出站网关调用时，还可能收到"), wrap, node("p",
    "这些状态码由网关返回，各外部提供方相同，所以不写在提供方契约里（ADR-0009）。网关授权服务的拒绝是 JSON，带 reason_code 写明原因；" +
    "提供方自己返回的状态码会原样转给调用方。", "hint"));
  return box;
}

function responsesView(responses, gateway) {
  const section = node("section", "", "reference-section");
  if (!responses.length) {
    section.append(node("h4", "返回响应"), gatewayView(responses));
    return section;
  }
  const content = node("div", "", "reference-response");
  const options = responses.map(response => ({ label: response.code, name: "HTTP " + response.code, code: response.code, response }));
  const codes = switcher("响应状态", options, ({ response }) => {
    content.replaceChildren();
    if (response.description) content.append(node("p", response.description, "reference-description"));
    const contents = response.contents || [];
    if (!contents.length) content.append(node("p", "此响应没有内容。", "muted"));
    for (const media of contents) {
      const meta = node("p", "", "reference-media-meta");
      meta.append(node("span", "HTTP 状态码 "), node("code", response.code), node("span", "内容格式 "), node("code", media.media_type));
      content.append(meta, mediaView(media));
    }
  }, "reference-tabs reference-codes");
  section.append(node("h4", "返回响应"), codes.group, content);
  if (gateway) section.append(gatewayView(responses));
  codes.select(options.find(option => /^2/.test(option.code)) || options[0]);
  return section;
}

function documentation(operation, gateway) {
  const pane = node("div", "", "reference-pane");
  if (operation.description) {
    const section = node("section", "", "reference-section");
    section.append(node("h4", "接口说明"), node("p", operation.description, "reference-description"));
    pane.append(section);
  }
  pane.append(requestView(operation));
  if (operation.samples?.length) pane.append(samplesView(operation.samples));
  if (operation.responses?.length || gateway) pane.append(responsesView(operation.responses || [], gateway));
  return pane;
}

// operationView shows one operation as documentation or as a debug console.
// The console is made when first opened and keeps what was typed while the
// reader looks at the documentation.
function operationView(operation, context) {
  const panel = node("article", "", "reference-operation");
  const head = node("header", "", "reference-operation-head");
  const route = node("div", "", "reference-route");
  const path = node("code", operation.path);
  route.append(methodTag(operation.method), path, copyButton("复制路径", () => operation.path, path));
  // Without a summary the route below already names the operation; the
  // heading is then left to assistive technology.
  const title = operation.summary
    ? node("h3", operation.summary)
    : node("h3", operation.method + " " + operation.path, "visually-hidden");
  head.append(title, route);
  const content = node("div", "", "reference-operation-content");
  const reading = documentation(operation, context.gateway);
  let debugging;
  const views = [
    { label: "文档", debug: false, show: () => reading },
    { label: "调试", debug: true, show: () => debugging ||= debugConsole({ operation, ...context }) },
  ];
  const tabs = switcher("接口视图", views, view => {
    context.session.debugging = view.debug;
    content.replaceChildren(view.show());
  }, "reference-tabs");
  panel.append(head, tabs.group, content);
  // A request of before is shown in the console that sent it.
  tabs.select(views[context.session.debugging || context.restore ? 1 : 0]);
  return panel;
}

// revisionReference renders the reference of the revision at path: what the
// contract says of itself, and one of its operations, the one named or else
// the first. show puts another of the contract's operations in its place;
// the page lists them to choose from. session carries the debug environment
// and credentials from one operation to the next; it lives no longer than
// the page. onSent hears of each debug request with the operation it was
// for, and restore, or the second argument of show, is such a request to
// show again in the operation's console.
export function revisionReference(contract, { path, signal, session, operation, onSent, restore, gateway = false }) {
  const element = node("div", "", "contract-reference");
  const overview = node("header", "", "reference-heading");
  const title = node("div", "", "reference-title");
  title.append(node("h3", contract.title), node("span", "OpenAPI " + contract.openapi, "reference-chip"),
    node("span", "契约版本 " + contract.version, "reference-chip"));
  overview.append(title);
  if (contract.description) overview.append(node("p", contract.description, "reference-description"));
  if (contract.servers?.length) {
    const servers = node("p", "", "reference-servers");
    servers.append(node("span", "契约声明的服务地址", "muted"));
    for (const server of contract.servers) {
      const item = node("span");
      item.append(node("code", server.url), server.description ? " " + server.description : "");
      servers.append(item);
    }
    overview.append(servers);
  }
  element.append(overview);

  const operations = contract.operations || [];
  if (!operations.length) {
    element.append(empty("这份契约没有定义接口。"));
    return { element, show() {} };
  }
  const detail = node("div", "", "reference-detail");
  let viewing;
  function show(chosen, past) {
    viewing?.abort();
    viewing = new AbortController();
    detail.replaceChildren(operationView(chosen, {
      path, session, gateway, targets: contract.debug_targets || [], signal: AbortSignal.any([viewing.signal, signal]),
      onSent: sent => onSent?.(chosen, sent), restore: past,
    }));
  }
  show(operations.includes(operation) ? operation : operations[0], restore);
  element.append(detail);
  return { element, show };
}
