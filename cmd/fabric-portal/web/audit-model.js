// What the audit records say, without a page.
import { readRange, resolveRange, writeRange } from "./date-model.js";

// What Fabric records, in words, by kind. A read is recorded only when it is
// refused. An action not named here is shown by its code alone.
export const actionGroups = [
  ["产品与工作区", {
    "product.register": "登记产品", "product.read": "读取产品", "product.change_brand": "修改产品品牌",
    "workspace.manage": "管理工作区", "workspace.read": "读取工作区",
  }],
  ["成员与角色", {
    "member.grant": "授予成员资格", "member.revoke": "结束成员资格", "member.read": "读取成员",
    "product_role.grant": "授予产品角色", "product_role.revoke": "撤销产品角色", "product_role.read": "读取产品角色",
  }],
  ["受众配置", {
    "audience_config.configure": "添加受众配置", "audience_config.change": "修改受众配置",
    "audience_config.remove": "移除受众配置", "audience_config.read": "读取受众配置",
  }],
  ["API 与版本", {
    "asset.create": "登记 API", "asset.read": "读取 API", "asset.search": "搜索 API",
    "revision.create": "导入修订", "revision.read": "读取修订", "revision.check": "运行检查", "review.read": "读取历史评审",
    "release.prepare": "准备版本", "release.read": "读取版本出处", "release.download": "下载版本制品",
  }],
  ["发布", {
    "publication.target.create": "登记发布目标", "publication.target.read": "读取发布目标",
    "publication.activate": "发布", "publication.withdraw": "撤下发布", "publication.restore": "恢复发布",
    "publication.resubmit": "重提网关路由", "publication.redeliver": "重新下发网关路由",
    "publication.gateway_target.create": "登记网关目标", "publication.gateway_target.configure": "更新网关路由表",
    "publication.gateway_target.resume": "恢复网关目标",
    "publication.read": "读取发布", "publication.history": "读取发布历史", "publication.download": "下载已发布制品",
  }],
  ["安全与审计", {
    "security.block": "阻断访问", "security.unblock": "解除阻断", "security.block.read": "读取访问阻断",
    "audit.search": "查询审计记录",
  }],
];

export const actionWords = Object.fromEntries(actionGroups.flatMap(([, actions]) => Object.entries(actions)));

export const outcomeWords = { SUCCEEDED: "成功", DENIED: "被拒绝" };

// Every resource_type the server records.
export const resourceWords = {
  Product: "产品", Workspace: "工作区", Member: "成员资格", RoleAssignment: "产品角色",
  ProductAudienceConfig: "受众配置", APIAsset: "API", ContractRevision: "契约修订", ContractRelease: "版本",
  CheckRun: "检查记录", Review: "历史评审", PublicationTarget: "发布目标", PublicationSlot: "发布槽位",
  AccessBlock: "访问阻断", AuditRecord: "审计记录",
};

export const patterns = {
  action: /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/,
  resourceType: /^[A-Za-z][A-Za-z0-9]*$/,
  resourceID: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
};

// The filters, by their names in the address and in the request.
const text = [
  ["action", "action", 64], ["outcome", "outcome", 9], ["actor", "actor_subject", 255], ["issuer", "actor_issuer", 255],
  ["correlation", "correlation_id", 255], ["type", "resource_type", 64], ["resource", "resource_id", 36],
];

// readFilters takes the filters of an address. What the server would refuse
// is left out.
export function readFilters(query) {
  const filters = { range: readRange(query) };
  for (const [name, , length] of text) filters[name] = (query[name] || "").trim().slice(0, length);
  if (!patterns.action.test(filters.action)) filters.action = "";
  if (!Object.hasOwn(outcomeWords, filters.outcome)) filters.outcome = "";
  if (!patterns.resourceType.test(filters.type)) filters.type = "";
  if (!patterns.resourceID.test(filters.resource)) filters.resource = "";
  return filters;
}

export function writeFilters(filters) {
  return { ...writeRange(filters.range), ...Object.fromEntries(text.map(([name]) => [name, filters[name]])) };
}

// filterCount is how many filters are in force. The issuer comes with the
// actor, and counts on its own only where there is none.
export function filterCount(filters) {
  return ["range", "action", "outcome", "actor", "correlation", "type", "resource"].filter(name => filters[name]).length +
    (filters.issuer && !filters.actor ? 1 : 0);
}

// requestParams are the parameters of listAuditRecords. A relative time range
// is taken from now, so they are made once for the pages of one search.
export function requestParams(filters, now = new Date()) {
  const params = new URLSearchParams();
  for (const [name, parameter] of text) {
    const value = filters[name];
    if (value) params.set(parameter, name === "resource" ? value.toLowerCase() : value);
  }
  const { since, before } = resolveRange(filters.range, now);
  if (since) params.set("recorded_since", since.toISOString());
  if (before) params.set("recorded_before", before.toISOString());
  return params;
}

const weekdays = "日一二三四五六";
const two = value => String(value).padStart(2, "0");

// dayHeading is the day records are grouped under, "11 月 23 日 星期一".
export function dayHeading(at, now = new Date()) {
  return (at.getFullYear() === now.getFullYear() ? "" : at.getFullYear() + " 年 ") +
    (at.getMonth() + 1) + " 月 " + at.getDate() + " 日 星期" + weekdays[at.getDay()];
}

// clockTime is "13:00:11", for a row under a heading that says the day.
export const clockTime = at => two(at.getHours()) + ":" + two(at.getMinutes()) + ":" + two(at.getSeconds());

// stamp is "11-23 13:00:11", with the year when it is not the current one.
export function stamp(at, now = new Date()) {
  return (at.getFullYear() === now.getFullYear() ? "" : at.getFullYear() + "-") + two(at.getMonth() + 1) + "-" +
    two(at.getDate()) + " " + clockTime(at);
}
