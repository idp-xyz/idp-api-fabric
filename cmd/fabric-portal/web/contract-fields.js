// The fields of one operation: what it takes and what it answers as readable
// tables, each field that differs from the other revision marked in words and
// colour, each half beside its examples, and then what the gateway may answer.
import { codeView, jsonMedia } from "./code-view.js";
import { limitParts, operationWords, typeRuns, valueFamily } from "./contract-model.js";
import { gatewayResponses } from "./gateway-responses.js";
import { button, copyButton, methodTag, node, switcher } from "./workbench.js";

const changeWords = { added: "新增", removed: "删除", changed: "修改" };
const tones = { added: "add", removed: "break", changed: "edit" };

function mark(change) {
  const tag = node("span", changeWords[change], "tag " + tones[change]);
  tag.dataset.change = change;
  return tag;
}

// The colour of a family of name, value or type; "mut" is the quiet one.
const tinted = (tag, family, text) => node(tag, text, !family ? "" : family === "mut" ? "mut" : "syn-" + family);

// pathNode is a path with its parameters coloured.
function pathNode(path) {
  const code = node("code", "", "path");
  code.append(...path.split(/(\{[^}]*\})/).filter(Boolean).map(part => part.startsWith("{") ? node("span", part, "syn-key") : part));
  return code;
}

// placeNodes colours where a change is: "GET /orders/{id} 的 200 返回".
export function placeNodes(words) {
  const found = words.match(/^(?:(GET|PUT|POST|DELETE|OPTIONS|HEAD|PATCH|TRACE) )?(\/\S*)(.*)$/s);
  if (!found) return [words];
  const [, method, path, rest] = found;
  return [...method ? [methodTag(method), " "] : [], pathNode(path), rest];
}

// described is a text of the contract, with what it sets in backticks as code.
// Nothing else of Markdown is read.
export function described(text, className = "") {
  const box = node("p", "", className);
  text.split(/`([^`\n]+)`/).forEach((part, i) => part && box.append(i % 2 ? node("code", part, "said") : part));
  return box;
}

// A limit as small labels: one for each value of an enumeration, after its name.
function limitTags(limit, type) {
  const { label, values, after } = limitParts(limit);
  if (!values.length) return [node("span", label)];
  const value = text => tinted("code", text === "…" ? "mut" : valueFamily(label, text, type), text);
  if (label.endsWith("枚举值")) {
    return [node("span", label, "limit-name mut"), ...values.map(text => {
      const tag = node("span");
      tag.append(value(text));
      return tag;
    })];
  }
  const tag = node("span");
  tag.append(label ? label + " " : "", value(values[0]), after ? " " + after : "");
  return [tag];
}

// tree shows the rows of one section, the fields of an object folded away
// below the first level unless one of them differs. The row of the key sought,
// where there is one, is opened to and marked.
function tree(rows, caption, sought) {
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
  for (let at = byKey.get(sought)?.parent; at && byKey.has(at); at = byKey.get(at).parent) open.add(at);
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
    if (row.key === sought) line.dataset.found = "";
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
    // "（整体）" and "one of #1" name no field.
    inner.append(node("code", row.name || "（整体）", !row.name || / of #\d+$/.test(row.name) ? "mut" : "syn-key"));
    if (row.change) inner.append(mark(row.change));
    name.append(inner);
    const type = node("td", "", "field-type");
    type.append(...typeRuns(row.type).map(([family, text]) => tinted("span", family, text)));
    type.dataset.label = "类型";
    const required = node("td");
    required.append(node("span", row.required === null ? "—" : row.required ? "必填" : "选填", row.required ? "syn-need" : "mut"));
    required.dataset.label = "必填";
    const about = node("td");
    about.dataset.label = "说明";
    if (row.description) about.append(described(row.description));
    if (row.limits.length) {
      const limits = node("p", "", "field-limits");
      limits.append(...row.limits.flatMap(limit => limitTags(limit, row.type)));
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

function sectionView(section, focus) {
  const box = node("section", "", "fields-section");
  if (section.change === "removed") box.dataset.change = "removed";
  const title = node("h4");
  title.append(node("span", section.title));
  if (section.media) title.append(node("code", section.media, "mut"));
  if (section.required !== undefined) title.append(node("span", section.required ? "必填" : "选填", "mut"));
  if (section.change === "added" || section.change === "removed") title.append(mark(section.change));
  box.append(title);
  if (section.description) box.append(described(section.description, "mut"));
  for (const note of section.notes || []) box.append(node("p", note, "field-was"));
  if (section.rows.length) {
    box.append(tree(section.rows, section.title + " " + (section.media || "") + " 的字段", focus?.section === section.id ? focus.key : undefined));
  }
  else if (section.side !== "request" || section.id.startsWith("body:")) {
    box.append(node("p", section.media ? "契约没有描述这部分内容的结构。" : "没有内容。", "mut"));
  }
  if (section.closing) box.append(node("p", section.closing, "mut"));
  return box;
}

const languages = { cURL: "shell", Go: "go", TypeScript: "typescript" };
const bodyTab = "请求体";
// The language last chosen, kept from one operation and API to the next.
let chosenLanguage = "cURL";

// exampleText is an example as it is shown: a text of a media type other than
// JSON as it stands, anything else as JSON.
function exampleText(value, media) {
  if (typeof value === "string" && !jsonMedia(media)) return [value, /yaml/i.test(media) ? "yaml" : ""];
  return [JSON.stringify(value, null, 2), "json"];
}

const removed = section => section.change === "removed" ? "（已删除）" : "";
const short = text => [...text].length > 24 ? [...text].slice(0, 23).join("") + "…" : text;

// requestCard shows the call in each language, and the examples of the body
// where the contract gives some. It is null where there is neither.
function requestCard(samples, bodies) {
  const many = bodies.length > 1;
  const examples = bodies.flatMap(section => (section.examples || []).map((example, index) => ({
    label: (example.name || "示例 " + (index + 1)) + (many ? " · " + section.media : "") + removed(section),
    text: exampleText(example.value, section.media),
  })));
  const options = samples.map(sample => ({ label: sample.language, sample }));
  if (examples.length) options.push({ label: bodyTab });
  if (!options.length) return null;
  let chosen = examples[0];
  let tab;
  const draw = () => {
    const body = !tab.sample;
    view.sub.hidden = !body || examples.length < 2;
    const [source, language] = body ? chosen.text : [tab.sample.code, languages[tab.label] || ""];
    view.show(source, language, { name: "请求示例，" + (body ? bodyTab + " " + chosen.label : tab.label) });
  };
  const tabs = switcher("示例语言", options, option => {
    tab = option;
    draw();
  }, "code-tabs");
  const view = codeView({ title: "请求示例", tag: "h4", controls: [tabs.group], key: "request" });
  [...tabs.group.children].forEach((control, index) => {
    control.dataset.f = "lang-" + options[index].label;
    control.addEventListener("click", () => { chosenLanguage = options[index].label; });
  });
  if (examples.length > 1) {
    const chips = switcher("请求体示例", examples, example => { chosen = example; }, "code-chips");
    [...chips.group.children].forEach((control, index) => {
      control.dataset.f = "body-" + index;
      control.addEventListener("click", draw);
    });
    view.sub.append(chips.group);
    chips.select(chosen);
  }
  tabs.select(options.find(option => option.label === chosenLanguage) || options[0]);
  return view.box;
}

// responseChoices is what the response card can show: each example of each
// status, else the sample the server built from the schema, else why nothing.
function responseChoices(responses, generated) {
  return responses.flatMap(section => {
    const several = responses.filter(item => item.code === section.code).length > 1;
    const choice = (name, more) => {
      const tail = (several ? " · " + section.media : "") + removed(section);
      const words = name || section.description;
      return {
        code: section.code, label: section.code + (words ? " – " + short(words) : "") + tail,
        full: section.code + (words ? " – " + words : "") + tail, ...more,
      };
    };
    if (section.examples?.length) {
      return section.examples.map(example => choice(example.name, { text: exampleText(example.value, section.media) }));
    }
    const sample = generated.get(section.id);
    if (sample) return [choice("", { text: [sample, "json"], remark: "契约没有给示例，这是按字段结构生成的，不是真实返回。" })];
    return [choice("", { none: section.media ? "契约没有给这个返回示例。" : "这个状态没有返回内容。" })];
  });
}

// responseCard shows one choice; picked hears of the one the reader takes.
function responseCard(choices, picked) {
  let control;
  if (choices.length > 1) {
    control = node("select", "", "code-select");
    control.setAttribute("aria-label", "响应示例");
    control.dataset.f = "response-example";
    for (const [index, choice] of choices.entries()) {
      const option = new Option(choice.label, index);
      option.title = choice.full;
      control.add(option);
    }
    control.onchange = () => {
      show(choices[control.value]);
      picked(choices[control.value].code);
    };
  } else {
    control = node("span", choices[0].label, "code-only");
    control.title = choices[0].full;
  }
  const view = codeView({ title: "响应示例", tag: "h4", controls: [control], key: "response" });
  let shown;
  function show(choice) {
    shown = choice;
    if (control.options) {
      control.value = choices.indexOf(choice);
      control.title = choice.full;
    }
    if (choice.none) view.none(choice.none);
    else view.show(...choice.text, { name: "响应示例 " + choice.full, remark: choice.remark });
  }
  return {
    box: view.box,
    // follow keeps what is shown where it is already of this status.
    follow(code) {
      if (shown?.code !== code) show(choices.find(choice => choice.code === code));
    },
  };
}

// exchange is one half of an operation: its fields and, beside or below them,
// its card of examples.
function exchange(title, fields, card) {
  const box = node("section", "", "exchange");
  const body = node("div", "", "exchange-body" + (card ? "" : " alone"));
  const list = node("div", "", "exchange-fields");
  list.append(...fields);
  body.append(list, ...card ? [card] : []);
  box.append(node("h3", title), body);
  return box;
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
    const number = node("code", item.code, "status-code");
    number.dataset.class = String(item.code)[0];
    code.append(number);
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
  if (contract.description) details.append(described(contract.description));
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
// diffOperation made of it; against names the other side; focus is the field
// of fieldsIn to show.
export function fieldsView({ entry, difference, contract, gateway, against, focus }) {
  const operation = entry.operation || entry.before;
  const box = node("div", "", "operation");
  const head = node("div", "", "operation-head");
  const title = node("h2", operation.summary || operation.path);
  const route = node("p", "", "operation-route");
  const path = pathNode(operation.path);
  route.append(methodTag(operation.method), path, copyButton("复制路径", () => operation.path, path));
  head.append(title, route);
  box.append(head);
  if (entry.tag === "remove") {
    box.append(node("p", "换过去会删掉这个接口。下面是“从这个版本”里的内容。", "notice error"));
  } else if (entry.tag && against) {
    box.append(node("p", "对比 " + against + "：这个接口" + operationWords[entry.tag] + "。", "mut"));
  }
  if (operation.description) box.append(described(operation.description));
  for (const note of difference.notes) box.append(node("p", note, "field-was"));

  const fields = [];
  const credentials = operation.credentials || [];
  if (credentials.length || operation.other_credentials) {
    const section = node("section", "", "fields-section");
    section.append(node("h4", "认证"));
    for (const credential of credentials) {
      const line = node("p");
      line.append(node("code", credential.header, "syn-key"), " 请求头，" + (credential.prefix ? credential.prefix.trim() + " 令牌" : "密钥") + "，",
        node("span", "必填", "syn-need"), "。");
      section.append(line);
    }
    if (operation.other_credentials) section.append(node("p", "契约还要求其他凭据，见契约原文的安全方案。", "mut"));
    fields.push(section);
  }

  const request = difference.sections.filter(section => section.side === "request");
  fields.push(...request.map(section => sectionView(section, focus)));
  if (!request.length && !credentials.length) fields.push(node("p", "这个接口不需要请求参数。", "mut"));
  box.append(exchange("请求", fields,
    requestCard(entry.operation?.samples || [], request.filter(section => section.id.startsWith("body:")))));

  const responses = difference.sections.filter(section => section.side === "response");
  if (responses.length) {
    // The samples the server built, under the ids of the sections they stand
    // for; a removed response has only the older revision to come from.
    const generated = new Map([entry.before, entry.operation].flatMap(side => side?.responses || [])
      .flatMap(response => (response.contents || []).map(content => ["response:" + response.code + ":" + content.media_type, content.sample])));
    const content = node("div", "", "exchange-statuses");
    const codes = [...new Set(responses.map(item => item.code))];
    const options = codes.map(code => {
      const change = responses.find(item => item.code === code && item.change)?.change;
      return { label: code + (change ? " · " + changeWords[change] : ""), name: "HTTP " + code + (change ? "，" + changeWords[change] : ""), code };
    });
    let chooser;
    // Where no status returns anything, the fields say so already.
    const card = responses.some(item => item.media) ? responseCard(responseChoices(responses, generated),
      code => chooser?.select(options.find(option => option.code === code))) : null;
    const draw = ({ code }) => {
      content.replaceChildren(...responses.filter(item => item.code === code)
        .map(item => sectionView({ ...item, title: "状态 " + code }, focus)));
      card?.follow(code);
    };
    const first = options.find(option => focus?.section.startsWith("response:" + option.code + ":")) ||
      options.find(option => /^2/.test(option.code)) || options[0];
    // With one status there is nothing to choose between.
    if (options.length === 1) {
      draw(first);
      box.append(exchange("返回", [content], card?.box));
    } else {
      chooser = switcher("响应状态", options, draw, "seg status-seg");
      [...chooser.group.children].forEach(control => {
        control.dataset.f = "status-" + control.dataset.code;
        control.dataset.class = control.dataset.code[0];
      });
      box.append(exchange("返回", [chooser.group, content], card?.box));
      chooser.select(first);
    }
  }
  if (gateway) box.append(gatewayView(operation.responses || []));
  if (contract) box.append(about(contract));
  return box;
}
