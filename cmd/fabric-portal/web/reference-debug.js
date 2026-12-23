import { codeEditor } from "./code-editor.js";
import { addressRuns, valueKind } from "./code-model.js";
import { codeView, jsonMedia } from "./code-view.js";
import { typeRuns } from "./contract-model.js";
import { api, badge, button, field, loading, methodTag, node, switcher } from "./workbench.js";
import { gatewayResponse, reasonOf } from "./gateway-responses.js";

// The portal sends a debug request itself, to a service its operator listed
// for the product, and only for an operation of the revision on show. What is
// typed here stays in the page: credentials are neither stored nor logged,
// and what the console tells of a request it sent leaves them out.

export const clock = new Intl.DateTimeFormat("zh-CN", { timeStyle: "medium" });

// A row so named is taken to carry a secret, whatever the contract calls it.
const secret = /authorization|cookie|token|secret|passw|api[-_]?key|credential/i;

// discreet is the pairs without the values of those that carry a secret.
const discreet = pairs => pairs.map(pair => secret.test(pair.name) ? { name: pair.name, value: "", withheld: true } : pair);

function discreetAddress(address) {
  try {
    const url = new URL(address);
    const names = [...new Set(url.searchParams.keys())].filter(name => secret.test(name));
    for (const name of names) url.searchParams.set(name, "…");
    return names.length ? url.href : address;
  } catch {
    return address;
  }
}

let made = 0;
const identifier = prefix => prefix + "-" + ++made;
const shown = value => typeof value === "string" ? value : JSON.stringify(value);

function describe(parameter) {
  const parts = [parameter.description];
  if (parameter.type?.startsWith("array")) parts.push("传多个值时，逐个添加同名参数");
  const words = parts.filter(Boolean).map(text => text.replace(/。$/, "")).join(" · ");
  const hint = node("p", "", "hint");
  for (const [family, text] of typeRuns(parameter.type || "")) {
    const run = node("span", text, "debug-type");
    run.dataset.family = family;
    hint.append(run);
  }
  if (words) hint.append((parameter.type ? " · " : "") + words);
  return hint;
}

// spans are [kind, text] runs as they read on the page, outside a box of code.
const spans = runs => runs.map(([kind, text]) => kind ? node("span", text, "syn-" + kind) : text);

// tint colours a value by what it reads as.
const tint = input => input.dataset.kind = valueKind(input.value);

// named holds the name of a row, and says after it that its value is still
// missing where the contract requires one.
function named(input, required) {
  const cell = node("span", "", "debug-name");
  cell.append(input);
  if (required) cell.append(node("span", "必填", "debug-need"));
  return cell;
}

// suggest offers the values the contract allows, without holding to them.
function suggest(input, parameter) {
  if (!parameter.enum?.length) return [];
  const list = node("datalist");
  list.id = identifier("debug-values");
  for (const value of parameter.enum) list.append(new Option(value, value));
  input.setAttribute("list", list.id);
  return [list];
}

function part(title, ...content) {
  const box = node("section", "", "debug-part");
  box.append(node("h3", title), ...content);
  return box;
}

// pairRows edits the names and values of one part of a request. The
// parameters of the contract come first and are sent once ticked; rows of
// the reader's own follow them. As in Postman, the rows can also be edited
// as text: a line "name: value" each, a line begun with "//" kept but not
// sent, or a JSON object whose members are the pairs (an array a pair for
// each item, an object its JSON).
function pairRows({ kind, parameters, addLabel, changed }) {
  const box = node("div", "", "debug-rows");
  const head = node("div", "", "debug-row debug-row-head");
  head.setAttribute("aria-hidden", "true");
  head.append(node("span"), node("span", "名称"), node("span", "值"), node("span"));
  const list = node("div", "", "debug-row-list");
  const rows = [];
  function add(parameter) {
    const row = node("div", "", "debug-row");
    const enabled = node("input");
    enabled.type = "checkbox";
    const name = node("input");
    const value = node("input");
    for (const input of [name, value]) {
      input.autocomplete = "off";
      input.spellcheck = false;
    }
    value.className = "debug-value";
    const entry = { enabled, name, value, own: !parameter, element: row };
    row.append(enabled, named(name, parameter?.required), value);
    if (parameter) {
      name.value = parameter.name;
      name.readOnly = true;
      enabled.checked = parameter.required;
      enabled.setAttribute("aria-label", "发送 " + parameter.name);
      name.setAttribute("aria-label", kind + "名称");
      value.setAttribute("aria-label", parameter.name + " 的值");
      value.placeholder = parameter.default != null ? "默认 " + shown(parameter.default) : parameter.required ? "填写值" : "可选";
      if (parameter.required) value.setAttribute("aria-required", "true");
      row.append(node("span"), ...suggest(value, parameter), describe(parameter));
    } else {
      enabled.checked = true;
      enabled.setAttribute("aria-label", "发送此" + kind);
      name.setAttribute("aria-label", kind + "名称");
      value.setAttribute("aria-label", kind + "的值");
      name.placeholder = "名称";
      value.placeholder = "值";
      const remove = button("", "small ghost debug-remove", "close");
      remove.setAttribute("aria-label", "移除此" + kind);
      remove.onclick = () => {
        rows.splice(rows.indexOf(entry), 1);
        row.remove();
        changed();
      };
      row.append(remove);
    }
    value.oninput = () => {
      tint(value);
      if (value.value) enabled.checked = true;
      changed();
    };
    name.oninput = enabled.onchange = changed;
    rows.push(entry);
    list.append(row);
    return entry;
  }
  for (const parameter of parameters) add(parameter);

  const more = button(addLabel, "small ghost debug-add", "plus");
  more.onclick = () => add().name.focus();
  const bulk = button("批量编辑", "small ghost debug-bulk");
  const tools = node("div", "", "debug-row-tools");
  tools.append(more, bulk);
  const text = codeEditor({
    label: kind + "（批量编辑）",
    language: source => source.trimStart().startsWith("{") ? "json" : "http",
    placeholder: "每行一个，如 name: value；以 // 开头的行不发送。\n也可以粘贴一个 JSON 对象，如 {\"name\": \"value\"}。",
  });
  text.box.classList.add("debug-bulk-text");
  text.box.hidden = true;
  const note = node("p", "", "debug-bulk-note");
  note.setAttribute("role", "status");
  box.append(head, list, text.box, note, tools);
  let bulky = false;

  const listed = () => rows.filter(row => row.name.value.trim())
    .map(row => ({ name: row.name.value.trim(), value: row.value.value, enabled: row.enabled.checked }));

  function parse(source) {
    const trimmed = source.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("{")) {
      let object;
      try {
        object = JSON.parse(trimmed);
      } catch (error) {
        throw new Error("不是有效的 JSON：" + error.message);
      }
      if (!object || typeof object !== "object" || Array.isArray(object)) throw new Error("JSON 要是一个对象，每个成员是一个" + kind + "。");
      return Object.entries(object).flatMap(([name, value]) => (Array.isArray(value) ? value : [value]).map(item => ({
        name, enabled: true, value: item == null ? "" : typeof item === "object" ? JSON.stringify(item) : String(item),
      })));
    }
    return source.split("\n").map(line => line.trim()).filter(Boolean).map(line => {
      const enabled = !line.startsWith("//");
      const rest = enabled ? line : line.slice(2).trim();
      const at = rest.indexOf(":");
      return at < 0 ? { name: rest, value: "", enabled } : { name: rest.slice(0, at).trim(), value: rest.slice(at + 1).trim(), enabled };
    }).filter(entry => entry.name);
  }

  // set makes the rows hold the pairs given: a row of the contract is ticked
  // and filled for its pair, the reader's rows are replaced by the pairs the
  // contract has no parameter for, and a pair whose value was withheld is
  // left for the reader to fill.
  function set(pairs) {
    const left = [...pairs];
    for (const row of [...rows]) {
      if (row.own) {
        rows.splice(rows.indexOf(row), 1);
        row.element.remove();
        continue;
      }
      const found = left.findIndex(pair => pair.name === row.name.value);
      const pair = found < 0 ? null : left.splice(found, 1)[0];
      row.enabled.checked = Boolean(pair) && pair.enabled !== false && !pair.withheld;
      row.value.value = pair ? pair.value : "";
      tint(row.value);
    }
    for (const pair of left) {
      const row = add();
      row.name.value = pair.name;
      row.value.value = pair.value;
      tint(row.value);
      row.enabled.checked = pair.enabled !== false && !pair.withheld;
    }
  }

  function mode(edit) {
    bulky = edit;
    note.textContent = "";
    head.hidden = list.hidden = more.hidden = bulky;
    text.box.hidden = !bulky;
    bulk.querySelector("span").textContent = bulky ? "键值编辑" : "批量编辑";
    changed();
  }

  bulk.onclick = () => {
    if (!bulky) {
      text.value = listed().map(pair => (pair.enabled ? "" : "// ") + pair.name + ": " + pair.value).join("\n");
      mode(true);
      text.focus();
      return;
    }
    try {
      set(parse(text.value));
    } catch (error) {
      note.textContent = error.message;
      text.focus();
      return;
    }
    mode(false);
  };
  text.input.oninput = () => {
    note.textContent = "";
    changed();
  };

  const pairs = () => {
    try {
      return (bulky ? parse(text.value) : listed()).filter(pair => pair.enabled).map(({ name, value }) => ({ name, value }));
    } catch {
      return [];
    }
  };
  return {
    box,
    pairs,
    // problem says why the text of a bulk edit cannot be sent, if it cannot.
    problem() {
      if (!bulky) return "";
      try {
        parse(text.value);
        return "";
      } catch (error) {
        note.textContent = error.message;
        return kind + "：" + error.message;
      }
    },
    focus: () => (bulky ? text : more).focus(),
    put(given) {
      if (bulky) mode(false);
      set(given);
      changed();
    },
  };
}

// The body formats a contract may declare, as Postman names them.
const mediaNames = { "application/json": "JSON", "text/plain": "Text", "application/xml": "XML", "text/xml": "XML", "text/html": "HTML" };
const formMedia = "application/x-www-form-urlencoded";

function decoded(base64) {
  return Uint8Array.from(atob(base64 || ""), character => character.charCodeAt(0));
}

function size(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1024 / 1024).toFixed(2) + " MB";
}

function declaredResponse(operation, status) {
  const responses = operation.responses || [];
  const code = String(status);
  return responses.find(response => response.code === code) ||
    responses.find(response => response.code.toUpperCase() === code[0] + "XX") ||
    responses.find(response => response.code === "default");
}

// answerView shows an answer. For an external provider API, a status the
// egress gateway answers itself is explained, and a refusal of its
// authorization service is named by its reason. unsigned says the request
// carried no Authorization, which the gateway refuses before anything else.
function answerView(answer, operation, target, gateway, unsigned) {
  const view = node("div", "", "debug-answer");
  const bytes = decoded(answer.body_base64);
  const head = node("div", "", "debug-result-head");
  const status = node("span", answer.status_text || String(answer.status), "debug-status");
  status.dataset.class = String(answer.status)[0];
  head.append(status, node("span", "耗时 " + answer.duration_ms + " ms"),
    node("span", "大小 " + size(bytes.length) + (answer.truncated ? "（超过上限，只取了前一部分）" : "")),
    badge("LIVE", "真实调用 · " + target.label));
  const sent = node("p", "", "debug-sent");
  const address = node("code");
  address.append(...spans(addressRuns(answer.url, operation.path)));
  sent.append(methodTag(answer.method), address);
  const declared = declaredResponse(operation, answer.status);
  const fromGateway = gateway ? gatewayResponse(answer.status) : undefined;
  let reason = "";
  if (fromGateway) {
    try {
      reason = reasonOf(new TextDecoder().decode(bytes));
    } catch { /* not text */ }
  }
  const contract = declared ? "契约声明了这个状态码" + (declared.description ? "：" + declared.description + "。" : "。") : "";
  let said = fromGateway && answer.status === 401 && unsigned ?
    "这次请求没有带令牌，IDP 出站网关拒绝了它，请求没有到达提供方。在「认证」里填上调用方令牌再发送。" :
    reason ? contract + "IDP 出站网关的授权服务拒绝了这次调用（reason_code " + reason + "），请求没有到达提供方。" :
    declared ? contract + (fromGateway ? "IDP 出站网关也会返回这个状态码：" + fromGateway.meaning : "") :
    fromGateway ? "这是 IDP 出站网关会返回的状态码：" + fromGateway.meaning : "契约没有声明状态码 " + answer.status + "。";
  const match = node("p", said, declared || fromGateway ? "hint" : "notice");

  const content = node("div", "", "debug-content");
  const headers = answer.headers || [];
  const type = headers.find(header => header.name.toLowerCase() === "content-type")?.value.split(";")[0].trim().toLowerCase() || "";
  const parts = [
    { label: "Body", show() {
      if (!bytes.length) return node("p", "响应没有内容。", "muted");
      let text;
      try {
        text = new TextDecoder("utf-8", { fatal: !answer.truncated }).decode(bytes);
      } catch {
        return node("p", "响应是 " + (type || "未注明类型的") + " 二进制内容，这里不显示。", "muted");
      }
      const json = jsonMedia(type);
      if (json) {
        try {
          text = JSON.stringify(JSON.parse(text), null, 2);
        } catch { /* shown as it was received */ }
      }
      const body = codeView({ title: "响应正文", key: "answer" });
      body.show(text, json ? "json" : "");
      return body.box;
    } },
    { label: "Headers " + headers.length, show() {
      if (!headers.length) return node("p", "响应没有头部。", "muted");
      const list = codeView({ title: "响应头", key: "answer-headers" });
      list.box.classList.add("code-wrap");
      list.show(headers.map(header => header.name + ": " + header.value).join("\n"), "http");
      return list.box;
    } },
  ];
  const tabs = switcher("响应内容", parts, shownPart => content.replaceChildren(shownPart.show()), "reference-tabs");
  view.append(head, sent, match, tabs.group, content);
  tabs.select(parts[0]);
  return view;
}

// debugConsole builds a request for an operation and sends it. onSent hears
// of each request that was answered or refused: when, what was typed for it
// without its secrets, the environment, and the answer or why there is none.
// restore is such an account, shown again as it was typed and answered.
export function debugConsole({ operation, targets, path, session, signal, onSent, restore, gateway = false }) {
  const view = node("div", "", "debug");
  if (!targets.length) {
    view.append(node("p", "此产品还没有登记调试环境，门户暂不发送请求。门户运维在 IDP_FABRIC_PORTAL_DEBUG_TARGETS 中登记可调试的服务地址后，这里即可发送；在此之前可复制「字段和改动」里的请求示例在本地调用。", "notice"));
    return view;
  }

  const environment = node("select");
  for (const target of targets) environment.add(new Option(target.label, target.id));
  if (targets.some(target => target.id === session.target)) environment.value = session.target;
  const address = node("code");
  const route = node("div", "", "debug-url");
  route.append(methodTag(operation.method), address);
  const send = button("发送", "primary", "send");
  const cancel = button("取消");
  cancel.hidden = true;
  const bar = node("div", "", "debug-bar");
  bar.append(field("调试环境", environment, identifier("debug-environment")), route, send, cancel);
  view.append(bar, node("p", "真实调用：请求由门户服务端发往所选环境，会在那里真实执行。凭据只随本次请求发送，门户不保存。", "hint"));

  const located = location => (operation.parameters || []).filter(parameter => parameter.in === location);
  // The tab controls, once made; until then there is nothing to relabel.
  let controls = [];

  // The request is laid out in tabs, as Postman does: what the operation is
  // called with, who calls it, its headers and its body.
  const params = node("div", "", "debug-pane");
  const segments = new Map();
  const names = [...operation.path.matchAll(/\{([^{}]*)\}/g)].map(match => match[1]);
  if (names.length) {
    const list = node("div", "", "debug-row-list");
    for (const name of new Set(names)) {
      const parameter = located("path").find(item => item.name === name) || { name };
      const row = node("div", "", "debug-row");
      const label = node("input");
      label.value = name;
      label.readOnly = true;
      label.setAttribute("aria-label", "路径参数名称");
      const value = node("input");
      value.autocomplete = "off";
      value.spellcheck = false;
      value.setAttribute("aria-required", "true");
      value.placeholder = "填写值";
      value.className = "debug-value";
      value.setAttribute("aria-label", name + " 的值");
      value.oninput = () => {
        tint(value);
        preview();
      };
      segments.set(name, value);
      row.append(node("span"), named(label, true), value, node("span"),
        ...suggest(value, parameter), describe(parameter));
      list.append(row);
    }
    params.append(part("Path 参数", list));
  }
  const query = pairRows({ kind: "参数", parameters: located("query"), addLabel: "添加参数", changed: preview });
  params.append(part("Query 参数", query.box));

  const authorization = node("div", "", "debug-pane");
  session.credentials ||= {};
  const credentials = (operation.credentials || []).map(credential => {
    const input = node("input");
    input.type = "password";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = credential.prefix ? "访问令牌" : "密钥";
    input.value = session.credentials[credential.header] || "";
    input.oninput = () => {
      session.credentials[credential.header] = input.value;
      relabel();
    };
    return { ...credential, input };
  });
  if (credentials.length || operation.other_credentials) {
    const box = node("div", "", "debug-credentials");
    for (const { header, prefix, input } of credentials) {
      box.append(field(header + (prefix ? "（" + prefix.trim() + "）" : ""), input, identifier("debug-credential")));
    }
    if (operation.other_credentials) {
      box.append(node("p", "契约还要求这里列不出的凭据，请按其安全方案在「请求头」或「参数」中添加。", "hint"));
    }
    authorization.append(box, node("p", "令牌可以带或不带方案前缀粘贴。凭据只随本次请求发送，门户不保存，也不记入请求历史。", "hint"));
  } else {
    authorization.append(node("p", "契约没有为这个接口声明认证方式。", "muted"));
  }

  const headerPane = node("div", "", "debug-pane");
  // The portal sets these three from the credentials and the body.
  const reserved = ["accept", "content-type", "authorization"];
  const headers = pairRows({
    kind: "请求头", addLabel: "添加请求头", changed: relabel,
    parameters: located("header").filter(parameter => !reserved.includes(parameter.name.toLowerCase())),
  });
  headerPane.append(headers.box, node("p", "Authorization 在「认证」中填写，Content-Type 随请求体的格式；门户还会带上 User-Agent: idp-fabric-portal-debug。", "hint"));
  const cookies = located("cookie").length ?
    pairRows({ kind: "Cookie", parameters: located("cookie"), addLabel: "添加 Cookie", changed: relabel }) : null;

  const bodyPane = node("div", "", "debug-pane");
  let body;
  const declared = operation.request_body;
  if (declared?.contents?.length) {
    const medias = declared.contents.map(content => content.media_type);
    const raws = medias.filter(media => media !== formMedia);
    const choices = node("div", "", "debug-body-modes");
    choices.setAttribute("role", "radiogroup");
    choices.setAttribute("aria-label", "请求体格式");
    const group = identifier("debug-body-mode");
    const modes = {};
    for (const [value, label] of [["none", "无"], ...raws.length ? [["raw", "raw"]] : [], ...medias.includes(formMedia) ? [["form", "x-www-form-urlencoded"]] : []]) {
      const radio = node("input");
      radio.type = "radio";
      radio.name = group;
      radio.value = value;
      radio.onchange = () => choose(value);
      const choice = node("label");
      choice.append(radio, label);
      choices.append(choice);
      modes[value] = radio;
    }
    const media = node("select");
    media.setAttribute("aria-label", "raw 的格式");
    for (const value of raws) media.add(new Option(mediaNames[value] ? mediaNames[value] + " · " + value : value, value));
    const text = codeEditor({ label: "请求体", language: () => jsonMedia(media.value) ? "json" : /yaml/i.test(media.value) ? "yaml" : "" });
    text.box.classList.add("debug-body");
    const note = node("span", "", "debug-body-note");
    note.setAttribute("role", "status");
    const format = button("格式化", "small ghost");
    format.onclick = () => {
      try {
        text.value = JSON.stringify(JSON.parse(text.value), null, 2);
        check();
      } catch (error) {
        const line = text.fault(error.message);
        note.textContent = "不是有效的 JSON，未改动" + (line ? "（第 " + line + " 行）" : "") + "：" + error.message;
        note.dataset.state = "error";
      }
    };
    const tools = node("div", "", "debug-body-tools");
    tools.append(media, format, note);
    const raw = node("div", "", "debug-pane");
    raw.append(tools, text.box);
    const form = medias.includes(formMedia) ? pairRows({ kind: "字段", parameters: [], addLabel: "添加字段", changed: relabel }) : null;
    const none = node("p", "这次不发送请求体。", "muted");
    const shownMode = node("div", "", "debug-pane");
    bodyPane.append(choices, shownMode);
    if (declared.description) bodyPane.append(node("p", declared.description, "hint"));

    // check says whether a JSON body parses, as Postman marks it; a body
    // that does not is still sent, as it was typed.
    function check() {
      if (!jsonMedia(media.value) || !text.value.trim()) {
        text.fault("");
        note.textContent = "";
        return;
      }
      try {
        JSON.parse(text.value);
        text.fault("");
        note.textContent = "JSON 有效";
        note.dataset.state = "ok";
      } catch (error) {
        const line = text.fault(error.message);
        note.textContent = "JSON 有误" + (line ? "（第 " + line + " 行）" : "") + "：" + error.message;
        note.dataset.state = "error";
      }
    }
    function choose(value) {
      modes[value].checked = true;
      shownMode.replaceChildren(value === "raw" ? raw : value === "form" ? form.box : none);
      format.hidden = !jsonMedia(media.value);
      text.draw();
      check();
      relabel();
    }
    media.onchange = () => choose("raw");
    text.input.oninput = check;
    body = {
      mode: () => Object.keys(modes).find(value => modes[value].checked) || "none",
      choose, media, text, form,
    };
    // A body the contract requires, or one it gives a sample of, is filled in.
    const sample = declared.sample_media_type;
    if (sample === formMedia && form) {
      form.put([...new URLSearchParams(declared.sample || "")].map(([name, value]) => ({ name, value })));
      choose("form");
    } else {
      if (sample && raws.includes(sample)) media.value = sample;
      text.value = declared.sample || "";
      choose(declared.required || declared.sample ? (raws.length ? "raw" : "form") : "none");
    }
  } else {
    bodyPane.append(node("p", "契约没有为 " + operation.method + " " + operation.path + " 声明请求体（requestBody）。调试台只发送契约声明的内容，所以这个接口不能带请求体。" +
      "要调试带请求体的调用，先在契约里为它声明 requestBody，导入新草稿并生成版本。", "notice"));
  }

  const views = [
    { key: "params", label: "参数", content: params, count: () => [...segments.values()].filter(input => input.value).length + query.pairs().length },
    { key: "authorization", label: "认证", content: authorization, count: () => credentials.some(item => item.input.value.trim()) ? "已填" : credentials.length ? "未填" : "" },
    { key: "headers", label: "请求头", content: headerPane, count: () => headers.pairs().length },
    ...cookies ? [{ key: "cookies", label: "Cookie", content: cookies.box, count: () => cookies.pairs().length }] : [],
    { key: "body", label: "请求体", content: bodyPane, count: () => {
      if (!body) return "";
      const mode = body.mode();
      return mode === "raw" ? mediaNames[body.media.value] || body.media.value : mode === "form" ? "表单" : "";
    } },
  ];
  const pane = node("div", "", "debug-tab-content");
  session.debugTabs ||= {};
  const tabs = switcher("请求内容", views, view => {
    session.debugTabs[operation.method + " " + operation.path] = view.key;
    pane.replaceChildren(view.content);
  }, "reference-tabs debug-tabs");
  controls = [...tabs.group.children];
  function relabel() {
    if (!controls.length) return;
    views.forEach((view, index) => {
      const count = view.count();
      controls[index].querySelector("span").textContent = view.label + (count ? " · " + count : "");
    });
  }
  const asked = node("div", "", "debug-request");
  asked.append(tabs.group, pane);
  const tabOf = key => views.find(item => item.key === key);
  // The tab opened first is the one last used for this operation, or else
  // the one to fill: the path, then a body, then a missing token.
  relabel();
  tabs.select(tabOf(session.debugTabs[operation.method + " " + operation.path]) || (segments.size ? tabOf("params") :
    body ? tabOf("body") : credentials.length && !credentials.some(item => item.input.value) ? tabOf("authorization") : tabOf("params")));

  const result = node("div", "", "debug-result");
  result.setAttribute("aria-live", "polite");
  result.append(node("p", "发送后在这里看返回：状态码、耗时、响应头和响应体。", "debug-waiting"));
  const split = node("div", "", "debug-split");
  split.append(asked, result);
  view.append(split);

  function preview() {
    const target = targets.find(item => item.id === environment.value);
    const filled = operation.path.replace(/\{([^{}]*)\}/g, (match, name) => {
      const value = segments.get(name)?.value;
      return value ? encodeURIComponent(value) : match;
    });
    const pairs = query.pairs().map(pair => encodeURIComponent(pair.name) + "=" + encodeURIComponent(pair.value));
    address.replaceChildren(...spans(addressRuns(target.url + filled + (pairs.length ? "?" + pairs.join("&") : ""), operation.path)));
    relabel();
  }

  function call() {
    const sent = { target: environment.value, method: operation.method, path: operation.path, path_parameters: {}, query: query.pairs(), headers: [] };
    for (const [name, input] of segments) sent.path_parameters[name] = input.value;
    for (const { header, prefix, input } of credentials) {
      const value = input.value.trim();
      // A token pasted with its scheme is sent as it is.
      if (value) sent.headers.push({ name: header, value: prefix && !value.toLowerCase().startsWith(prefix.toLowerCase()) ? prefix + value : value });
    }
    const mode = body?.mode() || "none";
    let contentType = mode === "form" ? formMedia : body?.media.value;
    for (const pair of headers.pairs()) {
      if (pair.name.toLowerCase() === "content-type") contentType = pair.value;
      else sent.headers.push(pair);
    }
    const cookie = cookies?.pairs().map(pair => pair.name + "=" + pair.value).join("; ");
    if (cookie) sent.headers.push({ name: "Cookie", value: cookie });
    if (mode !== "none") {
      sent.body = mode === "form" ? new URLSearchParams(body.form.pairs().map(pair => [pair.name, pair.value])).toString() : body.text.value;
      sent.content_type = contentType;
    }
    return sent;
  }

  // typed is what was typed for the request, without what authenticates it:
  // the credentials, any cookie, and the value of a row named like a secret.
  function typed() {
    return {
      target: environment.value,
      segments: Object.fromEntries([...segments].map(([name, input]) => [name, input.value])),
      query: discreet(query.pairs()), headers: discreet(headers.pairs()),
      cookies: cookies ? cookies.pairs().map(pair => ({ name: pair.name, value: "", withheld: true })) : [],
      body: body ? { mode: body.mode(), media: body.media.value, text: body.text.value, form: body.form?.pairs() || [] } : null,
    };
  }

  if (restore) {
    const { form } = restore;
    if (targets.some(target => target.id === form.target)) environment.value = session.target = form.target;
    for (const [name, input] of segments) {
      input.value = form.segments[name] || "";
      tint(input);
    }
    query.put(form.query);
    headers.put(form.headers);
    cookies?.put(form.cookies);
    if (body && form.body) {
      if ([...body.media.options].some(option => option.value === form.body.media)) body.media.value = form.body.media;
      body.text.value = form.body.text;
      body.form?.put(form.body.form);
      const mode = form.body.mode || "none";
      body.choose(mode === "form" && !body.form || mode === "raw" && !body.media.options.length ? "none" : mode);
    }
    result.replaceChildren(
      node("p", clock.format(restore.at) + " 发送的请求和它当时的结果。再次发送会重新调用所选环境。", "hint"),
      restore.answer ? answerView(restore.answer, operation, { label: restore.target }, gateway, restore.unsigned) : node("p", restore.failure, "notice error"));
  }

  let request;
  environment.onchange = () => {
    session.target = environment.value;
    preview();
  };
  cancel.onclick = () => request?.abort();
  send.onclick = async () => {
    for (const [name, input] of segments) {
      if (!input.value) {
        tabs.select(tabOf("params"));
        result.replaceChildren(node("p", "请先填写路径参数 " + name + "。", "notice error"));
        input.focus();
        return;
      }
    }
    for (const [key, rows] of [["params", query], ["headers", headers], ["cookies", cookies], ["body", body?.form]]) {
      const problem = rows?.problem();
      if (problem) {
        tabs.select(tabOf(key));
        result.replaceChildren(node("p", problem, "notice error"));
        rows.focus();
        return;
      }
    }
    request = new AbortController();
    const current = AbortSignal.any([request.signal, signal]);
    const target = targets.find(item => item.id === environment.value);
    const pending = loading("正在发送到 " + target.label + "…");
    result.replaceChildren(pending);
    send.disabled = true;
    cancel.hidden = false;
    const data = call();
    const unsigned = !data.headers.some(header => header.name.toLowerCase() === "authorization");
    const account = { at: new Date(), form: typed(), target: target.label, unsigned };
    try {
      const answer = await api(path + "/debug-requests", { data, signal: current });
      if (current.aborted) return;
      result.replaceChildren(answerView(answer, operation, target, gateway, unsigned));
      onSent?.({ ...account, answer: { ...answer, url: discreetAddress(answer.url) } });
    } catch (error) {
      if (signal.aborted) return;
      if (request.signal.aborted) {
        result.replaceChildren(node("p", "已停止等待。请求可能已经到达所选环境。", "muted"));
        return;
      }
      result.replaceChildren(node("p", error.message, "notice error"));
      onSent?.({ ...account, failure: error.message });
    } finally {
      send.disabled = false;
      cancel.hidden = true;
    }
  };
  preview();
  return view;
}
