// What the portal decides about an asset's description and lifecycle without
// a page. Tested by testdata/asset_test.mjs.

export const lifecycleWords = { EXPERIMENTAL: "试用", STABLE: "正式", DEPRECATED: "已弃用", RETIRED: "已下线" };

// The mark an API carries where it is listed: only an end is worth saying.
export const endedWords = asset => asset.lifecycle === "DEPRECATED" || asset.lifecycle === "RETIRED" ? lifecycleWords[asset.lifecycle] : "";

export const retired = asset => asset.lifecycle === "RETIRED";

// A retired API takes no new work, whatever roles the caller holds.
export const permittedOn = (permissions, asset) => retired(asset) ? { ...permissions, author: false, publisher: false } : permissions;

// The lifecycle moves there are from each, besides retiring.
const moves = {
  EXPERIMENTAL: [["STABLE", "设为正式"], ["DEPRECATED", "弃用"]],
  STABLE: [["EXPERIMENTAL", "退回试用"], ["DEPRECATED", "弃用"]],
  DEPRECATED: [["DEPRECATED", "修改弃用说明"], ["STABLE", "恢复为正式"]],
  RETIRED: [["STABLE", "恢复为正式"], ["EXPERIMENTAL", "恢复为试用"], ["DEPRECATED", "恢复为已弃用"]],
};
export const movesFrom = lifecycle => (moves[lifecycle] || []).map(([to, label]) => ({ to, label }));

// changeBody is the request of a lifecycle change. A reason is one line.
export function changeBody(to, { reason = "", sunset = "", replacement = "", gatewayRemoved = false } = {}) {
  const body = { lifecycle: to };
  if (to !== "DEPRECATED" && to !== "RETIRED") return body;
  const words = reason.replace(/\s+/g, " ").trim();
  if (words) body.reason = words;
  if (sunset) body.sunset_date = sunset;
  if (replacement) body.replacement_api_asset_id = replacement;
  if (to === "RETIRED" && gatewayRemoved) body.gateway_routes_removed = true;
  return body;
}

// The server counts days in UTC.
export const today = (now = new Date()) => now.toISOString().slice(0, 10);

// descriptionBody is the whole description, which a change replaces.
export function descriptionBody({ name, domain, responsible, contact }) {
  const body = { display_name: name.trim(), domain_key: domain.trim() };
  if (responsible?.subject) body.responsible = responsible;
  const words = contact.replace(/\s+/g, " ").trim();
  if (words) body.contact = words;
  return body;
}

// Only what was registered by mistake is removed: nothing was ever imported.
// Whoever cannot read the drafts is not offered it.
export const removable = asset => Boolean(asset.overview) && !asset.overview.latest_revision;

// The APIs that can be named as the replacement of one: any other of its
// product that the caller sees and that is not retired, and the one named
// already, which stays though it was retired since.
export const replacements = (items, asset) => items.map(item => item.asset)
  .filter(other => other.api_asset_id !== asset.api_asset_id &&
    (!retired(other) || other.api_asset_id === asset.lifecycle_detail?.replacement_api_asset_id));

// The notice every reader of a contract is shown, or nothing.
export function endNotice(asset) {
  if (!endedWords(asset)) return null;
  const detail = asset.lifecycle_detail || {};
  const parts = [retired(asset) ? "这个 API 已下线，不再接受新的导入、检查和发布。" : "这个 API 已弃用，请不要再新接入。"];
  if (detail.reason) parts.push("原因：" + detail.reason.replace(/[。.]$/, "") + "。");
  if (detail.sunset_date && !retired(asset)) parts.push("计划 " + detail.sunset_date + " 下线。");
  return { text: parts.join(""), replacement: detail.replacement_api_asset_id || "" };
}

// What is said of a replacement that was retired after it was named, in place
// of advising it. Nothing while it serves, or when it is not known.
export const goneReplacement = other => other && retired(other) ? ["替代它的 ", " 也已下线。"] : null;

// announcementDraft is what the users of an API are told of its deprecation or
// retirement, to be gone over before it is sent.
export function announcementDraft(asset, successor = "") {
  const detail = asset.lifecycle_detail || {};
  const gone = retired(asset);
  const day = detail.sunset_date;
  return {
    kind: gone ? "RETIREMENT" : "DEPRECATION",
    // The API is named wherever the title is shown.
    title: gone ? "已下线" : day ? "计划 " + day + " 下线" : "已弃用，请不要再新接入",
    body: [
      gone ? "这个 API 已下线，不再提供服务。" : "这个 API 已弃用，请不要再新接入；已经接入的请安排迁移。",
      detail.reason && "原因：" + detail.reason,
      successor && "请改用：" + successor,
    ].filter(Boolean).join("\n"),
    ...!gone && day && { effectiveOn: day },
  };
}

const same = (a, b) => Boolean(a && b) && a.issuer === b.issuer && a.subject === b.subject;

// Who can be chosen as responsible: nobody, the caller, whoever is named now
// and the members where the caller may list them. Without the list the
// caller can also name an account, which the server holds to membership.
export function responsibleChoices({ self, current, members }) {
  const people = [];
  const add = who => {
    if (who && !people.some(one => same(one, who))) people.push(who);
  };
  add(current);
  if (self && (!members || members.some(one => same(one, self)))) add(self);
  members?.forEach(add);
  return { people, typed: !members };
}
