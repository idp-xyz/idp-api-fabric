// The fields of one operation: what it takes and what it answers as readable
// tables, each field that differs from the other revision marked in words and
// colour, and beside them the examples, the request samples and what the
// gateway may answer.
import { operationWords } from "./contract-model.js";
import { gatewayResponses } from "./gateway-responses.js";
import { button, copyButton, node, switcher } from "./workbench.js";

const changeWords = { added: "新增", removed: "删除", changed: "修改" };
const tones = { added: "add", removed: "break", changed: "edit" };

function mark(change) {
  const tag = node("span", changeWords[change], "tag " + tones[change]);
  tag.dataset.change = change;
  return tag;
}

export function exampleView(example) {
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

// tree shows the rows of one section, the fields of an object folded away
// below the first level unless one of them differs.
function tree(rows, caption) {
  let list = rows;
  // The schema itself has no name; where it says nothing of its own, its fields
  // stand at the top.
  const root = rows[0];
  if (root?.key === "$" && rows.length > 1 && !root.change && !root.description && !root.limits.length && !root.note) {
    list = rows.slice(1).map(row => ({ ...row, depth: row.depth - 1, parent: row.parent === "$" ? "" : row.parent }));
  }
  const parents = new Set(list.map(row => row.parent).filter(Boolean));
  const open = new Set();
  const table = node("table", "", "fields");
  const head = node("tr");
  for (const title of ["字段", "类型", "必填", "说明和限制"]) {
    const cell = node("th", title);
    cell.scope = "col";
    head.append(cell);
  }
  const header = node("thead");
  header.append(head);
  const body = node("tbody");
  table.append(node("caption", caption, "visually-hidden"), header, body);
  const byKey = new Map(list.map(row => [row.key, row]));
  const changedBelow = new Set();
  for (const row of list) {
    if (!row.change) continue;
    for (let at = row.parent; at && byKey.has(at); at = byKey.get(at).parent) changedBelow.add(at);
  }
  for (const key of parents) {
    const row = byKey.get(key);
    if (row && (row.depth === 0 && list.filter(item => !item.parent).length === 1 || changedBelow.has(key))) open.add(key);
  }
  const elements = new Map();
  const toggles = new Map();
  function sync() {
    for (const row of list) {
      let visible = true;
      for (let at = row.parent; at && byKey.has(at); at = byKey.get(at).parent) visible &&= open.has(at);
      elements.get(row.key).hidden = !visible;
    }
    for (const [key, toggle] of toggles) {
      toggle.setAttribute("aria-expanded", String(open.has(key)));
    }
  }
  for (const row of list) {
    const line = node("tr");
    if (row.change) line.dataset.change = row.change;
    const name = node("th", "", "field-name depth-" + Math.min(row.depth, 7));
    name.scope = "row";
    const inner = node("span", "", "field-line");
    if (parents.has(row.key)) {
      const toggle = button("", "field-toggle", "open");
      toggle.setAttribute("aria-label", (row.name || "（整体）") + " 的字段");
      toggle.onclick = () => {
        if (!open.delete(row.key)) open.add(row.key);
        sync();
      };
      toggles.set(row.key, toggle);
      inner.append(toggle);
    } else inner.append(node("span", "", "field-leaf"));
    inner.append(node("code", row.name || "（整体）"));
    if (row.change) inner.append(mark(row.change));
    name.append(inner);
    const type = node("td", row.type);
    type.dataset.label = "类型";
    const required = node("td", row.required === null ? "—" : row.required ? "必填" : "选填");
    required.dataset.label = "必填";
    const about = node("td");
    about.dataset.label = "说明";
    if (row.description) about.append(node("p", row.description));
    if (row.limits.length) {
      const limits = node("p", "", "field-limits");
      limits.append(...row.limits.map(limit => node("span", limit)));
      about.append(limits);
    }
    if (row.note) about.append(node("p", row.note, "mut"));
    for (const item of row.differences || []) about.append(node("p", item.label + "：" + item.before + " → " + item.after, "field-was"));
    line.append(name, type, required, about);
    elements.set(row.key, line);
    body.append(line);
  }
  sync();
  const box = node("div", "", "fields-box");
  if (parents.size) {
    const all = button("全部展开", "small ghost");
    all.onclick = () => {
      const opening = open.size < parents.size;
      open.clear();
      if (opening) for (const key of parents) open.add(key);
      all.querySelector("span").textContent = opening ? "全部收起" : "全部展开";
      sync();
    };
    box.append(all);
  }
  box.append(table);
  return box;
}

function sectionView(section, { heading = true } = {}) {
  const box = node("section", "", "fields-section");
  if (section.change === "removed") box.dataset.change = "removed";
  if (heading) {
    const title = node("h3");
    title.append(node("span", section.title));
    if (section.media) title.append(node("code", section.media, "mut"));
    if (section.required !== undefined) title.append(node("span", section.required ? "必填" : "选填", "mut"));
    if (section.change === "added" || section.change === "removed") title.append(mark(section.change));
    box.append(title);
  }
  if (section.description) box.append(node("p", section.description, "mut"));
  for (const note of section.notes || []) box.append(node("p", note, "field-was"));
  if (section.rows.length) box.append(tree(section.rows, section.title + " " + (section.media || "") + " 的字段"));
  else if (section.side !== "request" || section.id.startsWith("body:")) {
    box.append(node("p", section.media ? "契约没有描述这部分内容的结构。" : "没有内容。", "mut"));
  }
  if (section.closing) box.append(node("p", section.closing, "mut"));
  if (section.examples?.length) {
    const examples = node("details", "", "examples");
    examples.append(node("summary", "示例 " + section.examples.length + " 个"), ...section.examples.map(exampleView));
    box.append(examples);
  }
  return box;
}

function samplesView(samples) {
  const section = node("section", "", "fields-section samples");
  const code = node("code");
  const pre = node("pre", "", "reference-code");
  pre.tabIndex = 0;
  pre.append(code);
  const options = samples.map(sample => ({ label: sample.language, sample }));
  const languages = switcher("示例语言", options, option => { code.textContent = option.sample.code; }, "seg");
  const head = node("div", "", "fields-head");
  head.append(node("h3", "请求示例代码"), languages.group, copyButton("复制代码", () => code.textContent, code));
  section.append(head, pre);
  languages.select(options[0]);
  return section;
}

// gatewayView lists what the egress gateway itself may answer a call to an
// external provider API: the contract of the provider declares none of it.
function gatewayView(responses) {
  const box = node("section", "", "fields-section");
  const declared = new Set(responses.map(response => response.code));
  const table = node("table", "", "fields gateway-codes");
  const head = node("tr");
  for (const title of ["状态码", "什么时候", "请求到达提供方了吗"]) {
    const cell = node("th", title);
    cell.scope = "col";
    head.append(cell);
  }
  const header = node("thead");
  header.append(head);
  const body = node("tbody");
  for (const item of gatewayResponses) {
    const row = node("tr");
    const code = node("th", "", "field-name depth-0");
    code.scope = "row";
    code.append(node("code", item.code));
    const when = node("td", item.meaning + (declared.has(item.code) ? "契约也声明了这个状态码，也可能是提供方返回的。" : ""));
    when.dataset.label = "什么时候";
    const reached = node("td", item.reached);
    reached.dataset.label = "到达提供方";
    row.append(code, when, reached);
    body.append(row);
  }
  table.append(node("caption", "IDP 出站网关可能返回的状态码", "visually-hidden"), header, body);
  box.append(node("h3", "经 IDP 出站网关调用时，还可能收到"), table, node("p",
    "这些状态码由网关返回，各外部提供方相同，所以不写在提供方契约里（ADR-0009）。网关授权服务的拒绝是 JSON，带 reason_code 写明原因；" +
    "提供方自己返回的状态码会原样转给调用方。", "hint"));
  return box;
}

function about(contract) {
  const details = node("details", "", "technical about");
  details.append(node("summary", "契约说明"), node("h3", contract.title),
    node("p", "OpenAPI " + contract.openapi + "，契约版本 " + contract.version, "mut"));
  if (contract.description) details.append(node("p", contract.description));
  if (contract.servers?.length) {
    details.append(node("p", "契约声明的服务地址", "mut"));
    for (const server of contract.servers) {
      const line = node("p");
      line.append(node("code", server.url), server.description ? " " + server.description : "");
      details.append(line);
    }
  }
  return details;
}

// fieldsView shows one operation of the list. difference is what
// diffOperation made of it; against names the other side.
export function fieldsView({ entry, difference, contract, gateway, against }) {
  const operation = entry.operation || entry.before;
  const box = node("div", "", "operation");
  const head = node("div", "", "operation-head");
  const title = node("h2", operation.summary || operation.path);
  const route = node("p", "", "operation-route");
  const path = node("code", operation.path);
  route.append(node("code", operation.method), path, copyButton("复制路径", () => operation.path, path));
  head.append(title, route);
  box.append(head);
  if (entry.tag === "remove") {
    box.append(node("p", "换过去会删掉这个接口。下面是“从这个版本”里的内容。", "notice error"));
  } else if (entry.tag && against) {
    box.append(node("p", "对比 " + against + "：这个接口" + operationWords[entry.tag] + "。", "mut"));
  }
  if (operation.description) box.append(node("p", operation.description));
  for (const note of difference.notes) box.append(node("p", note, "field-was"));

  const credentials = operation.credentials || [];
  if (credentials.length || operation.other_credentials) {
    const section = node("section", "", "fields-section");
    section.append(node("h3", "认证"));
    for (const credential of credentials) {
      const line = node("p");
      line.append(node("code", credential.header), " 请求头，" + (credential.prefix ? credential.prefix.trim() + " 令牌" : "密钥") + "，必填。");
      section.append(line);
    }
    if (operation.other_credentials) section.append(node("p", "契约还要求其他凭据，见契约原文的安全方案。", "mut"));
    box.append(section);
  }

  const request = difference.sections.filter(section => section.side === "request");
  box.append(...request.map(section => sectionView(section)));
  if (!request.length && !credentials.length) box.append(node("p", "这个接口不需要请求参数。", "mut"));

  const responses = difference.sections.filter(section => section.side === "response");
  if (responses.length) {
    const section = node("section", "", "fields-section responses");
    section.append(node("h3", "返回"));
    const content = node("div");
    const codes = [...new Set(responses.map(item => item.code))];
    const options = codes.map(code => {
      const change = responses.find(item => item.code === code && item.change)?.change;
      return { label: code + (change ? " · " + changeWords[change] : ""), name: "HTTP " + code + (change ? "，" + changeWords[change] : ""), code };
    });
    const draw = ({ code }) => {
      content.replaceChildren(...responses.filter(item => item.code === code).map(item => sectionView({ ...item, title: "状态 " + code })));
    };
    // With one status there is nothing to choose between.
    if (options.length === 1) {
      section.append(content);
      draw(options[0]);
    } else {
      const chooser = switcher("响应状态", options, draw, "seg");
      section.append(chooser.group, content);
      chooser.select(options.find(option => /^2/.test(option.code)) || options[0]);
    }
    box.append(section);
  }
  if (entry.operation && operation.samples?.length) box.append(samplesView(operation.samples));
  if (gateway) box.append(gatewayView(operation.responses || []));
  if (contract) box.append(about(contract));
  return box;
}
