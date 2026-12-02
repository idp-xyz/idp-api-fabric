import { api, badge, button, field, loading, methodTag, node, switcher } from "./workbench.js";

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
  const parts = [parameter.type, parameter.description];
  if (parameter.type?.startsWith("array")) parts.push("传多个值时，逐个添加同名参数");
  return parts.filter(Boolean).map(text => text.replace(/。$/, "")).join(" · ");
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
  box.append(node("h5", title), ...content);
  return box;
}

// pairRows edits the names and values of one part of a request. The
// parameters of the contract come first and are sent once ticked; rows of
// the reader's own follow them.
function pairRows({ kind, parameters, addLabel, changed }) {
  const box = node("div", "", "debug-rows");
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
    const entry = { enabled, name, value };
    row.append(enabled, name, value);
    if (parameter) {
      name.value = parameter.name;
      name.readOnly = true;
      enabled.checked = parameter.required;
      enabled.setAttribute("aria-label", "发送 " + parameter.name);
      name.setAttribute("aria-label", kind + "名称");
      value.setAttribute("aria-label", parameter.name + " 的值");
      value.placeholder = parameter.default != null ? "默认 " + shown(parameter.default) : parameter.required ? "必需" : "可选";
      row.append(node("span"), ...suggest(value, parameter), node("p", describe(parameter), "hint"));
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
  box.append(list, more);
  return {
    box,
    pairs: () => rows.filter(row => row.enabled.checked && row.name.value.trim())
      .map(row => ({ name: row.name.value.trim(), value: row.value.value })),
    // put sets the rows to the pairs given: a row is ticked and filled for
    // its pair, rows are added for pairs the contract has no parameter for,
    // and a pair whose value was withheld is left for the reader to fill.
    put(pairs) {
      const left = [...pairs];
      for (const row of rows) {
        const found = left.findIndex(pair => pair.name === row.name.value);
        const pair = found < 0 ? null : left.splice(found, 1)[0];
        row.enabled.checked = Boolean(pair) && !pair.withheld;
        row.value.value = pair ? pair.value : "";
      }
      for (const pair of left) {
        const row = add();
        row.name.value = pair.name;
        row.value.value = pair.value;
        row.enabled.checked = !pair.withheld;
      }
    },
  };
}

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

function answerView(answer, operation, target) {
  const view = node("div", "", "debug-answer");
  const bytes = decoded(answer.body_base64);
  const head = node("div", "", "debug-result-head");
  const status = node("span", answer.status_text || String(answer.status), "debug-status");
  status.dataset.class = String(answer.status)[0];
  head.append(status, node("span", "耗时 " + answer.duration_ms + " ms"),
    node("span", "大小 " + size(bytes.length) + (answer.truncated ? "（超过上限，只取了前一部分）" : "")),
    badge("LIVE", "真实调用 · " + target.label));
  const sent = node("p", "", "debug-sent");
  sent.append(methodTag(answer.method), node("code", answer.url));
  const declared = declaredResponse(operation, answer.status);
  const match = node("p", declared ? "契约声明了这个状态码" + (declared.description ? "：" + declared.description : "。") :
    "契约没有声明状态码 " + answer.status + "。", declared ? "hint" : "notice");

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
      if (type === "application/json" || type.endsWith("+json")) {
        try {
          text = JSON.stringify(JSON.parse(text), null, 2);
        } catch { /* shown as it was received */ }
      }
      const body = node("pre", text, "reference-code");
      body.tabIndex = 0;
      return body;
    } },
    { label: "Headers " + headers.length, show() {
      const list = node("dl", "", "debug-headers");
      for (const header of headers) list.append(node("dt", header.name), node("dd", header.value));
      return headers.length ? list : node("p", "响应没有头部。", "muted");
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
export function debugConsole({ operation, targets, path, session, signal, onSent, restore }) {
  const view = node("div", "", "debug");
  if (!targets.length) {
    view.append(node("p", "此产品还没有登记调试环境，门户暂不发送请求。门户运维在 IDP_FABRIC_PORTAL_DEBUG_TARGETS 中登记可调试的服务地址后，这里即可发送；在此之前可复制「文档」里的请求示例代码在本地调用。", "notice"));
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
  session.credentials ||= {};
  const credentials = (operation.credentials || []).map(credential => {
    const input = node("input");
    input.type = "password";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = credential.prefix ? "访问令牌" : "密钥";
    input.value = session.credentials[credential.header] || "";
    input.oninput = () => { session.credentials[credential.header] = input.value; };
    return { ...credential, input };
  });
  if (credentials.length || operation.other_credentials) {
    const box = node("div", "", "debug-credentials");
    for (const { header, prefix, input } of credentials) {
      box.append(field(header + (prefix ? "（" + prefix.trim() + "）" : ""), input, identifier("debug-credential")));
    }
    if (operation.other_credentials) {
      box.append(node("p", "契约还要求这里列不出的凭据，请按其安全方案在下方添加请求头或参数。", "hint"));
    }
    view.append(part("认证", box));
  }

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
      value.placeholder = "必需";
      value.setAttribute("aria-label", name + " 的值");
      value.oninput = preview;
      segments.set(name, value);
      row.append(node("span"), label, value, node("span"),
        ...suggest(value, parameter), node("p", describe(parameter), "hint"));
      list.append(row);
    }
    view.append(part("Path 参数", list));
  }

  const query = pairRows({ kind: "参数", parameters: located("query"), addLabel: "添加参数", changed: preview });
  view.append(part("Query 参数", query.box));
  // The portal sets these three from the credentials and the body.
  const reserved = ["accept", "content-type", "authorization"];
  const headers = pairRows({
    kind: "请求头", addLabel: "添加请求头", changed() {},
    parameters: located("header").filter(parameter => !reserved.includes(parameter.name.toLowerCase())),
  });
  view.append(part("Header 参数", headers.box));
  const cookies = located("cookie").length ?
    pairRows({ kind: "Cookie", parameters: located("cookie"), addLabel: "添加 Cookie", changed() {} }) : null;
  if (cookies) view.append(part("Cookie 参数", cookies.box));

  let body;
  const declared = operation.request_body;
  if (declared?.contents?.length) {
    const included = node("input");
    included.type = "checkbox";
    included.checked = declared.required || Boolean(declared.sample);
    const include = node("label", "", "inline-check");
    include.append(included, "发送请求体");
    const media = node("select");
    media.setAttribute("aria-label", "请求体格式");
    for (const content of declared.contents) media.add(new Option(content.media_type, content.media_type));
    if (declared.sample_media_type) media.value = declared.sample_media_type;
    const text = node("textarea", "", "debug-body");
    text.value = declared.sample || "";
    text.spellcheck = false;
    text.setAttribute("aria-label", "请求体");
    const note = node("span", "", "muted");
    note.setAttribute("role", "status");
    const format = button("格式化 JSON", "small ghost");
    format.onclick = () => {
      try {
        text.value = JSON.stringify(JSON.parse(text.value), null, 2);
        note.textContent = "";
      } catch {
        note.textContent = "不是有效的 JSON，未改动。";
      }
    };
    const tools = node("div", "", "debug-body-tools");
    tools.append(include, media, format, note);
    view.append(part("Body 参数", tools, text));
    body = { included, media, text };
  }

  const result = node("div", "", "debug-result");
  result.setAttribute("aria-live", "polite");
  view.append(result);

  function preview() {
    const target = targets.find(item => item.id === environment.value);
    const filled = operation.path.replace(/\{([^{}]*)\}/g, (match, name) => {
      const value = segments.get(name)?.value;
      return value ? encodeURIComponent(value) : match;
    });
    const pairs = query.pairs().map(pair => encodeURIComponent(pair.name) + "=" + encodeURIComponent(pair.value));
    address.textContent = target.url + filled + (pairs.length ? "?" + pairs.join("&") : "");
  }

  function call() {
    const sent = { target: environment.value, method: operation.method, path: operation.path, path_parameters: {}, query: query.pairs(), headers: [] };
    for (const [name, input] of segments) sent.path_parameters[name] = input.value;
    for (const { header, prefix, input } of credentials) {
      const value = input.value.trim();
      // A token pasted with its scheme is sent as it is.
      if (value) sent.headers.push({ name: header, value: prefix && !value.toLowerCase().startsWith(prefix.toLowerCase()) ? prefix + value : value });
    }
    let contentType = body?.media.value;
    for (const pair of headers.pairs()) {
      if (pair.name.toLowerCase() === "content-type") contentType = pair.value;
      else sent.headers.push(pair);
    }
    const cookie = cookies?.pairs().map(pair => pair.name + "=" + pair.value).join("; ");
    if (cookie) sent.headers.push({ name: "Cookie", value: cookie });
    if (body?.included.checked) {
      sent.body = body.text.value;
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
      body: body ? { included: body.included.checked, media: body.media.value, text: body.text.value } : null,
    };
  }

  if (restore) {
    const { form } = restore;
    if (targets.some(target => target.id === form.target)) environment.value = session.target = form.target;
    for (const [name, input] of segments) input.value = form.segments[name] || "";
    query.put(form.query);
    headers.put(form.headers);
    cookies?.put(form.cookies);
    if (body && form.body) {
      body.included.checked = form.body.included;
      if ([...body.media.options].some(option => option.value === form.body.media)) body.media.value = form.body.media;
      body.text.value = form.body.text;
    }
    result.replaceChildren(
      node("p", clock.format(restore.at) + " 发送的请求和它当时的结果。再次发送会重新调用所选环境。", "hint"),
      restore.answer ? answerView(restore.answer, operation, { label: restore.target }) : node("p", restore.failure, "notice error"));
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
        result.replaceChildren(node("p", "请先填写路径参数 " + name + "。", "notice error"));
        input.focus();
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
    const account = { at: new Date(), form: typed(), target: target.label };
    try {
      const answer = await api(path + "/debug-requests", { data: call(), signal: current });
      if (current.aborted) return;
      result.replaceChildren(answerView(answer, operation, target));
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
