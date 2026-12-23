// What a change the comparator names means to whoever publishes.
const changeTexts = {
  OPERATION_ADDED: "新增接口", OPERATION_REMOVED: "删掉接口", OPERATION_CHANGED: "接口的设置有变化",
  OPERATION_DIRECTION_CHANGED: "消息的收发方向变了",
  PATH_ADDED: "新增路径", PATH_REMOVED: "删掉路径", PATH_MAY_OVERLAP: "新增的路径可能和原有路径重叠",
  PATH_REFERENCE_CHANGED: "路径的引用有变化", PATH_SETTINGS_CHANGED: "路径的公共设置有变化", PATHS_EXTENSION_CHANGED: "路径列表的扩展字段有变化",
  PARAMETER_REQUIRED: "参数变成了必填", OPTIONAL_PARAMETER: "参数放宽（新增了可选参数，或必填改成可选）", PARAMETER_CHANGED: "参数有变化",
  PARAMETER_REFERENCE_OR_DUPLICATE: "参数用了引用或有重复，无法比较",
  REQUEST_BODY_REQUIRED: "请求体变成了必填", OPTIONAL_REQUEST_BODY: "请求体放宽（新增了可选的请求体，或必填改成可选）", REQUEST_BODY_CHANGED: "请求体有变化",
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
  const compatible = /OPTIONAL/.test(change.code) ? ["放宽", "add"] : /ADDED/.test(change.code) ? ["新增", "add"] : ["修改", "edit"];
  const [tag, tone] = change.classification === "BREAKING" ? ["不兼容", "break"] :
    change.classification === "COMPATIBLE" ? compatible : ["需确认", "edit"];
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
