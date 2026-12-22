import { badge, icon, node } from "./workbench.js";

// What publishing decides without a page (ADR-0011): the version, the request
// and its retry key, where each route stands and what a refusal means; and
// how the asset detail says what each destination serves. The request is sent
// and followed by publish-run.js, and shown by plan-panel.js.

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
    COMPATIBILITY_BASELINE_MISMATCH: ["两份契约没法对比", "要发的这份契约和那里现在用的那份比不出结果，所以没有发。请到「契约」里核对这两个版本；仍然不行时，请平台维护人员看看。"],
    PUBLISH_REASON_REQUIRED: ["要写明原因才能发布", "退回以前用过的版本，或改动可能影响现有调用方时，要写一句原因。请返回修改，填好「说明」再发布。"],
    POLICY_STALE: ["检查规则刚刚更新过", "再发布一次，会按新规则重新检查。"],
    GATEWAY_TARGET_PAUSED: ["网关发布已暂停", "请产品负责人核对网关状态并恢复，然后再发布。"],
    PUBLICATION_BLOCKED: ["访问阻断拦住了这次发布", "需要安全评审人解除阻断后才能发布。"],
    ROUTE_NOT_IN_RELEASE: ["这份契约缺少网关要用的接口", "网关登记的某个接口在这份契约里找不到。把它补回契约重新导入，或请产品负责人核对网关登记的路由。"],
    RELEASE_ALREADY_ACTIVE: ["这些地方已经是这个版本了", "没有要提交的内容。要让网关按现在的设置重新生成路由，请点开网关那一格，选「重新下发」。"],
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
