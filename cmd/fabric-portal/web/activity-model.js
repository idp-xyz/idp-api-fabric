// What the activity view decides without a page: how the pages of several
// products become one list, what each entry says, which publication can be
// gone back from and what the filters ask. Tested by testdata/views_test.mjs.
import { checkReading } from "./checks.js";
import { environmentName, isIngress } from "./board-model.js";
import { readRange, resolveRange, writeRange } from "./date-model.js";
import { personName } from "./person-model.js";
import { pooled } from "./pool.js";
import { routeFailure, setFailure } from "./publish.js";

export const activityKinds = {
  PUBLICATION_CHANGED: "发布和撤下",
  REVISION_IMPORTED: "导入",
  CHECK_COMPLETED: "检查",
  RELEASE_PREPARED: "生成版本",
  ROUTE_FAILED: "路由出错",
};

// An instant to the microsecond, which the server keeps and Date does not.
const instant = item => Date.parse(item.occurred_at) * 1000 +
  Number((/\.\d{3}(\d*)/.exec(item.occurred_at)?.[1] || "").padEnd(3, "0").slice(0, 3));

const stuckList = "列表分页无法继续，请刷新后重试。";

// activityFeed makes one list of the streams of several sources, newest first,
// and reads each only as far as the page asked for needs. fetch(source, token,
// signal) answers { items, next_page_token }, items newest first.
//
// An entry is placed only while every stream with more has one read and not
// yet placed, so what is once placed never moves: pages neither repeat nor
// skip. Of one instant the entries of an earlier source come first. A source
// that fails before anything was read of it is left out; one that fails later
// holds back what is older than what was read. One that may not be read at all
// (403, 404) is left out as a whole.
export function activityFeed(sources, fetch) {
  const streams = sources.map(source => ({ source, items: [], at: 0, token: "", done: false, read: false, error: "", denied: false, empty: 0 }));
  const seen = new Set();
  let placed = [];

  function restart() {
    placed = [];
    for (const stream of streams) stream.at = 0;
  }

  async function readOn(stream, signal) {
    try {
      const page = await fetch(stream.source, stream.token, signal);
      // A call given up on appends nothing: a later one reads this page again.
      if (signal?.aborted) return;
      const next = page.next_page_token || "";
      stream.empty = page.items.length ? 0 : stream.empty + 1;
      if (next && (next === stream.token || stream.empty > 20)) throw new Error(stuckList);
      for (const item of page.items) {
        if (seen.has(item.activity_id)) continue;
        seen.add(item.activity_id);
        stream.items.push(item);
      }
      Object.assign(stream, { token: next, done: !next, read: true });
    } catch (error) {
      if (signal?.aborted) return;
      if (error.status === 403 || error.status === 404) {
        Object.assign(stream, { denied: true, done: true, items: [] });
        restart();
      } else stream.error = error.message;
    }
  }

  const waiting = stream => !stream.done && stream.at >= stream.items.length;

  return {
    // page answers the entries of one page, or of the last one where the list
    // ends before it.
    async page(index, size, signal) {
      while (placed.length <= (index + 1) * size) {
        const unread = streams.filter(stream => waiting(stream) && !stream.error);
        if (unread.length) {
          await pooled(unread, stream => readOn(stream, signal));
          signal?.throwIfAborted();
          continue;
        }
        if (streams.some(stream => waiting(stream) && stream.read)) break;
        let newest;
        for (const stream of streams) {
          if (stream.at < stream.items.length && (!newest || instant(stream.items[stream.at]) > instant(newest.items[newest.at]))) {
            newest = stream;
          }
        }
        if (!newest) break;
        placed.push(newest.items[newest.at++]);
      }
      const at = Math.max(0, Math.min(index, Math.ceil(placed.length / size) - 1));
      return { index: at, items: placed.slice(at * size, (at + 1) * size), more: placed.length > (at + 1) * size };
    },
    // The entries placed so far: all there is from the newest down to the last.
    placed: () => placed,
    sources: () => streams.map(({ source, error, read, denied }) => ({ source, error, read, denied })),
    // retry has the failed streams read again by the next page asked for.
    retry() {
      if (streams.some(stream => stream.error && !stream.read)) restart();
      for (const stream of streams) stream.error = "";
    },
  };
}

const checks = { PASS: "检查通过", WARN: "检查有警告", FAIL: "检查没通过", UNKNOWN: "检查没有全部得出结论", NOT_RUN: "检查没有执行" };

export const fallbackPlace = destination => environmentName(destination.environment) +
  (destination.kind === "GATEWAY_ROUTE" ? "网关" : isIngress(destination) ? "入口" : "文档");

// activityWords is the sentence of an entry, after the name of its API and
// beside the column that says where, with what its icon is and whether it is a
// fault.
export function activityWords(item) {
  const version = item.version || "一个版本";
  const draft = item.revision_sequence ? "草稿 " + item.revision_sequence : "一个草稿";
  const why = item.reason ? "，原因：" + item.reason : "";
  if (item.kind === "REVISION_IMPORTED") return { icon: "import", text: "导入了" + draft };
  if (item.kind === "CHECK_COMPLETED") {
    const failed = item.check_status === "FAIL";
    return { icon: failed ? "alert" : "check", text: draft + " " + (checks[item.check_status] || "检查完成"), bad: failed };
  }
  if (item.kind === "RELEASE_PREPARED") return { icon: "release", text: item.version ? "生成了版本 " + version : "生成了一个版本" };
  // The routes of an ingress go in as one set, so none of them is named.
  if (item.kind === "ROUTE_FAILED" && !item.route_operation_id && item.destination && isIngress(item.destination)) {
    return { icon: "alert", bad: true, text: version + " 没有换上入口" + (item.reason ? "：" + setFailure(item.reason) : "") };
  }
  if (item.kind === "ROUTE_FAILED") {
    return {
      icon: "alert", bad: true,
      text: version + " 有一条路由没生效" + (item.route_operation_id ? "（" + item.route_operation_id + "）" : "") +
        (item.reason ? "：" + routeFailure(item.reason) : ""),
    };
  }
  const before = item.previous_version && item.previous_version !== item.version ? "，替换 " + item.previous_version : "";
  const texts = {
    ACTIVATE: "发布了 " + version + before,
    // A withdrawal names no release of its own, only the one it took down.
    WITHDRAW: "撤下了 " + (item.version || item.previous_version || "一个版本"),
    RESTORE: "恢复了 " + version,
    // The set of an ingress is sent again as a whole.
    RESUBMIT: item.destination && isIngress(item.destination) ? "重新提交了 " + version : "重试 " + version + " 没生效的路由",
    REDELIVER: "重新下发了 " + version,
  };
  const text = (texts[item.action] || "改动了发布").replace(/ ?一个版本 ?/, "一个版本");
  return { icon: item.action === "WITHDRAW" ? "stop" : "publish", text: text + why };
}

// activityParts is the same sentence taken apart, for a table wide enough to
// give each piece a column: what was done, to which version or draft, and what
// else the entry says. summary is the counts of its check, where they are known.
export function activityParts(item, summary) {
  const version = item.version || item.previous_version || "";
  const draft = item.revision_sequence ? "草稿 " + item.revision_sequence : "";
  const why = item.reason ? "原因：" + item.reason : "";
  if (item.kind === "REVISION_IMPORTED") return { did: "导入", ref: draft, note: "" };
  if (item.kind === "CHECK_COMPLETED") {
    const counts = item.check_status === "UNKNOWN" && summary ? checkReading({ status: item.check_status, summary }).label : "";
    return { did: checks[item.check_status] || "检查完成", ref: draft, note: counts || checkNotes[item.check_status] || "" };
  }
  if (item.kind === "RELEASE_PREPARED") return { did: "生成版本", ref: version, note: "" };
  if (item.kind === "ROUTE_FAILED") {
    const route = item.route_operation_id ? "路由 " + item.route_operation_id : "";
    return { did: "路由没生效", ref: version, note: [route, item.reason && routeFailure(item.reason)].filter(Boolean).join("：") };
  }
  const replaced = item.action === "ACTIVATE" && item.previous_version && item.previous_version !== item.version
    ? "替换 " + item.previous_version : "";
  return { did: actionNames[item.action] || "改动发布", ref: version, note: [replaced, why].filter(Boolean).join("，") };
}

const actionNames = { ACTIVATE: "发布", WITHDRAW: "撤下", RESTORE: "恢复", RESUBMIT: "重试路由", REDELIVER: "重新下发" };
const checkNotes = { FAIL: "有规则没通过", WARN: "通过，但有要留意的项", UNKNOWN: "有规则没有执行" };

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

// peopleOf lists the principals as [key, name], one of each, the caller first
// and the others by name.
export function peopleOf(principals, self) {
  const found = new Map();
  for (const principal of principals) if (principal) found.set(personKey(principal), principal);
  const among = [...found.values()];
  const mine = personKey(self);
  return [...found].map(([key, who]) => [key, personName(who, self, among)])
    .sort((a, b) => (b[0] === mine) - (a[0] === mine) || a[1].localeCompare(b[1], "zh-CN"));
}

// What the address says of the filters: without a range it is the last 30
// days, and range=all all of them.
const activityDefaults = { kind: "", by: "", issuer: "", range: { preset: "30d" } };

export function readFilters(query) {
  const named = query.range || query.since || query.until;
  return {
    kind: Object.hasOwn(activityKinds, query.kind || "") ? query.kind : "",
    by: query.by || "",
    issuer: query.by && query.issuer || "",
    range: query.range === "all" ? null : named && readRange(query) || { ...activityDefaults.range },
  };
}

export function writeFilters({ kind, by, issuer, range }) {
  const written = range ? writeRange(range) : { range: "all" };
  if (written.range === activityDefaults.range.preset) written.range = "";
  return { kind, by, issuer, ...written };
}

const isDefaultRange = range => range?.preset === activityDefaults.range.preset;

export function filterCount(filters, asset) {
  return [asset, filters.kind, filters.by, !isDefaultRange(filters.range)].filter(Boolean).length;
}

// requestParams is what of the filters listProductActivity takes.
export function requestParams(filters, asset, now = new Date()) {
  const params = new URLSearchParams();
  if (asset) params.set("api_asset_id", asset);
  if (filters.kind) params.set("kind", filters.kind);
  const { since, before } = resolveRange(filters.range, now);
  if (since) params.set("occurred_since", since.toISOString());
  if (before) params.set("occurred_before", before.toISOString());
  if (filters.by) params.set("performed_by_subject", filters.by);
  if (filters.issuer) params.set("performed_by_issuer", filters.issuer);
  return params;
}
