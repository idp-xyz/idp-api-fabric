import { api, badge, button, card, empty, fill, field, loading, node, segment } from "./workbench.js";

const classifications = { COMPATIBLE: "兼容", RISKY: "有风险", UNKNOWN: "无法判断", BREAKING: "破坏性" };

const verdict = classification => badge(classification, classifications[classification] || classification);

// compareSection compares the revision with another one of the asset, as the
// comparator says when asked now. It is not a check: a release rests on a
// check, and on a check that compared against the revision a slot replaces.
export function compareSection({ path, revision, others, signal }) {
  const box = card("兼容性比较", { iconName: "compare", className: "comparison-card" });
  if (!others.length) {
    box.append(empty("此资产没有其他修订可以比较。"));
    return box;
  }
  const baseline = node("select");
  const ordered = others.toSorted((a, b) => b.revision_sequence - a.revision_sequence);
  fill(baseline, ordered, "revision_id", item => "#" + item.revision_sequence);
  const earlier = ordered.find(item => item.revision_sequence < revision.revision_sequence);
  if (earlier) baseline.value = earlier.revision_id;
  const compare = button("比较", "secondary", "compare");
  const controls = node("div", "", "control-row");
  controls.append(field("基线修订", baseline, "compare-baseline"), compare);
  const result = node("div", "", "comparison");
  result.setAttribute("aria-live", "polite");
  box.append(controls, node("p", "比较两个修订的契约，不是检查结论。准备 Release 以检查为准；替换另一修订已发布的 Release 时，检查须以那个修订为对比基线。",
    "hint"), result);

  let request;
  compare.onclick = async () => {
    request?.abort();
    request = new AbortController();
    const current = AbortSignal.any([request.signal, signal]);
    const chosen = ordered.find(item => item.revision_id === baseline.value);
    compare.disabled = true;
    result.replaceChildren(loading("正在比较…"));
    try {
      const comparison = await api(path + "/compatibility?baseline_revision_id=" + segment(baseline.value), { signal: current });
      if (current.aborted) return;
      const summary = node("p", "", "verdict");
      summary.dataset.state = comparison.classification;
      summary.append(node("span", "修订 #" + chosen.revision_sequence + " → #" + revision.revision_sequence + "：", "verdict-pair"),
        verdict(comparison.classification), node("span", comparison.tool.name + " " + comparison.tool.version, "muted"));
      const parts = [summary];
      if (!comparison.changes.length) {
        parts.push(empty("没有发现变化。"));
      } else {
        const changes = node("ul", "", "changes");
        for (const change of comparison.changes) {
          const entry = node("li");
          entry.append(verdict(change.classification), node("span", change.code, "rule"));
          if (change.pointer) entry.append(node("code", change.pointer, "digest pointer"));
          changes.append(entry);
        }
        parts.push(changes);
      }
      if (comparison.truncated) parts.push(node("p", "变化太多，只列出了一部分。", "hint"));
      result.replaceChildren(...parts);
    } catch (error) {
      if (!current.aborted) result.replaceChildren(node("p", error.message, "notice error"));
    } finally {
      if (!current.aborted) compare.disabled = false;
    }
  };
  return box;
}

// What a change the comparator names means to whoever publishes.
const changeTexts = {
  OPERATION_ADDED: "新增接口", OPERATION_REMOVED: "删掉接口", OPERATION_CHANGED: "接口的设置有变化",
  OPERATION_DIRECTION_CHANGED: "消息的收发方向变了",
  PATH_ADDED: "新增路径", PATH_REMOVED: "删掉路径", PATH_MAY_OVERLAP: "新增的路径可能和原有路径重叠",
  PATH_REFERENCE_CHANGED: "路径的引用有变化", PATH_SETTINGS_CHANGED: "路径的公共设置有变化", PATHS_EXTENSION_CHANGED: "路径列表的扩展字段有变化",
  PARAMETER_REQUIRED: "参数变成了必填", OPTIONAL_PARAMETER: "新增可选参数", PARAMETER_CHANGED: "参数有变化",
  PARAMETER_REFERENCE_OR_DUPLICATE: "参数用了引用或有重复，无法比较",
  REQUEST_BODY_REQUIRED: "请求体变成了必填", OPTIONAL_REQUEST_BODY: "新增可选的请求体", REQUEST_BODY_CHANGED: "请求体有变化",
  REQUEST_CONTENT_CHANGED: "请求的内容格式有变化", REQUEST_SCHEMA_TIGHTENED: "请求字段的要求变严了",
  RESPONSE_CHANGED: "返回内容有变化", RESPONSE_ENUM_EXPANDED: "返回值多了新的枚举值", ERROR_RESPONSE_CHANGED: "错误返回有变化",
  SECURITY_CHANGED: "认证方式有变化", PROVIDER_AUTH_CHANGED: "调用提供方的认证方式有变化", COMPONENTS_CHANGED: "共用的结构定义有变化",
  DOCUMENT_CHANGED: "契约的其他内容有变化", DOCUMENT_UNSUPPORTED: "这种契约写法无法比较",
  REFERENCE_FILES_CHANGED: "引用的文件有变化", REFERENCE_CLOSURE_UNVERIFIED: "引用没能核对完整",
  CHANNEL_ADDED: "新增通道", CHANNEL_REMOVED: "删掉通道", CHANNEL_ADDRESS_CHANGED: "通道地址变了", CHANNEL_CHANGED: "通道有变化",
};

const methods = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);
const unescaped = part => part.replaceAll("~1", "/").replaceAll("~0", "~");

// changeWords says one change in words: what kind it is, what changed and on
// which interface.
export function changeWords(change) {
  const added = /ADDED|OPTIONAL/.test(change.code);
  const [tag, tone] = change.classification === "BREAKING" ? ["不兼容", "break"] :
    change.classification === "COMPATIBLE" ? (added ? ["新增", "add"] : ["修改", "edit"]) : ["需确认", "edit"];
  const [, section, name, method, ...rest] = (change.pointer || "").split("/");
  let where = "";
  if ((section === "paths" || section === "channels" || section === "operations") && name) {
    where = (methods.has(method) ? method.toUpperCase() + " " : "") + unescaped(name);
    const last = rest.at(-1);
    if (rest[0] === "responses" && rest[1]) where += " 的 " + unescaped(rest[1]) + " 返回";
    else if (rest[0] === "parameters" && last && last !== "parameters") where += " 的参数 " + unescaped(last);
  }
  return { tag, tone, text: changeTexts[change.code] || change.code, where };
}
