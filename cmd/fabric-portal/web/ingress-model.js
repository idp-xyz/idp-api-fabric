// What publishing to an ingress of the gateway decides without a page
// (ADR-0010): the words for what stands against a set of routes, what a
// preview comes to, and what an excerpt of the gateway says. Tested by
// testdata/ingress_test.mjs.
import { environmentName } from "./board-model.js";
import { settlingWords } from "./publish.js";

// What is wrong and what to do about it, by Fabric's and the gateway's words.
const reasons = {
  path_not_expressible: ["网关表达不了这个路径",
    "每段只用字母、数字和 . _ ~ -，不以点开头；参数要占一整段；至少有一个网关支持的方法。改契约后重新导入"],
  duplicate_route: ["和另一个路径形状相同，方法也相同", "改掉或合并其中一个"],
  reserved_header: ["声明了 x-idp- 开头的请求头，这类请求头是网关专用的", "在契约里改名"],
  path_not_opened: ["网关没有向这个应用开放这个路径", "从契约里去掉，或请网关负责人开放后在「设置」里更新摘录"],
  method_not_opened: ["网关没有向这个应用开放这个方法", "从契约里去掉，或请网关负责人开放后在「设置」里更新摘录"],
  no_routes: ["这份契约里没有任何接口", "补上接口后重新导入"],
  too_many_routes: ["路径超过 1000 个，一个应用最多开放 1000 个", "把 API 拆开，分成几份契约"],
  handwritten_route_would_close: ["会关掉网关上手写的这条路由", "勾选同意关掉，或把它补进契约"],
  schema: ["网关认为提交内容的格式不对", "请联系网关负责人"],
  pool_mismatch: ["登记的网关池或环境和这个网关端点上的不一致", "请产品负责人在「设置」里核对网关入口"],
  backend_unknown: ["网关上没有这个应用", "请产品负责人在「设置」里更新摘录"],
  backend_not_opened_to_fabric: ["网关没有向 Fabric 开放这个应用", "请网关负责人开放"],
  backend_mismatch: ["应用的主机名或服务引用和网关上的不一致", "请产品负责人在「设置」里更新摘录"],
  backend_held_by_another_target: ["这个应用现在由另一个网关入口发布着", "先在那个入口撤下"],
  compile_refused: ["网关用这组路由生成配置时没有通过", "请联系网关负责人"],
  publish_in_progress: ["网关当时正在处理另一项更新", "稍后重试"],
  generation_conflict: ["网关的代次和这里记的不一样", "请产品负责人核对后恢复"],
  idempotency_key_reused: ["网关认为这次提交和以前的一次冲突", "请联系网关负责人"],
  body_too_large: ["提交的内容超过了网关的大小上限", "请联系网关负责人"],
};

export function problemWords(reason) {
  const [wrong, todo] = Object.hasOwn(reasons, reason) ? reasons[reason] : ["网关没有接受：" + reason, "请联系网关负责人"];
  return { wrong, todo };
}

export const closureOf = problem => problem.method + " " + problem.path;

export const closuresOf = problems => (problems || []).filter(item => item.reason === "handwritten_route_would_close").map(closureOf);

// splitClosure takes "METHOD /path" apart.
export function splitClosure(words) {
  const at = words.indexOf(" ");
  return { method: words.slice(0, at), path: words.slice(at + 1) };
}

// previewVerdict is what a preview comes to: what stops the publication, and
// the routes written by hand to be agreed to. ticked holds what was agreed.
export function previewVerdict(preview, ticked = new Set()) {
  // A route written by hand that would close is agreed to, not fixed.
  const problems = preview.problems.filter(item => item.reason !== "handwritten_route_would_close");
  const count = Math.max(problems.length, preview.problem_count - (preview.problems.length - problems.length));
  const closures = preview.handwritten_closures;
  const unticked = closures.filter(item => !ticked.has(item)).length;
  const why = count ? "有 " + count + " 个问题，解决后才能发布到入口"
    : unticked ? "还有 " + unticked + " 条手写路由没有同意关掉" : "";
  return { problems, count, closures, unticked, why };
}

export function previewSummary(preview) {
  const { opened, closed, kept_count: kept } = preview;
  if (!opened.length && !closed.length) return "开放的接口不变，共 " + kept + " 个。";
  return "新开 " + opened.length + " 个，关掉 " + closed.length + " 个，其余 " + kept + " 个不变。";
}

export function previewBase(preview) {
  const { source, version } = preview.serving;
  const byHand = source === "HANDWRITTEN" && preview.kept_count + preview.closed.length > 0;
  if (byHand) return "和网关上现在手写的路由相比";
  if (source === "HANDWRITTEN" || source === "NONE") return "这个应用现在什么都没开放";
  return "和现在生效的" + (version ? "版本 " + version + " " : "版本") + "相比";
}

const pools = /^ingress-(dev|test|prod)(-[a-z0-9]+)*$/;
const keys = /^[a-z][a-z0-9-]{1,31}$/;

// readExcerpt reads what the gateway made for registration. It checks what the
// page needs to show it; the server checks the rest.
export function readExcerpt(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { error: "读不出来：这不是完整的 JSON。请把网关给的摘录整段贴进来。" };
  }
  if (data?.format !== "idp-ingress-target/v1") {
    return { error: "这不是网关入口的摘录（应当带 format: idp-ingress-target/v1）。向网关负责人要 mkfabric.py ingress-target 生成的文件。" };
  }
  if (!pools.test(data.gateway_pool) || !["DEV", "TEST", "PROD"].includes(data.gateway_environment)) {
    return { error: "摘录里的网关池或环境不对。" };
  }
  const backends = data.backends;
  if (!Array.isArray(backends) || !backends.length) return { error: "摘录里没有向 Fabric 开放的应用。" };
  const whole = item => keys.test(item?.backend_key) && typeof item.public_hostname === "string" &&
    typeof item.backend_service_ref === "string" && [item.path_prefixes, item.methods, item.handwritten_routes].every(Array.isArray);
  if (!backends.every(whole)) return { error: "摘录里有应用缺少字段，请让网关负责人重新生成。" };
  return { description: data, environment: data.gateway_environment === "PROD" ? "production" : "sandbox" };
}

// excerptChanges says in lines what replacing the backends of a target would
// change.
export function excerptChanges(before, after) {
  const old = new Map(before.map(item => [item.backend_key, item]));
  const lines = [];
  const bare = ({ backend_key: key, public_hostname: host, backend_service_ref: ref, path_prefixes: prefixes, methods, handwritten_routes: routes }) =>
    JSON.stringify([key, host, ref, prefixes, methods, routes.map(route => [route.path, route.methods])]);
  for (const item of after) {
    const was = old.get(item.backend_key);
    old.delete(item.backend_key);
    if (!was) lines.push("新增应用 " + item.backend_key);
    else if (bare(was) !== bare(item)) lines.push("应用 " + item.backend_key + " 有变化");
  }
  for (const [key, item] of old) lines.push("去掉应用 " + key + (item.api_asset_id ? "（它接着 API，去不掉）" : ""));
  return lines;
}

const pauses = {
  GENERATION_CONFLICT: "网关的代次和 Fabric 记的不同。向网关负责人核实后恢复。",
  IDENTITY_REJECTED: "网关不认 Fabric 的身份。网关负责人处理好以后恢复。",
};
export const pauseWords = reason => reason === "GENERATION_UNCERTAIN" ? settlingWords
  : pauses[reason] || "需要向网关负责人核实后恢复（" + reason + "）。";

export const scopeWords = backend => backend.path_prefixes.join("、") + "；" +
  (backend.methods.length ? backend.methods.join(" ") : "所有方法");

export const handwrittenCount = backend => backend.handwritten_routes.reduce((sum, route) => sum + route.methods.length, 0);

export const addressOf = (base, key) => base ? base + "/" + key : "";

export const ingressName = target => environmentName(target.environment) + "入口";

// freeBackends lists the applications of the targets of an environment that
// are not connected to an API yet.
export const freeBackends = (targets, environment) => targets.filter(target => target.environment === environment)
  .flatMap(target => target.backends.filter(backend => !backend.api_asset_id).map(backend => ({ target, backend })));
