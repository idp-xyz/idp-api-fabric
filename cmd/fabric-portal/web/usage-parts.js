// The forms about consumers, access and announcements, and how one of each is
// shown. Loaded when first asked for.
import { contactLine } from "./asset-info.js";
import { environmentName } from "./board-model.js";
import { personName } from "./person-model.js";
import { person } from "./person.js";
import { badge, button, copyButton, facts, field, list, node, assetPath, segment, timeText } from "./workbench.js";
import { usageChanged } from "./usage.js";
import {
  announcementText, gatekeeperSentence, grantActionWords, grantStatusWords, kindWords, lastWord, needsNote, provisioningText,
  publishesIn,
} from "./usage-model.js";

export const grantPath = grant => assetPath(grant.product_id, grant.api_asset_id) + "/access-grants/" + segment(grant.grant_id);
export const announcementPath = announcement =>
  assetPath(announcement.product_id, announcement.api_asset_id) + "/announcements/" + segment(announcement.announcement_id);
export const historyRoute = (productID, assetID, announcementID) =>
  "contract/" + productID + "/" + assetID + "/tab=history" + (announcementID ? "/item=n." + announcementID : "");

// The address of an announcement, to be pasted somewhere else.
export const announcementLink = (productID, assetID, announcementID) => location.origin + location.pathname + "#" +
  historyRoute(productID, assetID, announcementID).split("/").map(part => encodeURIComponent(part).replaceAll("%3D", "=")).join("/");

// --- cells -------------------------------------------------------------------

const states = { REQUESTED: "IN_REVIEW", APPROVED: "APPROVED", REJECTED: "REJECTED", WITHDRAWN: "WITHDRAWN", ENDED: "WITHDRAWN" };
export const grantBadge = status => badge(states[status], grantStatusWords[status]);

export function stacked(...items) {
  const box = node("span", "", "dt-stacked");
  box.append(...items.filter(Boolean));
  return box;
}

export function small(text) {
  return text ? node("small", text) : null;
}

export const ownerCell = consumer => stacked(person(consumer.owner), small(consumer.contact));

export const consumerCell = consumer => stacked(node("span", consumer.name),
  node("small", consumer.client_id || "未填客户端号", consumer.client_id ? "mono" : ""));

// The buttons of what may be done with one grant, as the server says it.
export function grantActions(context, grant) {
  const box = node("span", "", "row-actions");
  const make = (words, name, run, className = "") => {
    const control = button(words, "small " + className);
    control.setAttribute("aria-label", words + "：" + grant.consumer.name + "，" + grant.asset_name + "，" + environmentName(grant.environment));
    control.dataset.f = "grant-" + name + "-" + grant.grant_id;
    control.onclick = run;
    box.append(control);
  };
  for (const action of grant.actions) {
    make(grantActionWords[action], action, () => transitionPanel(context, grant, action), action === "APPROVE" ? "go" : "");
  }
  if (grant.status === "APPROVED") make("开通说明", "provision", () => provisionPanel(context, grant));
  return box;
}

export const grantWords = grant => [grant.recorded ? "登记的已有接入" : "", lastWord(grant)].filter(Boolean).join("。");

// --- forms -------------------------------------------------------------------

let next = 0;

// formPanel is a panel with one form. run does what was asked; what it throws
// is said above the button.
function formPanel(context, { title, subtitle = "", key, submit, danger = false, fields, run }) {
  const handle = context.openPanel({ title, subtitle, key: "usage:" + key });
  const form = node("form", "", "form");
  form.id = "usage-form-" + ++next;
  form.append(...fields.filter(Boolean));
  const fault = node("p", "", "field-error");
  fault.setAttribute("role", "alert");
  form.append(fault);
  const send = node("button", submit, danger ? "primary danger" : "primary");
  send.type = "submit";
  send.setAttribute("form", form.id);
  form.onsubmit = async event => {
    event.preventDefault();
    if (send.getAttribute("aria-disabled") === "true") return;
    fault.textContent = "";
    send.setAttribute("aria-disabled", "true");
    try {
      await run(handle);
    } catch (error) {
      if (handle.signal.aborted) return;
      fault.textContent = error.message;
      // What has changed on the server is read again behind the form.
      if (error.status === 409 || error.status === 412) usageChanged();
    } finally {
      send.removeAttribute("aria-disabled");
    }
  };
  handle.body.append(form);
  handle.foot.append(send);
  return { handle, form, send };
}

const input = ({ value = "", max, required = false, type = "text" } = {}) => {
  const control = node("input");
  control.type = type;
  control.value = value;
  control.required = required;
  if (max) control.maxLength = max;
  control.autocomplete = "off";
  return control;
};

const textarea = ({ value = "", max, rows = 3, required = false } = {}) => {
  const control = node("textarea");
  control.value = value;
  control.rows = rows;
  control.maxLength = max;
  control.required = required;
  return control;
};

function noted(box, text) {
  const note = node("p", text, "field-note");
  note.id = box.querySelector("[id]").id + "-note";
  box.querySelector("[id]").setAttribute("aria-describedby", note.id);
  box.append(note);
  return box;
}

function radios(legend, name, options, chosen) {
  const set = node("fieldset", "", "sec");
  set.append(node("legend", legend));
  const boxes = options.map(([value, words]) => {
    const box = node("input");
    box.type = "radio";
    box.name = name;
    box.value = value;
    box.checked = value === chosen;
    box.required = true;
    const label = node("label", "", "check-row");
    label.append(box, node("span", words));
    set.append(label);
    return box;
  });
  return { element: set, value: () => boxes.find(box => box.checked)?.value || "", boxes };
}

function consumerFields(consumer = {}, issuer) {
  const name = input({ value: consumer.name, max: 120, required: true });
  const client = input({ value: consumer.client_id, max: 128 });
  const contact = input({ value: consumer.contact, max: 200 });
  const description = textarea({ value: consumer.description, max: 1000 });
  const owner = input({ value: consumer.owner?.subject || "", max: 255 });
  const elements = [
    field("名称", name, "usage-consumer-name"),
    noted(field("Gatekeeper 客户端号（可以以后补）", client, "usage-consumer-client"), "只填编号。密钥、令牌不要写在这里。"),
    noted(field("联系方式", contact, "usage-consumer-contact"), "接口要改要停时找谁、怎么找，例如企业微信群名。"),
    field("说明", description, "usage-consumer-description"),
    noted(field("负责人账号", owner, "usage-consumer-owner"), "不填就是你自己。负责人和登记人都能修改、确认公告。"),
  ];
  return {
    elements,
    body: () => ({
      name: name.value.trim(), client_id: client.value.trim(), contact: contact.value.trim(), description: description.value.trim(),
      ...owner.value.trim() && { owner: { issuer: consumer.owner?.issuer || issuer, subject: owner.value.trim() } },
    }),
  };
}

// One key for one content: sending the same again does not make a second.
function keyed() {
  let last;
  return body => {
    const text = JSON.stringify(body);
    if (last?.text !== text) last = { text, key: crypto.randomUUID() };
    return last.key;
  };
}

export function consumerPanel(context, { consumer } = {}) {
  const fields = consumerFields(consumer, context.identity.principal.issuer);
  const key = keyed();
  formPanel(context, {
    title: consumer ? "修改使用方" : "登记使用方", subtitle: consumer?.name || "使用方是调用接口的一个应用或服务。", key: "consumer",
    submit: consumer ? "保存" : "登记", fields: fields.elements,
    async run(handle) {
      const body = fields.body();
      if (consumer) {
        await context.api("/v1/consumers/" + segment(consumer.consumer_id),
          { data: body, method: "PUT", ifMatch: "\"" + consumer.version + "\"", signal: handle.signal });
      } else await context.api("/v1/consumers", { data: body, idempotencyKey: key(body), signal: handle.signal });
      context.toast(consumer ? "已保存" : "已登记 " + body.name);
      context.closePanel();
      usageChanged();
    },
  });
}

// editConsumer reads a consumer as it is now and opens its form.
export async function editConsumer(context, consumerID) {
  try {
    consumerPanel(context, { consumer: await context.api("/v1/consumers/" + segment(consumerID), { signal: context.signal }) });
  } catch (error) {
    context.toast(error.message);
  }
}

// The APIs on the board, to choose one in a form; may says which.
async function apiChoice(context, id, may) {
  if (!context.board.state().some(ps => ps.read)) await context.board.refresh();
  const select = node("select");
  select.required = true;
  select.add(new Option("选一个 API", ""));
  const found = new Map();
  for (const ps of context.board.state()) {
    const group = node("optgroup");
    group.label = ps.product.display_name;
    for (const { asset } of ps.items) {
      const productID = ps.product.product_id;
      if (may && !may(context.caller(productID), asset.workspace_id)) continue;
      found.set(asset.api_asset_id, { ...asset, product_id: productID });
      group.append(new Option(asset.display_name, asset.api_asset_id));
    }
    if (group.children.length) select.append(group);
  }
  return { element: field("API", select, id), select, value: () => found.get(select.value) };
}

// requestPanel asks for access; with existing it records access already in
// use, which only who decides may do.
export async function requestPanel(context, { asset, existing = false, consumerID = "" } = {}) {
  let known;
  let choice;
  try {
    // Who records may also name the applications already using its products.
    const [mine, chosen, others] = await Promise.all([
      list("/v1/consumers", context.signal),
      asset ? null : apiChoice(context, "usage-request-api"),
      existing ? list("/v1/consumers?product_id=" + segment(asset.product_id), context.signal) : [],
    ]);
    choice = chosen;
    known = [...new Map([...mine, ...others].map(item => [item.consumer_id, item])).values()];
  } catch (error) {
    if (!context.signal.aborted) context.toast("没有读到使用方：" + error.message);
    return;
  }
  const select = node("select");
  for (const item of known) select.add(new Option(item.name + (item.client_id ? "（" + item.client_id + "）" : ""), item.consumer_id));
  select.add(new Option("登记新的使用方…", ""));
  if (consumerID) select.value = consumerID;
  const fresh = consumerFields({}, context.identity.principal.issuer);
  const box = node("fieldset", "", "sec");
  box.append(node("legend", "新的使用方"), ...fresh.elements);
  const toggle = () => {
    box.hidden = select.value !== "";
    box.disabled = select.value !== "";
  };
  select.onchange = toggle;
  toggle();
  const environment = radios("环境", "usage-environment", [["sandbox", "沙箱"], ["production", "生产"]], "sandbox");
  const purpose = textarea({ max: 500, required: true });
  const note = textarea({ max: 500, rows: 2 });
  const consumerKey = keyed();
  // Whom to ask about the API that was chosen.
  const who = node("div");
  const ask = () => {
    const target = asset || choice.value();
    who.replaceChildren(...[target && contactLine(target)].filter(Boolean));
  };
  if (choice) choice.select.onchange = ask;
  ask();
  formPanel(context, {
    title: existing ? "登记已经在用的" : "申请接入", subtitle: asset?.display_name || "", key: "request",
    submit: existing ? "登记" : "提交申请",
    fields: [
      choice?.element, field("使用方", select, "usage-request-consumer"), box, environment.element,
      field("用途", purpose, "usage-request-purpose"), existing && field("说明（可以不填）", note, "usage-request-note"),
      node("p", existing ? "登记后直接记为已同意。" : "提交后由这个 API 的维护者或产品负责人处理。", "hint"), who,
    ],
    async run(handle) {
      const target = asset || choice.value();
      let id = select.value;
      if (!id) {
        const body = fresh.body();
        const made = await context.api("/v1/consumers", { data: body, idempotencyKey: consumerKey(body), signal: handle.signal });
        id = made.consumer_id;
        // A second try asks with the application just registered.
        select.add(new Option(made.name, id), 0);
        select.value = id;
        toggle();
      }
      const grant = await context.api(assetPath(target.product_id, target.api_asset_id) + "/access-grants", {
        data: {
          consumer_id: id, environment: environment.value(), purpose: purpose.value.trim(),
          ...existing && { existing: true, ...note.value.trim() && { note: note.value.trim() } },
        },
        signal: handle.signal,
      });
      usageChanged();
      if (existing) provisionPanel(context, grant);
      else {
        context.closePanel();
        context.toast("已提交申请，等对方处理", "看我的接入", () => context.navigate("access"));
      }
    },
  });
}

export function transitionPanel(context, grant, action) {
  const required = needsNote(action);
  const note = textarea({ max: 500, required });
  const title = grantActionWords[action] + (action === "WITHDRAW" ? "申请" : action === "END" ? "接入" : "申请");
  formPanel(context, {
    title, subtitle: grant.asset_name + " · " + environmentName(grant.environment), key: "transition", submit: title,
    danger: action === "REJECT" || action === "END",
    fields: [
      facts([["使用方", grant.consumer.name], ["客户端号", grant.consumer.client_id || "未填"], ["负责人", person(grant.consumer.owner)],
        ["联系方式", grant.consumer.contact || "未填"], ["用途", grant.purpose]], "facts compact"),
      action !== "WITHDRAW" && field(required ? "理由" : "说明（可以不填）", note, "usage-note"),
      action === "END" && node("p", "结束只改 Fabric 里的记录。要停掉调用，还要请 Gatekeeper 管理员撤销开通。", "notice"),
    ],
    async run(handle) {
      const answer = await context.api(grantPath(grant) + "/transitions", {
        data: { action, ...note.value.trim() && { note: note.value.trim() } }, post: true,
        ifMatch: "\"" + grant.version + "\"", signal: handle.signal,
      });
      usageChanged();
      if (action === "APPROVE") return provisionPanel(context, answer);
      context.closePanel();
      context.toast("已" + grantActionWords[action]);
    },
  });
}

// What to do after Fabric agreed, with the words to send.
export function provisionPanel(context, grant) {
  const handle = context.openPanel({
    title: "还要在 Gatekeeper 开通", subtitle: grant.asset_name + " · " + environmentName(grant.environment), key: "usage:provision",
  });
  handle.body.append(node("p", gatekeeperSentence, "notice"));
  if (!grant.consumer.client_id) {
    const fill = button("补客户端号", "small");
    fill.onclick = () => editConsumer(context, grant.consumer.consumer_id);
    handle.body.append(node("p", "这个使用方还没填客户端号，先补上，再发给管理员。", "notice error"), fill);
  }
  const text = node("pre", provisioningText(grant), "paste");
  text.tabIndex = 0;
  handle.body.append(text, copyButton("复制文字", () => text.textContent, text));
}

// --- announcements -----------------------------------------------------------

export async function acknowledge(context, announcement, consumer) {
  try {
    await context.api(announcementPath(announcement) + "/acknowledgements", { data: { consumer_id: consumer.consumer_id }, signal: context.signal });
    context.toast("已确认：" + consumer.name);
  } catch (error) {
    context.toast("没有确认：" + error.message);
  }
  usageChanged();
}

export function acknowledgeButtons(context, announcement) {
  const box = node("span", "", "row-actions");
  for (const consumer of announcement.awaiting) {
    const words = announcement.awaiting.length > 1 ? "确认：" + consumer.name : "确认收到";
    const control = button(words, "small go", "tick");
    control.setAttribute("aria-label", words + "，公告「" + announcement.title + "」，使用方 " + consumer.name);
    control.dataset.f = "ack-" + announcement.announcement_id + "-" + consumer.consumer_id;
    control.onclick = () => acknowledge(context, announcement, consumer);
    box.append(control);
  }
  return box;
}

// A long text is folded after its first lines.
export function prose(text) {
  if (text.length <= 240 && text.split("\n").length <= 5) return node("p", text, "prose");
  const box = node("details", "", "prose-fold");
  const lead = text.split("\n").slice(0, 2).join(" ");
  box.append(node("summary", (lead.length > 90 ? lead.slice(0, 90) : lead) + "… 展开全文"), node("p", text, "prose"));
  return box;
}

export const kindTag = kind => node("span", kindWords[kind], "kind kind-" + kind.toLowerCase());

export const published = announcement => stacked(person(announcement.published_by), timeText(announcement.published_at));

export function withdrawPanel(context, announcement) {
  const reason = textarea({ max: 500, required: true });
  formPanel(context, {
    title: "撤回公告", subtitle: announcement.title, key: "withdraw", submit: "撤回公告", danger: true,
    fields: [field("撤回原因", reason, "usage-withdraw-reason"), node("p", "撤回后不能恢复，历史里仍然看得到。", "hint")],
    async run(handle) {
      await context.api(announcementPath(announcement) + "/withdrawal", { data: { reason: reason.value.trim() }, signal: handle.signal });
      context.closePanel();
      context.toast("公告已撤回");
      usageChanged();
    },
  });
}

export async function publishPanel(context, { asset, draft = {} } = {}) {
  const choice = asset ? null : await apiChoice(context, "usage-announce-api", publishesIn);
  const kind = radios("种类", "usage-kind", Object.entries(kindWords), draft.kind || "CHANGE");
  kind.element.classList.add("inline");
  const title = input({ value: draft.title, max: 120, required: true });
  const body = textarea({ value: draft.body, max: 4000, rows: 8, required: true });
  const effective = input({ type: "date", value: draft.effectiveOn });
  const preview = node("div", "", "preview");
  const draw = () => {
    const name = (asset || choice.value())?.display_name || "（还没选 API）";
    preview.textContent = announcementText({
      kind: kind.value() || "CHANGE", title: title.value.trim() || "（标题）", body: body.value.trim() || "（正文）", effective_on: effective.value,
    }, name, "");
  };
  const key = keyed();
  const { form } = formPanel(context, {
    title: "发公告", subtitle: asset?.display_name || "", key: "announce", submit: "发布公告",
    fields: [
      choice?.element, kind.element, field("标题", title, "usage-announce-title"),
      noted(field("正文", body, "usage-announce-body"), "纯文字。写清改什么、什么时候、要对方做什么。"),
      field("生效日期（可以不填）", effective, "usage-announce-date"),
      node("p", "预览", "preview-title"), preview,
      node("p", "发出后不能修改，写错了只能撤回重发。", "hint"),
    ],
    async run(handle) {
      const target = asset || choice.value();
      const data = {
        kind: kind.value(), title: title.value.trim(), body: body.value.trim(), ...effective.value && { effective_on: effective.value },
      };
      const made = await context.api(assetPath(target.product_id, target.api_asset_id) + "/announcements",
        { data, idempotencyKey: key([target.api_asset_id, data]), signal: handle.signal });
      usageChanged();
      publishedPanel(context, made, target);
    },
  });
  form.addEventListener("input", draw);
  draw();
}

// After publishing: the words to paste, and whom it concerns.
function publishedPanel(context, announcement, asset) {
  const handle = context.openPanel({ title: "公告已发布", subtitle: announcement.title, key: "usage:published" });
  const link = announcementLink(announcement.product_id, announcement.api_asset_id, announcement.announcement_id);
  const text = node("pre", announcementText(announcement, asset.display_name, link), "paste");
  text.tabIndex = 0;
  const who = node("div", "", "sec");
  who.append(node("p", "正在读取使用方…", "loading"));
  const see = button("在更新记录里看", "small");
  see.onclick = () => context.navigate(historyRoute(announcement.product_id, announcement.api_asset_id, announcement.announcement_id));
  handle.body.append(text, copyButton("复制文字", () => text.textContent, text), node("h3", "要通知的使用方"), who, see);
  list(announcementPath(announcement) + "/acknowledgements", handle.signal).then(items => {
    if (!items.length) return who.replaceChildren(node("p", "现在没有已同意接入的使用方。", "mut"));
    const rows = node("ul", "", "recipients");
    for (const { consumer, environments } of items) {
      const row = node("li");
      const words = node("p", "", "mut");
      words.append(environments.map(environmentName).join("、"), " · 负责人 ", personName(consumer.owner), " · ", consumer.contact || "未填联系方式");
      row.append(node("p", consumer.name), words);
      rows.append(row);
    }
    who.replaceChildren(rows);
  }, error => {
    if (!handle.signal.aborted) who.replaceChildren(node("p", "读不到使用方清单。" + error.message, "notice error"));
  });
}

