import {
  api, assetPath, badge, button, empty, fill, icon, list, loading, methodTag, node, page, productPath, revisionPath, segment, timestamp,
} from "./workbench.js";
import { blockers, ruleEntry, ruleText } from "./checks.js";

// The publish page: one request checks a revision, prepares its release and
// puts it on the gateway and the document portal (ADR-0011), and the gateway
// is then watched route by route. The page is for whoever wants a contract to
// reach its callers, so it says nothing of slots, generations or retry keys.
// What can be decided without the page is in the functions below, which are
// exported to be tested on their own.

// Short enough for a choice on a narrow screen.
const shortTime = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

export const versionPattern = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

// suggestVersion raises the last number of the release prepared last, where
// its version is of the form N.N.N with an optional v, past every version in
// use. Otherwise it suggests nothing.
export function suggestVersion(releases) {
  const latest = releases.toSorted((a, b) => Date.parse(b.prepared_at) - Date.parse(a.prepared_at))[0];
  const parts = /^(v?)(\d+)\.(\d+)\.(\d+)$/.exec(latest?.version || "");
  if (!parts) return "";
  const used = new Set(releases.map(item => item.version));
  let last = BigInt(parts[4]);
  let next;
  do {
    next = parts[1] + parts[2] + "." + parts[3] + "." + ++last;
  } while (used.has(next));
  return next;
}

// versionCheck says what is wrong with a version before it is sent, or what
// the sender should know of one that can be sent.
export function versionCheck(version, releases, revisionID, suggested) {
  if (!version) return { error: "请填写版本号。" };
  if (!versionPattern.test(version)) return { error: "版本号要以字母或数字开头，只用字母、数字和 . _ + -，最长 64 个字符。" };
  const taken = releases.find(item => item.version === version);
  if (taken && taken.revision_id !== revisionID) return { error: version + " 已经用过了（是另一份契约的版本），换一个。" };
  if (taken) return { note: version + " 已经是这份契约的版本号，会沿用那个版本发到所选的地方。" };
  return { note: version === suggested ? "已按上一个版本往后排，可以改。" : "" };
}

// redeliverable says that a destination can be given its release again: only
// a gateway serves routes it can generate anew.
export const redeliverable = item => item.kind === "GATEWAY_ROUTE" && Boolean(item.releaseID) && !item.blocked;

// chooseDefaults is what the form opens with. A new contract, where the newest
// revision is not the one some destination serves; else what is served is
// handed over again, where that can be done.
export function chooseDefaults({ revisions, releases, destinations, author }) {
  const newest = revisions.toSorted((a, b) => b.revision_sequence - a.revision_sequence)[0];
  const revisionOf = id => releases.find(item => item.release_id === id)?.revision_id;
  const behind = newest && (!destinations.length ||
    destinations.some(item => !item.releaseID || revisionOf(item.releaseID) !== newest.revision_id));
  const again = destinations.some(redeliverable);
  let mode = "new";
  if (!author || (!behind && again)) mode = "again";
  if (mode === "again" && !again) mode = author ? "new" : "";
  return { mode, revisionID: newest?.revision_id || "" };
}

export function publishBody({ revisionID, version, reason, waivers = [], destinations }) {
  const body = {
    revision_id: revisionID,
    version: version.trim(),
    destinations: destinations.map(item => ({ kind: item.kind, target_id: item.targetID, expected_generation: item.generation })),
  };
  if (reason.trim()) body.reason = reason.trim();
  if (waivers.length) body.waivers = waivers;
  return body;
}

// retryKey keeps the key of a request for as long as the request is the same.
export function retryKey(pending, path, data, newKey = () => crypto.randomUUID()) {
  const request = path + " " + JSON.stringify(data);
  return pending?.request === request ? pending : { request, path, data, key: newKey() };
}

// outcomeUnknown says that a failed request may have been carried out: no
// answer, or an answer that is the server failing and not refusing.
export const outcomeUnknown = error => !error.status || error.status >= 500;

export function destinationsText(destinations) {
  return [
    destinations.some(item => item.kind === "GATEWAY_ROUTE") ? "网关" : "",
    destinations.some(item => item.kind === "PORTAL") ? "文档门户" : "",
  ].filter(Boolean).join("和");
}

export function buttonLabel(mode, destinations) {
  if (!destinations.length) return "先选择发到哪里";
  return (mode === "again" ? "重新下发到" : "发布到") + destinationsText(destinations);
}

// inEffect is the rule the API skips a route by on a resubmission (ADR-0011
// §6).
export const inEffect = (latest, releaseID) => Boolean(latest && latest.release_id === releaseID && latest.gateway_state === "ACTIVE" &&
  latest.desired_digest && latest.desired_digest === latest.observed_digest);

const refusalReasons = {
  publish_in_progress: "网关当时正在处理另一项更新。",
  catalog: "网关登记的路由目录里没有这一条，或和目录不一致。请网关负责人核对目录后再重试。",
  binding: "网关上的账号凭证设置和这里登记的不一致。请网关负责人核对后再重试。",
  schema: "网关认为提交内容的格式不对。请联系网关负责人。",
  sensitive_key: "提交内容里有网关不接受的敏感值。请检查契约。",
  compile_refused: "网关用这条路由生成配置时没有通过。请联系网关负责人。",
  body_too_large: "提交的内容超过了网关的大小上限。请联系网关负责人。",
};

const gatewayEnds = {
  FAILED: "网关收下了这一条，但让它生效时失败了。",
  REJECTED: "网关收下后又拒绝了这一条。",
  CANCELED: "网关取消了这一条。",
  UNKNOWN: "网关还不确定结果，正在核对。过一会儿再刷新看看。",
  PARTIAL: "网关只做完了一部分，正在核对。过一会儿再刷新看看。",
  SUPERSEDED: "这一条被后来的更新替换了。",
  REVOKED: "这一条在网关上被撤销了。请联系网关负责人。",
};

// routeProgress is where one route stands after the operations named: done,
// waiting, running, failed, or replaced by somebody's later change. A failed
// route says why in plain words, and the gateway's own word beside it.
export function routeProgress(route, operations, releaseID, stopped = false) {
  const latest = route.latest_submission;
  const failed = (reason, said = "") => ({ state: "failed", label: "没有更新", reason, said });
  if (!latest) return failed("这一条没有交给网关。");
  if (!operations.has(latest.operation_id)) return { state: "replaced", label: "已有更新的操作" };
  if (latest.status === "PENDING") {
    if (stopped) return failed("网关发布已暂停，这一条还没有交给网关。");
    return { state: "waiting", label: latest.attempts > 0 ? "正在重试" : "排队中" };
  }
  if (latest.status === "REJECTED") {
    return failed(refusalReasons[latest.last_error] || "网关没有收下这一条。", latest.last_error);
  }
  if (latest.status === "STOPPED") return failed("网关的答复表明提交的内容有误，需要工程师查看。", latest.last_error);
  if (latest.status === "UNSENT_SUPERSEDED") {
    return route.in_effect_release_id === releaseID ? { state: "done", label: "完成" }
      : failed("交给网关之前就被取消了（可能有访问阻断）。");
  }
  if (inEffect(latest, releaseID)) return { state: "done", label: "完成" };
  const state = latest.gateway_state;
  if (gatewayEnds[state]) return failed(gatewayEnds[state], state);
  if (state === "ACTIVE") return failed("网关上生效的内容和应有的不一致。请联系网关负责人。", state);
  return { state: "running", label: "进行中" };
}

export const stillMoving = item => item.state === "waiting" || item.state === "running";

// refusalWords says why nothing was published and what to do about it.
export function refusalWords(code, { version = "" } = {}) {
  const words = {
    RELEASE_BLOCKED: ["契约检查没有通过", "有不能豁免的规则没通过。请按下面的说明修改契约，重新导入后再发布。"],
    WAIVER_REQUIRED: ["契约检查没有通过", "下面的规则没通过。修改契约后重新导入；或者逐条写明为什么可以放行，再发布。"],
    RELEASE_CHECK_INCOMPLETE: ["契约检查没有做完", "有必需的规则没有执行。请看下面的说明。"],
    RELEASE_VERSION_CONFLICT: ["版本号 " + version + " 已经用过了", "换一个版本号再发布。"],
    COMPATIBILITY_BASELINE_AMBIGUOUS: ["两个地方现在用的版本不同，不能一起发", "请分两次发：先只选网关，完成后再只选文档门户。"],
    COMPATIBILITY_BASELINE_MISMATCH: ["现在的版本和刚才检查时对比的不一样了", "回到发布页，核对后再发一次。"],
    POLICY_STALE: ["检查规则刚刚更新过", "再发布一次，会按新规则重新检查。"],
    GATEWAY_TARGET_PAUSED: ["网关发布已暂停", "请产品负责人核对网关状态并恢复，然后再发布。"],
    PUBLICATION_BLOCKED: ["访问阻断拦住了这次发布", "需要安全评审人解除阻断后才能发布。"],
    ROUTE_NOT_IN_RELEASE: ["这份契约缺少网关要用的接口", "网关登记的某个接口在这份契约里找不到。把它补回契约重新导入，或请产品负责人核对网关登记的路由。"],
    RELEASE_ALREADY_ACTIVE: ["这些地方已经是这个版本了", "没有要提交的内容。要让网关按现在的设置重新生成路由，请选「重新下发当前内容」。"],
    PRODUCT_NOT_ACTIVE: ["产品已暂停", "暂停期间不能发布。请联系产品负责人。"],
    FORBIDDEN: ["你没有发布所需的权限", "发布新契约需要同时是这个工作区的作者和发布人；重新下发需要发布人。请找产品负责人授权。"],
    WAIVER_FORBIDDEN: ["有规则不能豁免", "请修改契约后重新导入。"],
  };
  const [title, text] = words[code] || ["服务器没有接受这次发布", "请稍后再试；仍然不行时，把下面的详情发给平台维护人员。"];
  return { title, text, known: Boolean(words[code]) };
}

// --- reading where things stand ----------------------------------------

const shortVersion = (releases, id) => releases.find(item => item.release_id === id)?.version || "（版本号读不到）";

// gatewayServes says in words what a gateway slot serves.
export function gatewayServes(slot, versionOf) {
  if (!slot.active_release_id) return "还没有发布过";
  const total = slot.routes.length;
  let routes = total + " 条路由全部生效";
  if (slot.route_summary === "IN_PROGRESS") routes = "路由正在更新";
  else if (slot.route_summary !== "ALL_ACTIVE" && slot.routes.some(route => !inEffect(route.latest_submission, slot.active_release_id))) {
    // A route whose last submission failed may still serve the same release,
    // so what is counted is the submissions that took effect.
    const taken = slot.routes.filter(route => inEffect(route.latest_submission, slot.active_release_id)).length;
    routes = total + " 条路由里 " + (total - taken) + " 条没有更新成功，需要处理";
  }
  return "版本 " + versionOf(slot.active_release_id) + "，" + routes;
}

const pauses = {
  GENERATION_CONFLICT: "网关上的记录和这里的对不上",
  GENERATION_UNCERTAIN: "网关正在核对上一次更新",
  IDENTITY_REJECTED: "网关不认本系统的身份",
};

// servedCard says on the asset page where each destination stands, from what
// the two publication panels read.
export function servedCard() {
  const element = node("section", "", "card served");
  element.id = "asset-served";
  const heading = node("h3", "", "card-title");
  heading.id = "served-title";
  heading.append(icon("publish"), node("span", "发布情况"));
  element.setAttribute("aria-labelledby", heading.id);
  const head = node("div", "", "card-head");
  head.append(heading);
  const rows = node("ul", "", "served-list");
  element.append(head, rows);

  function line(name, text, state, label) {
    const item = node("li");
    item.append(node("strong", name), node("span", text));
    if (label) item.append(badge(state, label));
    return item;
  }

  function update({ publicationRead, gatewayRead, releases, external }) {
    const versionOf = id => shortVersion(releases, id);
    const items = [];
    const gateways = gatewayRead?.targets || [];
    for (const target of gateways) {
      const slot = gatewayRead.slots.find(item => item.gateway_route_target_id === target.gateway_route_target_id);
      const name = "网关（" + environmentName(target.environment) + "）" + (gateways.length > 1 ? " " + target.gateway_pool : "");
      if (!slot) items.push(line(name, "正在读取…"));
      else {
        items.push(line(name, gatewayServes(slot, versionOf),
          ...(slot.blocked ? ["BLOCKED", "已被访问阻断"] : slot.paused ? ["PAUSED", "发布已暂停"] : [])));
      }
    }
    const portals = publicationRead?.targets || [];
    for (const target of portals) {
      const slot = publicationRead.slots.find(item => item.publication_target_id === target.publication_target_id);
      const name = "文档门户（" + environmentName(target.environment) + "）" + (portals.length > 1 ? " " + target.portal_key : "");
      if (!slot) items.push(line(name, "正在读取…"));
      else if (slot.visibility === "ACTIVE") {
        items.push(line(name, "版本 " + versionOf(slot.active_release_id), ...(slot.blocked ? ["BLOCKED", "已被访问阻断"] : [])));
      } else items.push(line(name, slot.visibility === "WITHDRAWN" ? "已撤下" : "还没有发布过"));
    }
    const failed = publicationRead?.failed || gatewayRead?.failed;
    if (failed) items.push(line("", "有一部分发布情况没有读到，原因见下面的「技术详情」。"));
    else if (!items.length) {
      items.push(line("", !publicationRead || (external && !gatewayRead) ? "正在读取…" : "还没有登记可以发布的地方。"));
    }
    rows.replaceChildren(...items);
  }
  update({ releases: [], external: true });
  return { element, update };
}

const environmentName = value => value === "production" ? "生产" : "沙箱";

// --- the page ----------------------------------------------------------

export function publishPanel({ product, asset, author, signal, onLeave }) {
  const root = productPath(product);
  const assetRoot = assetPath(product, asset.api_asset_id);
  const releasePath = assetRoot + "/releases";
  const element = node("div", "", "publish");
  const leave = button("返回 " + asset.display_name, "ghost back", "back");
  leave.onclick = () => onLeave();
  const title = node("h2", "发布", "asset-title");
  title.tabIndex = -1;
  const lead = node("p", asset.display_name, "muted publish-lead");
  const body = node("div", "", "publish-body");
  element.append(leave, title, lead, body);

  let revisions = [];
  let releases = [];
  let destinations = [];
  let failures = [];
  // What the user chose and typed, kept while the page reads again.
  const chosen = { mode: "", revisionID: "", revisionPicked: false, PORTAL: null, GATEWAY_ROUTE: null, use: {}, version: "", versionTouched: false, reason: "" };
  const waived = new Map();
  let pending;
  let stopWatching = () => {};
  signal.addEventListener("abort", () => stopWatching(), { once: true });

  const versionOf = id => shortVersion(releases, id);

  async function readDestination(kind, target) {
    const targetID = kind === "PORTAL" ? target.publication_target_id : target.gateway_route_target_id;
    const path = root + (kind === "PORTAL" ? "/publication-targets/" : "/gateway-route-targets/") + segment(targetID) +
      "/assets/" + segment(asset.api_asset_id);
    const item = { kind, targetID, target, path };
    try {
      item.slot = await api(path, { signal });
    } catch (error) {
      item.disabled = "没有读到它现在的状态：" + error.message;
      return item;
    }
    const { slot } = item;
    item.generation = slot.generation;
    item.releaseID = slot.visibility === "ACTIVE" || (kind === "GATEWAY_ROUTE" && slot.active_release_id) ? slot.active_release_id : "";
    item.blocked = slot.blocked;
    if (slot.blocked) item.disabled = "被访问阻断，暂时不能发。需要安全评审人解除阻断。";
    else if (slot.paused) {
      item.disabled = "网关发布已暂停（" + (pauses[slot.paused] || slot.paused) + "）。需要产品负责人核对并恢复。";
    }
    // The time of what is served is that of the last change of the place.
    if (item.releaseID && slot.generation > 0) {
      const last = await api(path + "/operations?after_generation=" + (slot.generation - 1) + "&page_size=1", { signal }).catch(() => null);
      item.since = last?.items[0]?.occurred_at;
    }
    return item;
  }

  async function read() {
    const external = asset.origin === "EXTERNAL_PROVIDER";
    const [revisionItems, releaseItems, portals, gateways] = await Promise.all([
      list(assetRoot + "/revisions", signal),
      list(releasePath, signal),
      list(root + "/publication-targets", signal),
      external ? list(root + "/gateway-route-targets", signal) : [],
    ]);
    revisions = revisionItems.toSorted((a, b) => b.revision_sequence - a.revision_sequence);
    releases = releaseItems;
    destinations = await Promise.all([
      ...gateways.filter(item => item.api_asset_id === asset.api_asset_id).map(item => readDestination("GATEWAY_ROUTE", item)),
      ...portals.filter(item => item.audience === "internal").map(item => readDestination("PORTAL", item)),
    ]);
  }

  // load reads where things stand and shows the form, with what was chosen
  // before and a word about why the page was read again.
  async function load({ note = "", versionError = "" } = {}) {
    stopWatching();
    const wait = loading("正在读取现在的发布情况…");
    wait.setAttribute("role", "status");
    body.replaceChildren(wait);
    try {
      await read();
    } catch (error) {
      if (signal.aborted) return;
      const again = button("再读一次", "secondary", "refresh");
      again.onclick = () => load();
      body.replaceChildren(node("p", "没有读到发布需要的内容。" + error.message, "notice error"), again);
      return;
    }
    if (signal.aborted) return;
    showForm({ note, versionError });
  }

  function choice({ type, name, id, checked, disabled, label, describe, extra = [] }) {
    const box = node("div", "", "choice");
    const input = node("input");
    input.type = type;
    input.name = name;
    input.id = id;
    input.checked = checked;
    input.disabled = disabled;
    const text = node("div", "", "choice-text");
    const heading = node("label", label);
    heading.htmlFor = id;
    const about = node("p", "", "choice-about");
    about.id = id + "-about";
    about.append(...describe);
    input.setAttribute("aria-describedby", about.id);
    text.append(heading, about, ...extra);
    box.append(input, text);
    // The whole card chooses, as its look promises.
    box.onclick = event => {
      if (!event.target.closest("input, label, select, a, button")) input.click();
    };
    return { box, input };
  }

  function showForm({ note = "", versionError = "" }) {
    const newest = revisions[0];
    const defaults = chooseDefaults({ revisions, releases, destinations, author });
    const canAgain = destinations.some(redeliverable);
    const canNew = author && revisions.length > 0;
    if (!chosen.mode || (chosen.mode === "again" && !canAgain) || (chosen.mode === "new" && !canNew)) chosen.mode = defaults.mode;
    if (chosen.mode === "new" && !canNew) chosen.mode = canAgain ? "again" : "";
    // A contract not picked by hand is whatever is newest now.
    if (!chosen.revisionPicked || !revisions.some(item => item.revision_id === chosen.revisionID)) chosen.revisionID = defaults.revisionID;
    const suggested = suggestVersion(releases);
    if (!chosen.versionTouched) chosen.version = suggested;

    const form = node("form", "", "publish-layout");
    form.noValidate = true;
    const main = node("div", "", "publish-main");

    // 1. What.
    const what = node("fieldset", "", "publish-set");
    what.append(node("legend", "发布什么"));
    const revisionSelect = node("select");
    fill(revisionSelect, revisions, "revision_id",
      item => "修订 #" + item.revision_sequence + (item === newest ? "（最新）" : "") + "，" + shortTime.format(new Date(item.created_at)));
    revisionSelect.value = chosen.revisionID;
    revisionSelect.id = "publish-revision";
    const revisionLabel = node("label", "用哪一份契约");
    revisionLabel.htmlFor = revisionSelect.id;
    const revisionField = node("div", "", "field");
    revisionField.append(revisionLabel, revisionSelect);
    const fresh = choice({
      type: "radio", name: "publish-what", id: "publish-new", checked: chosen.mode === "new", disabled: !canNew,
      label: "发布新契约",
      describe: [!author ? "发布新契约需要作者角色。你现在是发布人，只能重新下发当前内容。" :
        revisions.length ? "检查这份契约，生成一个新版本发出去。" : "还没有导入契约。先回到 API 页面导入，再来发布。"],
      extra: canNew ? [revisionField] : [],
    });
    what.append(fresh.box);
    let again;
    if (destinations.some(item => item.kind === "GATEWAY_ROUTE")) {
      again = choice({
        type: "radio", name: "publish-what", id: "publish-again", checked: chosen.mode === "again", disabled: !canAgain,
        label: "重新下发当前内容",
        describe: [canAgain ? "契约不变。网关按它现在的设置，把全部路由重新生成一遍。" : "网关上还没有可以重新下发的内容。"],
      });
      what.append(again.box);
    }

    // 2. Where.
    const where = node("fieldset", "", "publish-set");
    where.append(node("legend", "发到哪里"));
    const whereError = node("p", "", "field-error");
    whereError.id = "publish-where-error";
    const places = [];
    for (const [kind, name, about] of [
      ["GATEWAY_ROUTE", "网关", "调用方的请求走这里。"],
      ["PORTAL", "文档门户", "同事在这里看接口文档。"],
    ]) {
      const items = destinations.filter(item => item.kind === kind);
      if (!items.length) continue;
      let item = items.find(entry => entry.targetID === chosen[kind]) || items.find(entry => !entry.disabled) || items[0];
      const label = entry => (kind === "GATEWAY_ROUTE" ? entry.target.gateway_pool + " / " + entry.target.gateway_key : entry.target.portal_key) +
        "（" + environmentName(entry.target.environment) + "）";
      const state = node("span", "", "choice-state");
      let extra = [];
      let select;
      if (items.length > 1) {
        select = node("select");
        fill(select, items, "targetID", label);
        select.value = item.targetID;
        select.id = "publish-target-" + kind;
        const selectLabel = node("label", "选一个" + name);
        selectLabel.htmlFor = select.id;
        const box = node("div", "", "field");
        box.append(selectLabel, select);
        extra = [box];
      }
      const card = choice({
        type: "checkbox", name: "publish-where", id: "publish-to-" + kind, checked: false, disabled: false,
        label: name + "（" + environmentName(item.target.environment) + "）",
        describe: [state], extra,
      });
      card.input.setAttribute("aria-describedby", card.input.getAttribute("aria-describedby") + " " + whereError.id);
      const place = {
        kind, card,
        get item() { return item; },
        sync(mode) {
          card.box.querySelector(".choice-text > label").textContent = name + "（" + environmentName(item.target.environment) + "）";
          const excluded = mode === "again" && kind === "PORTAL" ? "内容没变，文档不用更新。" : item.disabled;
          card.input.disabled = Boolean(excluded);
          card.input.checked = !excluded && chosen.use[kind] !== false;
          card.box.classList.toggle("off", Boolean(excluded));
          const serves = !item.releaseID ? (item.slot?.visibility === "WITHDRAWN" ? "现在已撤下" : item.slot ? "还没有发布过" : "") :
            "现在是" + (kind === "GATEWAY_ROUTE" ? gatewayServes(item.slot, versionOf) : "版本 " + versionOf(item.releaseID)) +
            (item.since ? "（" + timestamp(item.since) + " 发布）" : "");
          state.replaceChildren(about);
          if (serves) state.append(node("span", serves, "choice-serves"));
          if (excluded) state.append(node("span", excluded, "choice-why"));
        },
      };
      card.input.onchange = () => {
        chosen.use[kind] = card.input.checked;
        refresh();
      };
      if (select) {
        select.onchange = () => {
          item = items.find(entry => entry.targetID === select.value);
          chosen[kind] = item.targetID;
          refresh();
        };
      }
      places.push(place);
      where.append(card.box);
    }
    if (!destinations.some(item => item.kind === "PORTAL")) where.append(empty("这个产品还没有登记文档门户。"));
    where.append(whereError);

    // 3. Version and note.
    const version = node("input");
    version.id = "publish-version";
    version.value = chosen.version;
    version.autocomplete = "off";
    version.spellcheck = false;
    version.maxLength = 64;
    const versionNote = node("small", "", "field-note");
    versionNote.id = "publish-version-note";
    const versionField = node("div", "", "field");
    const versionLabel = node("label", "版本号");
    versionLabel.htmlFor = version.id;
    version.setAttribute("aria-describedby", versionNote.id);
    versionField.append(versionLabel, version, versionNote);
    const reason = node("input");
    reason.id = "publish-reason";
    reason.value = chosen.reason;
    reason.maxLength = 500;
    reason.autocomplete = "off";
    const reasonNote = node("small", "会写进发布记录。", "field-note");
    reasonNote.id = "publish-reason-note";
    reason.setAttribute("aria-describedby", reasonNote.id);
    const reasonLabel = node("label");
    reasonLabel.htmlFor = reason.id;
    const reasonField = node("div", "", "field publish-reason");
    reasonField.append(reasonLabel, reason, reasonNote);
    const fields = node("div", "", "publish-fields");
    fields.append(versionField, reasonField);
    main.append(what, where, fields);

    // 4 and 5. What will happen, and the button that does it.
    const aside = node("section", "", "card publish-plan");
    aside.setAttribute("aria-labelledby", "publish-plan-title");
    const planTitle = node("h3", "点了之后会发生什么", "card-title");
    planTitle.id = "publish-plan-title";
    const plan = node("ol");
    const caution = node("div");
    const submit = node("button", "", "primary publish-submit");
    submit.type = "submit";
    aside.append(planTitle, plan, caution, submit);
    form.append(main, aside);

    const selected = () => places.filter(place => place.card.input.checked).map(place => place.item);

    function showVersion(forced = "") {
      const result = versionCheck(version.value.trim(), releases, chosen.revisionID, suggested);
      // An empty field is only a fault once it is sent.
      const error = forced || (version.value.trim() ? result.error : "");
      versionNote.textContent = error || result.note || (suggested ? "" : "自己定一个，例如 1.0.0。");
      versionNote.classList.toggle("field-error", Boolean(error));
      version.setAttribute("aria-invalid", String(Boolean(error)));
    }

    function refresh() {
      const mode = chosen.mode;
      for (const place of places) place.sync(mode);
      revisionSelect.disabled = mode !== "new";
      versionField.hidden = mode !== "new";
      reasonLabel.textContent = mode === "again" ? "说明（必填）" : "说明（选填）";
      reason.required = mode === "again";
      reason.placeholder = mode === "again" ? "例如：让网关带上新的请求记录设置" : "例如：新增查询包裹接口";
      const to = selected();
      const steps = [];
      const gateway = to.find(item => item.kind === "GATEWAY_ROUTE");
      if (mode === "new") {
        steps.push("检查契约，没通过就停下，什么都不改");
        steps.push(version.value.trim() ? "生成版本 " + version.value.trim() : "生成版本（版本号还没填）");
      }
      if (gateway) {
        const count = gateway.slot.routes.length;
        steps.push(mode === "again" ? count + " 条路由重新生成，逐条交给网关" : count + " 条路由逐条交给网关");
      }
      if (to.some(item => item.kind === "PORTAL")) steps.push("更新文档门户里的接口文档");
      plan.replaceChildren(...(to.length ? steps : ["先在左边选择发到哪里"]).map(text => node("li", text)));
      caution.replaceChildren();
      if (gateway?.releaseID) {
        caution.append(node("p", mode === "again" ? "某条路由没有更新成功时，它继续用现在的内容。" :
          "某条路由没有更新成功时，它继续用版本 " + versionOf(gateway.releaseID) + "。", "publish-caution"));
      }
      if (to.length && !gateway && places.some(place => place.kind === "GATEWAY_ROUTE")) caution.append(node("p", "没有选网关，请求不会有变化。", "notice publish-warning"));
      submit.textContent = mode ? buttonLabel(mode, to) : "现在没有可以发布的内容";
      submit.disabled = !mode || !places.some(place => !place.card.input.disabled);
      if (to.length) whereError.textContent = "";
    }

    function setMode(mode) {
      chosen.mode = mode;
      whereError.textContent = "";
      refresh();
    }
    fresh.input.onchange = () => setMode("new");
    if (again) {
      // Handing over again is of the gateway, so choosing it chooses that.
      again.input.onchange = () => {
        chosen.use.GATEWAY_ROUTE = true;
        setMode("again");
      };
    }
    revisionSelect.onchange = () => {
      chosen.revisionID = revisionSelect.value;
      chosen.revisionPicked = true;
      waived.clear();
      showVersion();
      refresh();
    };
    version.oninput = () => {
      chosen.version = version.value;
      chosen.versionTouched = true;
      showVersion();
      refresh();
    };
    reason.oninput = () => {
      chosen.reason = reason.value;
      reason.removeAttribute("aria-invalid");
      reasonNote.textContent = "会写进发布记录。";
      reasonNote.classList.remove("field-error");
    };

    form.onsubmit = event => {
      event.preventDefault();
      if (submit.disabled) return;
      const to = selected();
      let first;
      if (chosen.mode === "again" && !reason.value.trim()) {
        reasonNote.textContent = "请写一句为什么要重新下发。";
        reasonNote.classList.add("field-error");
        reason.setAttribute("aria-invalid", "true");
        first = reason;
      }
      if (chosen.mode === "new") {
        const result = versionCheck(version.value.trim(), releases, chosen.revisionID, suggested);
        if (result.error) {
          showVersion(result.error);
          first = version;
        }
      }
      if (!to.length) {
        whereError.textContent = "请至少选一个要发到的地方。";
        first = places.find(place => !place.card.input.disabled)?.card.input || first;
      }
      if (first) {
        first.focus();
        return;
      }
      if (chosen.mode === "again") redeliver(to[0], reason.value.trim());
      else publish(to, []);
    };

    const notice = node("p", note, "notice");
    notice.setAttribute("role", "status");
    notice.hidden = !note;
    body.replaceChildren(notice, form);
    refresh();
    showVersion(versionError);
    if (versionError) version.focus();
    else if (note) {
      notice.tabIndex = -1;
      notice.focus();
    }
  }

  // --- after the click ---------------------------------------------------

  // runView is the live list and the word above it. One status region says
  // what the whole has come to, and is changed only when that changes.
  function runView(heading) {
    const top = node("h3", heading, "publish-run-title");
    top.tabIndex = -1;
    const banner = node("div", "", "publish-banner");
    banner.setAttribute("role", "status");
    const headline = node("p", "", "publish-headline");
    const text = node("p");
    banner.append(headline, text);
    const actions = node("div", "", "publish-actions");
    const steps = node("ol", "", "publish-steps");
    const after = node("div", "", "publish-after");
    body.replaceChildren(top, banner, actions, steps, after);
    let shown = "";
    const rows = new Map();
    return {
      top, actions, after, steps,
      say(state, title, words = "") {
        banner.dataset.state = state;
        if (shown === title + words) return;
        shown = title + words;
        headline.textContent = title;
        text.textContent = words;
        text.hidden = !words;
      },
      drop(id) {
        rows.get(id)?.remove();
        rows.delete(id);
      },
      // step adds or changes one line, leaving the others as they are so that
      // an opened detail stays open.
      step(id, { title, sub = "", method = "", state, label, reason = "", said = "" }) {
        let item = rows.get(id);
        if (!item) {
          item = node("li");
          rows.set(id, item);
          steps.append(item);
        }
        const key = JSON.stringify([title, sub, method, state, label, reason, said]);
        if (item.dataset.key === key) return;
        item.dataset.key = key;
        item.dataset.state = state;
        const mark = node("span", "", "publish-mark");
        mark.setAttribute("aria-hidden", "true");
        if (state !== "running") mark.append(icon({ done: "done", failed: "alert", skipped: "close" }[state] || "pending"));
        const content = node("div", "", "publish-step-text");
        content.append(node("span", title, "publish-step-title"));
        if (sub) {
          const line = node("span", "", "publish-step-sub");
          if (method) line.append(methodTag(method));
          line.append(node("code", sub));
          content.append(line);
        }
        if (reason) content.append(node("span", reason, "publish-step-reason"));
        if (said) {
          const detail = node("details");
          detail.append(node("summary", "详情"), node("p", "网关返回：" + said));
          content.append(detail);
        }
        item.replaceChildren(mark, content, node("span", label, "publish-step-state"));
      },
    };
  }

  function backButton(label, options) {
    const control = button(label, "secondary");
    control.onclick = () => load(options);
    return control;
  }

  // The names of the operations of a revision, by method and operationId for
  // the routes, and by method and path for what a check found.
  async function operationNames(revisionID) {
    try {
      const contract = await api(revisionPath(product, asset.api_asset_id, revisionID) + "/reference", { signal });
      return new Map((contract.operations || []).flatMap(item => [
        [item.method + " " + item.operation_id, item], [item.method + " " + item.path, item],
      ]));
    } catch {
      return new Map();
    }
  }

  // A route is named and placed as the contract has its operation; the path
  // the gateway routes by stands in where the contract cannot be read.
  const operationOf = (route, names) => names.get(route.method + " " + route.operation_id);
  const pathsOf = gateway => new Map(gateway.target.configuration.routes.map(route => [route.line, route.logical_path]));

  function routeSteps(view, gateway, routes, names, progress) {
    const paths = pathsOf(gateway);
    routes.forEach((route, index) => {
      const item = progress?.[index];
      const serving = item?.state === "failed"
        ? route.in_effect_release_id ? "现在还在用版本 " + versionOf(route.in_effect_release_id) + " 的内容。" : "它现在在网关上还没有生效过。"
        : "";
      view.step("route-" + route.line, {
        title: "网关：" + (operationOf(route, names)?.summary || route.operation_id), method: route.method,
        sub: operationOf(route, names)?.path || paths.get(route.line) || route.operation_id,
        state: item?.state || "waiting", label: item?.label || "等待",
        reason: item?.reason ? item.reason + serving : "", said: item?.said,
      });
    });
  }

  // Sends one request under a key kept for as long as the request is the
  // same, so that asking again after a lost answer changes nothing twice.
  async function send(path, data) {
    pending = retryKey(pending, path, data);
    const answer = await api(path, { signal, data, idempotencyKey: pending.key });
    pending = undefined;
    return answer;
  }

  function unknownOutcome(view, again) {
    view.say("warn", "还不知道有没有成功", "没有收到服务器的答复。点「查看结果」会原样再问一次，不会重复发布。");
    const see = button("查看结果", "primary", "refresh");
    see.onclick = again;
    view.actions.replaceChildren(see, backButton("返回修改"));
  }

  async function publish(to, waivers) {
    const data = publishBody({
      revisionID: chosen.revisionID, version: chosen.version, reason: chosen.reason, waivers, destinations: to,
    });
    const view = runView("发布进度");
    const gateway = to.find(item => item.kind === "GATEWAY_ROUTE");
    const portal = to.find(item => item.kind === "PORTAL");
    const names = operationNames(data.revision_id);
    const where = destinationsText(to);
    const started = performance.now();
    const first = (state, label) => {
      view.step("check", { title: "检查契约", state, label });
      view.step("version", { title: "生成版本 " + data.version, state, label });
      if (portal) view.step("portal", { title: "更新文档门户", state, label });
    };
    const attempt = async () => {
      view.actions.replaceChildren();
      view.say("running", "正在发布版本 " + data.version, "正在等服务器答复，请先不要离开这个页面。");
      first("running", "进行中");
      let result;
      try {
        const known = await names;
        if (gateway) routeSteps(view, gateway, gateway.slot.routes, known);
        result = await send(assetRoot + "/publish", data);
      } catch (error) {
        if (signal.aborted) return;
        if (outcomeUnknown(error) || error.status === 401) {
          first("waiting", "未确认");
          if (error.status === 401) {
            view.say("warn", "登录已失效", "重新登录后回到这里，点「查看结果」。还不知道上一次请求有没有成功。");
            const see = button("查看结果", "primary", "refresh");
            see.onclick = attempt;
            view.actions.replaceChildren(see);
          } else unknownOutcome(view, attempt);
          return;
        }
        pending = undefined;
        refused(view, error, to, data);
        return;
      }
      if (signal.aborted) return;
      releases = [...releases.filter(item => item.release_id !== result.release.release_id), result.release];
      waived.clear();
      view.step("check", { title: "检查契约", state: "done", label: "通过" });
      view.step("version", { title: "生成版本 " + result.release.version, state: "done", label: "完成" });
      if (portal) view.step("portal", { title: "更新文档门户", state: "done", label: "完成" });
      // The next time the form opens on what then suits, not on this.
      chosen.mode = "";
      chosen.use = {};
      chosen.revisionPicked = false;
      chosen.versionTouched = false;
      chosen.reason = "";
      const made = result.destinations.find(item => item.kind === "GATEWAY_ROUTE");
      if (!made) {
        view.say("done", "版本 " + result.release.version + " 已在" + where + "生效", "网关没有变化。" + taken(started));
        finished(view);
        return;
      }
      watch(view, {
        gateway, names: await names, releaseID: result.release.release_id, operations: new Set([made.operation.operation_id]),
        where, version: result.release.version, started, again: false, portal: Boolean(portal),
      });
    };
    view.top.focus();
    await attempt();
  }

  async function redeliver(gateway, reason) {
    const view = runView("重新下发进度");
    const releaseID = gateway.releaseID;
    const data = { action: "REDELIVER", expected_generation: gateway.generation, reason };
    const names = operationNames(releases.find(item => item.release_id === releaseID)?.revision_id);
    const started = performance.now();
    const attempt = async () => {
      view.actions.replaceChildren();
      view.say("running", "正在重新下发版本 " + versionOf(releaseID), "正在等服务器答复，请先不要离开这个页面。");
      view.step("request", { title: "提交重新下发", state: "running", label: "进行中" });
      let operation;
      try {
        const known = await names;
        routeSteps(view, gateway, gateway.slot.routes, known);
        operation = await send(gateway.path + "/operations", data);
      } catch (error) {
        if (signal.aborted) return;
        if (outcomeUnknown(error) || error.status === 401) {
          view.step("request", { title: "提交重新下发", state: "waiting", label: "未确认" });
          unknownOutcome(view, attempt);
          return;
        }
        pending = undefined;
        if (error.status === 412) {
          load({ note: "在你之前有人改过网关上的内容。已经重新读取，请核对下面的现状，再点一次。" });
          return;
        }
        view.step("request", { title: "提交重新下发", state: "failed", label: "没有提交" });
        refusedPlain(view, error, {});
        return;
      }
      if (signal.aborted) return;
      view.step("request", { title: "提交重新下发", state: "done", label: "完成" });
      chosen.mode = "";
      chosen.reason = "";
      watch(view, {
        gateway, names: await names, releaseID, operations: new Set([operation.operation_id]),
        where: "网关", version: versionOf(releaseID), started, again: true,
      });
    };
    view.top.focus();
    await attempt();
  }

  function refusedPlain(view, error, context) {
    const words = refusalWords(error.code, context);
    view.say("failed", words.title, words.text + "网关和文档门户都没有任何变化。");
    view.actions.replaceChildren(backButton("返回修改", {
      versionError: error.code === "RELEASE_VERSION_CONFLICT" ? words.title + "，换一个。" : "",
    }));
    const detail = node("details", "", "publish-detail");
    detail.append(node("summary", "详情"), node("p", error.message));
    view.after.replaceChildren(detail);
  }

  async function refused(view, error, to, data) {
    if (error.status === 412) {
      load({ note: "在你之前有人改过发布内容。已经重新读取，你填的内容还在。请核对现状后再点一次发布。" });
      return;
    }
    const stopped = ["RELEASE_BLOCKED", "WAIVER_REQUIRED", "RELEASE_CHECK_INCOMPLETE"].includes(error.code);
    const skip = (id, title) => view.step(id, { title, state: "skipped", label: "没有做" });
    // Another refusal says nothing of the check, so its line goes.
    if (stopped) view.step("check", { title: "检查契约", state: "failed", label: "没有通过" });
    else view.drop("check");
    skip("version", "生成版本 " + data.version);
    if (to.some(item => item.kind === "PORTAL")) skip("portal", "更新文档门户");
    // The route lines say nothing more once nothing was sent.
    for (const item of [...view.steps.children].filter(line => line.dataset.state === "waiting")) item.remove();
    refusedPlain(view, error, { version: data.version });
    if (!stopped || !error.checkRunID) return;
    view.after.prepend(loading("正在读取检查结果…"));
    let check;
    let names;
    try {
      [check, names] = await Promise.all([
        api(revisionPath(product, asset.api_asset_id, data.revision_id) + "/check-runs/" + segment(error.checkRunID), { signal }),
        operationNames(data.revision_id),
      ]);
    } catch (failure) {
      if (!signal.aborted) view.after.replaceChildren(node("p", "没有读到检查结果。" + failure.message, "notice error"));
      return;
    }
    if (signal.aborted) return;
    showBlockers(view, check, names, to);
  }

  function showBlockers(view, check, names, to) {
    const { waivable, unwaivable } = blockers(check);
    const known = Promise.resolve(new Map([...names].map(([key, operation]) => [key, operation.summary])));
    const entry = rule => ruleEntry(rule, check.findings.filter(item => item.rule_id === rule.rule_id), { names: known, limit: 5 });
    const form = node("form", "", "publish-blockers");
    form.noValidate = true;
    const ruleList = node("ul", "", "rules");
    const reasons = [];
    for (const rule of unwaivable) {
      const item = entry(rule);
      item.append(node("p", "这一条不能豁免，只能改契约。", "rule-description"));
      ruleList.append(item);
    }
    for (const rule of waivable) {
      const item = entry(rule);
      if (!unwaivable.length) {
        const input = node("input");
        input.id = "publish-waiver-" + rule.rule_id;
        input.maxLength = 1000;
        input.autocomplete = "off";
        input.value = waived.get(rule.rule_id) || "";
        input.oninput = () => {
          waived.set(rule.rule_id, input.value);
          input.removeAttribute("aria-invalid");
          error.textContent = "";
        };
        const label = node("label", "放行「" + ruleText(rule).name + "」的理由");
        label.htmlFor = input.id;
        const error = node("small", "", "field-note field-error");
        error.id = input.id + "-error";
        input.setAttribute("aria-describedby", error.id);
        const field = node("div", "", "field");
        field.append(label, input, error);
        item.append(field);
        reasons.push({ rule, input, error });
      }
      ruleList.append(item);
    }
    form.append(ruleList);
    if (reasons.length) {
      const go = node("button", "带着理由发布", "primary");
      go.type = "submit";
      form.append(node("p", "理由会随这个版本一起记录下来。", "hint"), go);
      form.onsubmit = event => {
        event.preventDefault();
        let first;
        for (const item of reasons) {
          if (item.input.value.trim()) continue;
          item.error.textContent = "请写一句理由。";
          item.input.setAttribute("aria-invalid", "true");
          first ||= item.input;
        }
        if (first) first.focus();
        else publish(to, reasons.map(({ rule, input }) => ({ rule_id: rule.rule_id, reason: input.value.trim() })));
      };
    }
    view.after.replaceChildren(form);
  }

  function finished(view) {
    const done = button("回到发布页", "secondary");
    done.onclick = () => load();
    const back = button("返回 " + asset.display_name, "primary");
    back.onclick = () => onLeave();
    view.actions.replaceChildren(back, done);
  }

  const taken = started => started === null ? "" : "用时约 " + Math.max(1, Math.round((performance.now() - started) / 1000)) + " 秒。";

  // watch reads the gateway until no route is moving: every second for the
  // first half minute, then every five. It reads nothing while the page is
  // not looked at, and then no longer says how long it took.
  function watch(view, run) {
    stopWatching();
    let timer;
    let stopped = false;
    let reading = false;
    let watched = true;
    const since = performance.now();
    let due = 0;
    const visible = () => !document.hidden && element.isConnected && !element.closest("[hidden]");
    const onVisibility = () => {
      if (!document.hidden) tick();
    };
    document.addEventListener("visibilitychange", onVisibility);
    stopWatching = () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    const next = () => {
      clearTimeout(timer);
      if (!stopped) timer = setTimeout(tick, 250);
    };
    async function tick() {
      if (stopped || reading) return;
      if (!visible()) {
        watched = false;
        due = 0;
        next();
        return;
      }
      if (performance.now() < due) {
        next();
        return;
      }
      reading = true;
      let slot;
      let failure;
      try {
        slot = await api(run.gateway.path, { signal });
      } catch (error) {
        failure = error;
      }
      reading = false;
      if (stopped || signal.aborted) return;
      due = performance.now() + (performance.now() - since < 30000 ? 1000 : 5000);
      if (failure) {
        if (!outcomeUnknown(failure)) {
          stopWatching();
          view.say("warn", "读不到网关的进度", "已经提交成功，网关会继续处理。" + failure.message);
          finished(view);
          return;
        }
        view.say("running", "暂时读不到网关的进度", "已经提交成功，离开页面也没关系。这里会继续尝试。");
        next();
        return;
      }
      if (!show(slot)) next();
    }

    // show says whether nothing is left to wait for.
    function show(slot) {
      const halted = Boolean(slot.paused) || slot.blocked;
      const progress = slot.routes.map(route => routeProgress(route, run.operations, run.releaseID, halted));
      routeSteps(view, run.gateway, slot.routes, run.names, progress);
      run.gateway.slot = slot;
      const count = state => progress.filter(item => item.state === state).length;
      const done = count("done");
      const failed = count("failed");
      if (slot.active_release_id !== run.releaseID || count("replaced")) {
        stopWatching();
        view.say("warn", "之后又有人改了网关上的内容", "这里不再跟踪这一次。回到发布页看现在的情况。");
        finished(view);
        return true;
      }
      const moving = progress.filter(stillMoving).length;
      if (moving) {
        view.say("running", run.again ? "正在重新下发版本 " + run.version : "正在发布版本 " + run.version,
          "已经提交，可以离开这个页面，网关会继续处理。通常不到半分钟。" + (run.portal ? "文档门户已经更新。" : ""));
        view.actions.replaceChildren();
        return false;
      }
      stopWatching();
      if (!failed) {
        view.say("done", run.again ? "网关已重新生成版本 " + run.version : "版本 " + run.version + " 已在" + run.where + "生效",
          slot.routes.length + " 条路由全部" + (run.again ? "重新生效。" : "更新。") + taken(watched ? run.started : null));
        finished(view);
        return true;
      }
      view.say("failed", done + " 条路由已更新，" + failed + " 条没有",
        (run.portal ? "文档门户已经更新到版本 " + run.version + "。" : "") +
        (halted ? (slot.blocked ? "访问阻断需要安全评审人解除。" : "网关发布已暂停，需要产品负责人核对并恢复。") : "原因和现状见下面各条。"));
      offerRetry(slot, failed);
      return true;
    }

    function offerRetry(slot, failed) {
      const back = backButton("回到发布页");
      if (slot.paused || slot.blocked) {
        const reread = button("刷新状态", "secondary", "refresh");
        reread.onclick = () => watch(view, run);
        view.actions.replaceChildren(reread, back);
        return;
      }
      const count = slot.routes.filter(route => !inEffect(route.latest_submission, run.releaseID)).length || failed;
      const retry = button("重试这 " + count + " 条", "primary", "refresh");
      retry.onclick = async () => {
        retry.disabled = true;
        const data = {
          action: "RESUBMIT", expected_generation: slot.generation,
          reason: "发布页重试 " + count + " 条没有生效的路由",
        };
        let operation;
        try {
          operation = await send(run.gateway.path + "/operations", data);
        } catch (error) {
          if (signal.aborted) return;
          if (outcomeUnknown(error)) {
            view.say("warn", "还不知道重试有没有提交成功", "再点一次「重试」会原样再问一次，不会重复提交。");
            retry.disabled = false;
            return;
          }
          pending = undefined;
          if (error.status === 412) {
            view.say("warn", "在你之前有人改过网关上的内容", "请回到发布页核对现状。");
          } else {
            const words = refusalWords(error.code, {});
            view.say("failed", "没有重试：" + words.title, words.text);
          }
          view.actions.replaceChildren(back);
          return;
        }
        if (signal.aborted) return;
        view.top.focus();
        watch(view, { ...run, operations: new Set([...run.operations, operation.operation_id]), started: performance.now() });
      };
      view.actions.replaceChildren(retry, back);
    }

    tick();
  }

  load();
  return { element, title };
}
