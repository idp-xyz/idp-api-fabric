import { problemWords } from "./ingress-model.js";

// What publishing decides without a page (ADR-0011): the version, the request
// and its retry key, where each route stands and what a refusal means. The
// request is sent and followed by publish-run.js, and shown by plan-panel.js.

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
  if (version !== suggested) return { note: "" };
  return { note: releases.length ? "已按上一个版本往后排，可以改。" : "第一个版本，可以改。" };
}


// destinationBodies writes the destinations of a publication. An ingress also
// takes the routes written by hand that may be closed.
export const destinationBodies = destinations => destinations.map(item => ({
  kind: item.kind, target_id: item.targetID, expected_generation: item.generation,
  ...item.closures?.length ? { acknowledged_closures: item.closures } : {},
}));

export function publishBody({ revisionID, version, reason, waivers = [], destinations }) {
  const body = {
    revision_id: revisionID,
    version: version.trim(),
    destinations: destinationBodies(destinations),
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

// waitingLabel is what a submission without an answer is doing. An attempt is
// counted before it goes out, so only one that left an error is a retry.
const waitingLabel = latest => latest.last_error ? "正在重试" : latest.attempts > 0 ? "正在交给网关" : "排队中";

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
    return { state: "waiting", label: waitingLabel(latest) };
  }
  if (latest.status === "REJECTED") {
    return failed(refusalReasons[latest.last_error] || "网关没有收下这一条。", latest.last_error);
  }
  if (latest.status === "STOPPED") return failed("网关的答复表明提交的内容有误，需要工程师查看。", latest.last_error);
  if (latest.status === "UNSENT_SUPERSEDED") {
    return route.in_effect_release_id === releaseID ? { state: "done", label: "完成" }
      : failed("交给网关之前就被取消了（可能是安全管理员停止了提交）。");
  }
  if (inEffect(latest, releaseID)) return { state: "done", label: "完成" };
  const state = latest.gateway_state;
  if (gatewayEnds[state]) return failed(gatewayEnds[state], state);
  if (state === "ACTIVE") return failed("网关上生效的内容和应有的不一致。请联系网关负责人。", state);
  return { state: "running", label: "进行中" };
}

// undecided says that the gateway has not decided what became of a set: it
// may be serving already. It reconciles by itself and Fabric keeps reading.
export const undecided = latest => latest?.status === "SUBMITTED" && ["UNKNOWN", "PARTIAL"].includes(latest.gateway_state);
export const undecidedNext = "网关会自己核对，Fabric 接着读；一直这样就找网关负责人。";
// The pause over such a result (GENERATION_UNCERTAIN) ends by itself.
export const settlingWords = "网关在核对一次结果，定下来后自动恢复；一直这样就找网关负责人。";

// setProgress is routeProgress of the set of routes of an ingress, which is
// taken or refused as a whole. A withdrawal is done once the gateway was read
// to have revoked the empty set.
export function setProgress(latest, operations, releaseID, stopped = false) {
  const failed = (reason, said = "") => ({ state: "failed", label: "没有换上", reason, said });
  if (!latest) return failed("没有交给网关。");
  if (!operations.has(latest.operation_id)) return { state: "replaced", label: "已有更新的操作" };
  const withdrawal = latest.action === "WITHDRAW";
  if (latest.status === "PENDING") {
    if (stopped) return failed("网关发布已暂停，还没有交给网关。");
    return { state: "waiting", label: waitingLabel(latest) };
  }
  if (latest.status === "REJECTED") {
    const count = latest.problem_count || 0;
    const { wrong, todo } = problemWords(latest.last_error);
    return failed(count > 1 ? "网关没有收下，列出了 " + count + " 个问题。" : "网关没有收下：" + wrong + "。" + todo + "。", latest.last_error);
  }
  if (latest.status === "STOPPED") return failed("网关的答复表明提交的内容有误，需要工程师查看。", latest.last_error);
  if (latest.status === "UNSENT_SUPERSEDED") return failed("交给网关之前就被取消了（可能是安全管理员停止了提交）。");
  const state = latest.gateway_state;
  if (undecided(latest)) return { state: "undecided", label: "没有定论", reason: undecidedNext, said: state };
  if (withdrawal ? state === "REVOKED" : inEffect(latest, releaseID)) return { state: "done", label: "完成" };
  if (withdrawal && ["ACTIVE", "WITHDRAW_REQUESTED", "REVOKING"].includes(state)) return { state: "running", label: "进行中" };
  if (setEnds[state]) return failed(setEnds[state], state);
  if (state === "ACTIVE") return failed("网关上生效的内容和应有的不一致。请联系网关负责人。", state);
  return { state: "running", label: "进行中" };
}

const setEnds = {
  FAILED: "网关收下了，但让它生效时失败了。",
  REJECTED: "网关收下后又拒绝了。",
  CANCELED: "网关取消了这次更新。",
  UNKNOWN: "网关还不确定结果，正在核对。过一会儿再刷新看看。",
  PARTIAL: "网关只做完了一部分，正在核对。过一会儿再刷新看看。",
  SUPERSEDED: "被后来的更新替换了。",
  REVOKED: "这组路由在网关上被撤销了。请联系网关负责人。",
};

// routeFailure says in plain words the reason the API gives for a route that
// failed: the gateway's refusal or the state it ended in.
export const routeFailure = code => refusalReasons[code] || gatewayEnds[code] || "网关返回：" + code;

// setFailure is routeFailure of the set of an ingress.
export const setFailure = code => setEnds[code] || problemWords(code).wrong + "。";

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
    AUDIENCE_CONFIG_NOT_FOUND: ["这个文档门户的受众已经停用", "发不到这里。请产品负责人在「设置」里核对受众配置。"],
    PUBLICATION_TARGET_NOT_FOUND: ["这个文档门户不接受发布了", "它的受众配置可能已经停用。请产品负责人在「设置」里核对。"],
    PUBLICATION_TARGET_UNAVAILABLE: ["这个文档门户不接受发布了", "它的受众配置可能已经停用。请产品负责人在「设置」里核对。"],
    PUBLICATION_BLOCKED: ["阻断拦住了这次发布", "需要安全评审人解除阻断后才能发布。"],
    ROUTE_NOT_IN_RELEASE: ["这份契约缺少网关要用的接口", "网关登记的某个接口在这份契约里找不到。把它补回契约重新导入，或请产品负责人核对网关登记的路由。"],
    RELEASE_ALREADY_ACTIVE: ["这些地方已经是这个版本了", "没有要提交的内容。要让网关按现在的设置重新生成路由，请点开网关那一格，选「重新下发」。"],
    INGRESS_CLOSES_HANDWRITTEN_ROUTES: ["会关掉网关上手写的路由", "这次发布会关掉下面的路由。请返回修改，逐条同意后再发布；或者把它们补进契约。"],
    INGRESS_ROUTES_REFUSED: ["这份契约发不到入口", "按下面列出的问题处理后再发布。"],
    INGRESS_ASSET_NOT_BOUND: ["这个 API 没有接在这个网关入口上", "请产品负责人在发布板上接上它，然后再发布。"],
    INGRESS_NOT_AVAILABLE: ["服务端还不支持发布到入口", "请平台维护人员升级服务端。"],
    PRODUCT_NOT_ACTIVE: ["产品已暂停", "暂停期间不能发布。请联系产品负责人。"],
    FORBIDDEN: ["你没有发布所需的权限", "发布新契约需要同时是这个工作区的作者和发布人；重新下发需要发布人。请找产品负责人授权。"],
    WAIVER_FORBIDDEN: ["有规则不能豁免", "请修改契约后重新导入。"],
  };
  const [title, text] = words[code] || ["服务器没有接受这次发布", "请稍后再试；仍然不行时，把下面的详情发给平台维护人员。"];
  return { title, text, known: Boolean(words[code]) };
}
