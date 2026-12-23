// What the pages about who uses an API, and about telling them of changes,
// decide without a page. Tested by testdata/usage_test.mjs.
import { environmentName } from "./board-model.js";

export const grantStatusWords = { REQUESTED: "待处理", APPROVED: "已同意", REJECTED: "已拒绝", WITHDRAWN: "已撤回", ENDED: "已结束" };
export const grantActionWords = { APPROVE: "同意", REJECT: "拒绝", WITHDRAW: "撤回", END: "结束" };
export const kindWords = { CHANGE: "变更", DEPRECATION: "弃用", RETIREMENT: "下线", MAINTENANCE: "维护" };

// The order rows are first shown in: what waits, then what holds, then what is over.
export const statusRank = status => ["REQUESTED", "APPROVED", "REJECTED", "WITHDRAWN", "ENDED"].indexOf(status);

export const needsNote = action => action === "REJECT" || action === "END";

// lastWord is what was said at the newest step of a grant.
export function lastWord(grant) {
  if (grant.status === "ENDED") return grant.end_reason ? "结束原因：" + grant.end_reason : "";
  if (!grant.decision_note) return "";
  return (grant.status === "REJECTED" ? "拒绝原因：" : "说明：") + grant.decision_note;
}

export const changedAt = grant => grant.ended_at || grant.decided_at || grant.requested_at;

// whoToAsk names the people of an API to turn to. The asset does not yet say
// who is responsible for it, so nothing is shown.
export function whoToAsk() {
  return "";
}

export const gatekeeperSentence = "Fabric 里同意了，还要请 Gatekeeper 管理员给这个客户端开通，之后才能调用。";

// provisioningText is what is sent to the Gatekeeper administrator.
export function provisioningText(grant) {
  return [
    "请在 Gatekeeper 给下面的客户端开通调用：",
    "使用方：" + grant.consumer.name,
    "客户端号：" + (grant.consumer.client_id || "（未填）"),
    "API：" + grant.asset_name + "（" + grant.product_name + "）",
    "环境：" + environmentName(grant.environment),
    "用途：" + grant.purpose,
  ].join("\n");
}

export function announcementText(announcement, apiName, link) {
  return [
    "【" + kindWords[announcement.kind] + "公告】" + apiName + "：" + announcement.title,
    announcement.effective_on && "生效日期：" + announcement.effective_on,
    announcement.body,
    link && "详情和确认：" + link,
  ].filter(Boolean).join("\n");
}

// timeline merges announcements and published versions, newest first. While
// older versions are still unread, announcements older than the oldest one
// read wait for them, so that a later page adds only below.
export function timeline(announcements, releases, more) {
  const items = [
    ...releases.map(release => ({ key: "v." + release.release_id, at: release.first_published_at, release })),
    ...announcements.map(announcement => ({ key: "n." + announcement.announcement_id, at: announcement.published_at, announcement })),
  ];
  const floor = more && releases.length ? Math.min(...releases.map(release => Date.parse(release.first_published_at))) : -Infinity;
  return items.filter(item => Date.parse(item.at) >= floor).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

// countWords says how many changes of each kind a comparison found. "新增" of
// the server takes in what only became looser.
export function countWords(changes) {
  return [["不兼容", changes.breaking], ["新增或放宽", changes.added], ["其他", changes.other]]
    .filter(([, count]) => count).map(([word, count]) => word + " " + count).join(" · ") || "接口没有变化";
}

export function releaseSummary(release) {
  const { changes } = release;
  if (changes.status === "FIRST") return "第一个发布的版本";
  if (changes.status === "WITHHELD") return "访问已阻断，不提供改动";
  return countWords(changes);
}

// decidesIn says whether the caller decides who uses the APIs of a workspace,
// or of any workspace of the product where none is named.
export function decidesIn(caller, workspaceID) {
  if (!caller) return false;
  return caller.roles.includes("product_owner") || caller.workspaces.some(workspace =>
    (!workspaceID || workspace.workspace_id === workspaceID) && workspace.roles.includes("workspace_maintainer"));
}

export function publishesIn(caller, workspaceID) {
  return decidesIn(caller, workspaceID) || Boolean(caller?.workspaces.some(workspace =>
    (!workspaceID || workspace.workspace_id === workspaceID) && workspace.roles.includes("internal_publisher")));
}
