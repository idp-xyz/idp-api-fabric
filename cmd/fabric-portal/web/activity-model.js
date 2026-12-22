// What the activity view decides without a page: how the pages of several
// products become one list, what each entry says, and which publication can
// be gone back from. Tested by testdata/views_test.mjs.
import { environmentName } from "./board-model.js";
import { routeFailure } from "./publish.js";

export const activityKinds = {
  PUBLICATION_CHANGED: "发布和撤下",
  REVISION_IMPORTED: "导入",
  CHECK_COMPLETED: "检查",
  RELEASE_PREPARED: "生成版本",
  ROUTE_FAILED: "路由出错",
};

const time = item => Date.parse(item.occurred_at);

// mergeActivity makes one list of the streams of several products, newest
// first. Each stream is {items, more}: items newest first as read so far, more
// while older ones are still unread. Nothing is shown that is older than the
// last item read of a stream with more, for an unread one of it could come
// before. next names the streams to read further, and held counts what was
// read and is not yet shown.
export function mergeActivity(streams) {
  const last = streams.map(stream => !stream.more ? -Infinity : stream.items.length ? time(stream.items.at(-1)) : Infinity);
  const horizon = Math.max(-Infinity, ...last);
  const seen = new Set();
  const all = [];
  for (const stream of streams) {
    for (const item of stream.items) {
      if (seen.has(item.activity_id)) continue;
      seen.add(item.activity_id);
      all.push(item);
    }
  }
  const items = all.filter(item => time(item) >= horizon).sort((a, b) => time(b) - time(a));
  const next = streams.flatMap((stream, index) => stream.more && last[index] === horizon ? [index] : []);
  return { items, next, held: all.length - items.length };
}

const checks = { PASS: "检查通过", WARN: "检查有警告", FAIL: "检查没通过", UNKNOWN: "检查没有全部得出结论", NOT_RUN: "检查没有执行" };

export const fallbackPlace = destination => environmentName(destination.environment) +
  (destination.kind === "GATEWAY_ROUTE" ? "网关" : "文档");

// activityWords is the sentence of an entry, after the name of its API, with
// what its icon is and whether it is a fault.
export function activityWords(item, place = "") {
  const where = place || (item.destination ? fallbackPlace(item.destination) : "");
  const version = item.version || "一个版本";
  const draft = item.revision_sequence ? "草稿 " + item.revision_sequence : "一个草稿";
  const why = item.reason ? "，原因：" + item.reason : "";
  if (item.kind === "REVISION_IMPORTED") return { icon: "import", text: "导入了" + draft };
  if (item.kind === "CHECK_COMPLETED") {
    const failed = item.check_status === "FAIL";
    return { icon: failed ? "alert" : "check", text: draft + " " + (checks[item.check_status] || "检查完成"), bad: failed };
  }
  if (item.kind === "RELEASE_PREPARED") return { icon: "release", text: item.version ? "生成了版本 " + version : "生成了一个版本" };
  if (item.kind === "ROUTE_FAILED") {
    return {
      icon: "alert", bad: true,
      text: version + " 在" + where + "有一条路由没生效" + (item.route_operation_id ? "（" + item.route_operation_id + "）" : "") +
        (item.reason ? "：" + routeFailure(item.reason) : ""),
    };
  }
  const before = item.previous_version && item.previous_version !== item.version ? "，替换 " + item.previous_version : "";
  const texts = {
    ACTIVATE: "把 " + version + " 发到" + where + before,
    // A withdrawal names no release of its own, only the one it took down.
    WITHDRAW: "从" + where + "撤下了 " + (item.version || item.previous_version || "一个版本"),
    RESTORE: "在" + where + "恢复了 " + version,
    RESUBMIT: "重试 " + version + " 在" + where + "没生效的路由",
    REDELIVER: "把 " + version + " 重新下发到" + where,
  };
  const text = (texts[item.action] || "改动了" + where).replace(/ ?一个版本 ?/, "一个版本");
  return { icon: item.action === "WITHDRAW" ? "stop" : "publish", text: text + why };
}

// canGoBack says whether an entry is the one to go back from: the newest of
// its destination in the list, one that replaced another version, and still in
// effect there.
export function canGoBack(item, items, servedID) {
  if (item.kind !== "PUBLICATION_CHANGED" || !item.destination || !["ACTIVATE", "RESTORE"].includes(item.action)) return false;
  if (!item.previous_version || item.previous_version === item.version || !item.release_id || servedID !== item.release_id) return false;
  return items.find(other => other.kind === "PUBLICATION_CHANGED" && other.api_asset_id === item.api_asset_id &&
    other.destination?.target_id === item.destination.target_id) === item;
}

export const personKey = principal => principal ? principal.issuer + "\n" + principal.subject : "";

// peopleOf lists who the entries read so far name.
export function peopleOf(items) {
  const found = new Map();
  for (const item of items) if (item.performed_by) found.set(personKey(item.performed_by), item.performed_by.subject);
  return [...found].sort((a, b) => a[1].localeCompare(b[1], "zh-CN"));
}

const dayNumber = date => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;

export function dayLabel(value, now = new Date()) {
  const date = new Date(value);
  const ago = dayNumber(now) - dayNumber(date);
  if (ago === 0) return "今天";
  if (ago === 1) return "昨天";
  return (date.getFullYear() === now.getFullYear() ? "" : date.getFullYear() + " 年 ") + (date.getMonth() + 1) + " 月 " + date.getDate() + " 日";
}
