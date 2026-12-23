// What the release board decides without a page: its columns, what a cell
// says, what can be dropped where, and what a batch takes. Tested by
// testdata/board_test.mjs.
import { inEffect, routeProgress, setProgress, suggestVersion } from "./publish.js";
import { checkReading } from "./checks.js";
import { comparers } from "./table-model.js";

const environments = ["sandbox", "test", "staging", "production"];
const environmentNames = { sandbox: "沙箱", test: "测试", staging: "预发", production: "生产" };
const audiences = ["internal", "partner", "public"];
const audienceNames = { internal: "文档", partner: "伙伴文档", public: "公开文档" };

export const environmentName = value => environmentNames[value] || value;
const rank = (order, value) => (order.indexOf(value) + 1) || order.length + 1;

export const external = asset => asset.origin === "EXTERNAL_PROVIDER";

// A gateway takes the calls, through the route target of an external provider
// API or the ingress target an own API is connected to (ADR-0010). Both take a
// destination or a placement.
export const isGateway = dest => dest.kind === "GATEWAY_ROUTE" || dest.kind === "GATEWAY_INGRESS";
export const isIngress = dest => dest.kind === "GATEWAY_INGRESS";

// backendOf is the application of an ingress target an API is connected to.
export const backendOf = (dest, assetID) => dest.backends?.find(backend => backend.api_asset_id === assetID);

export const servesAsset = (dest, assetID) => isIngress(dest) ? Boolean(backendOf(dest, assetID)) : dest.api_asset_id === assetID;

// Only an HTTP API of IDP is connected to an ingress.
export const connectable = asset => !external(asset) && (asset.api_kind || "HTTP") === "HTTP";

// columns are the destinations there are, by environment: the gateway, then
// one column for each audience a portal target is of. An environment with any
// destination has its gateway column, where an own API is connected from.
export function columns(destinations) {
  const found = new Map();
  for (const item of destinations) {
    const gateway = { key: "g:" + item.environment, kind: "GATEWAY", environment: item.environment, label: "网关" };
    gateway.name = environmentName(item.environment) + gateway.label;
    found.set(gateway.key, gateway);
    if (isGateway(item)) continue;
    const column = { key: "p:" + item.environment + ":" + item.audience, kind: item.kind, environment: item.environment,
      audience: item.audience, label: audienceNames[item.audience] || item.audience };
    column.name = environmentName(item.environment) + column.label;
    found.set(column.key, column);
  }
  return [...found.values()].sort((a, b) => rank(environments, a.environment) - rank(environments, b.environment) ||
    a.environment.localeCompare(b.environment) || (a.kind === "GATEWAY" ? 0 : rank(audiences, a.audience)) -
    (b.kind === "GATEWAY" ? 0 : rank(audiences, b.audience)));
}

// destinationsOf lists the destinations of one asset in one column.
export function destinationsOf(destinations, asset, column) {
  return destinations.filter(item => item.environment === column.environment && (column.kind === "GATEWAY"
    ? isGateway(item) && servesAsset(item, asset.api_asset_id) : item.kind === column.kind && item.audience === column.audience));
}

// applies says that an asset can be in effect at a destination at all: an
// external provider API is never in a partner or public portal.
const applies = (asset, dest) => isGateway(dest) || dest.audience === "internal" || !external(asset);

export const assetDestinations = (destinations, asset) => columns(destinations)
  .flatMap(column => destinationsOf(destinations, asset, column)).filter(dest => applies(asset, dest));

// A slot that holds or held a release.
const holds = placement => Boolean(placement && (placement.active_release_id || placement.visibility === "WITHDRAWN"));
const slotOf = (item, dest) => item.placements?.find(entry => entry.kind === dest.kind && entry.target_id === dest.target_id);

// presentTo leaves out, of the destinations of one column, those whose
// audience was removed where an asset has nothing and another takes its place.
export const presentTo = (item, dests) => !dests.some(dest => !dest.disabled) ? dests
  : dests.filter(dest => !dest.disabled || holds(slotOf(item, dest)));

export const itemDestinations = (destinations, item) => columns(destinations)
  .flatMap(column => presentTo(item, destinationsOf(destinations, item.asset, column))).filter(dest => applies(item.asset, dest));

// offered leaves off the board a destination whose audience was removed and
// where no API has anything.
export const offered = (items, destinations) => destinations.filter(dest => !dest.disabled ||
  items.some(item => holds(slotOf(item, dest))));

// publishable says that the portal publishes an asset to a destination: a
// gateway, and the internal portal of any.
export const publishable = dest => isGateway(dest) || dest.audience === "internal";

export function destinationName(dest, all = []) {
  const label = environmentName(dest.environment) + (dest.kind === "GATEWAY_ROUTE" ? "网关" : isIngress(dest) ? "入口"
    : audienceNames[dest.audience] || dest.audience);
  // An API is connected to one ingress of an environment at most.
  const twins = isIngress(dest) ? [] : all.filter(item => item.kind === dest.kind && item.environment === dest.environment &&
    (dest.kind === "PORTAL" ? item.audience === dest.audience : item.api_asset_id === dest.api_asset_id));
  if (twins.length < 2) return label;
  return label + "（" + (dest.kind === "PORTAL" ? dest.portal_key : dest.gateway_pool + " / " + dest.gateway_key) +
    (dest.disabled ? "，已停用" : "") + "）";
}

// targetName names one target where operators tell targets apart: the board's
// name of the destination, with the key.
export function targetName(target) {
  const gateway = Boolean(target.gateway_pool);
  const kind = target.backends ? "GATEWAY_INGRESS" : gateway ? "GATEWAY_ROUTE" : "PORTAL";
  return destinationName({ ...target, kind }) +
    "（" + (gateway ? target.gateway_pool + " / " + target.gateway_key : target.portal_key) + "）";
}

// liveAt says whether a place still gives callers something of the asset. An
// ingress does until its gateway was read to have taken the routes away.
export const liveAt = (dest, placement) => Boolean(placement?.active_release_id || isIngress(dest) && placement?.ingress?.in_effect_release_id);

// placementOf is where an asset stands on a destination: an empty slot where
// none is listed, or null where the caller cannot read slots.
// It carries what stands on the destination whether or not there is a slot: an
// access block of the whole asset there, and a removed audience.
export function placementOf(item, dest) {
  if (!item.placements) return null;
  // Fabric still has the release of a gateway whose routes were confirmed gone
  // when the API was retired; nothing is served there.
  const found = slotOf(item, dest);
  if (dest.kind === "GATEWAY_ROUTE" && found?.active_release_id && item.asset.lifecycle === "RETIRED" &&
    item.asset.lifecycle_detail?.gateway_routes_removed) {
    const { active_release_id: _, ...rest } = found;
    return { ...rest, visibility: "WITHDRAWN", blocked: false, confirmed: true };
  }
  const placement = found ||
    { kind: dest.kind, target_id: dest.target_id, generation: 0, visibility: "EMPTY", blocked: false };
  const whole = item.blocks?.some(block => block.target_id === dest.target_id && !block.release_id);
  return whole || dest.disabled ? { ...placement, blocked: placement.blocked || Boolean(whole), disabled: Boolean(dest.disabled) } : placement;
}

// The release a placement hands out, or none.
export const servedRelease = placement => placement && !placement.disabled &&
  (placement.visibility === "ACTIVE" || placement.kind === "GATEWAY_ROUTE") ? placement.active_release_id || "" : "";

// refusedClosures says that the gateway refused the set of the release a slot
// points at for routes written by hand that it would close: agreeing to them
// hands the same release over again.
export function refusedClosures(placement) {
  const latest = placement?.ingress?.latest_submission;
  return latest?.status === "REJECTED" && latest.release_id === placement.active_release_id
    ? (latest.problems || []).filter(item => item.reason === "handwritten_route_would_close") : [];
}

// nothingServed says why a destination has no version in effect.
export const nothingServed = placement => placement?.visibility === "WITHDRAWN" ? "已撤下" : "还没有版本";

export const unreadableVersion = "（版本号读不到）";

// releaseName names a release where a person reads it: the security roles are
// told what is in effect without its version.
export function releaseName(item, releaseID, placement) {
  const version = versionOf(item, releaseID, placement);
  return version === unreadableVersion ? "生效版本" : "版本 " + version;
}

export function versionOf(item, releaseID, placement) {
  if (placement?.active_release_id === releaseID && placement.version) return placement.version;
  const found = item.releases?.find(release => release.release_id === releaseID) ||
    item.placements?.find(entry => entry.active_release_id === releaseID && entry.version);
  return found?.version || (item.asset.overview?.latest_release?.release_id === releaseID ? item.asset.overview.latest_release.version : "") ||
    unreadableVersion;
}

// blockWords says what an access block does to a kind of destination. On a
// portal it hides what is there; on a gateway it only stops Fabric handing
// changes over, and what the gateway serves keeps being served (ADR-0009 §8).
export function blockWords(kind) {
  if (kind === "GATEWAY_ROUTE" || kind === "GATEWAY_INGRESS") {
    const state = "已停止提交";
    return {
      state, heading: state, empty: "还没有版本，" + state,
      refusal: "已停止向网关提交，需要安全评审人恢复", releaseRefusal: "这个版本在这里已停止向网关提交，需要安全评审人恢复",
      some: "有版本在这里已停止提交", record: "停止提交",
      standing: names => "在" + names + "已停止提交。",
      stop: {
        label: "停止向网关提交", submit: "确认停止提交",
        about: () => "Fabric 不再把这个 API 的变更提交给网关，还没送出的会取消，已经送出的照常完成；网关上正在服务的流量不受影响。" +
          (kind === "GATEWAY_INGRESS" ? "要停流量，由发布人在这里「撤下」。" : "要立刻停流量，请在网关控制台撤销或封禁。"),
        done: name => "已停止向网关提交 " + name + "；网关上正在服务的流量不受影响",
      },
      lift: { label: "恢复提交", one: "解除这条停止", submit: "确认恢复提交", done: "已恢复向网关提交" },
    };
  }
  const state = "已阻断访问";
  return {
    state, heading: "访问已阻断", empty: "还没有版本，" + state,
    refusal: "被访问阻断，需要安全评审人解除", releaseRefusal: "这个版本在这里被访问阻断，需要安全评审人解除",
    some: "有版本在这里被访问阻断", record: "阻断",
    standing: names => "在" + names + "的发布被访问阻断。",
    stop: {
      label: "紧急停止访问", submit: "确认停止访问",
      about: name => "这个发布目标上的 " + name + " 马上没人能打开。要由安全角色解除后，发布人再恢复。",
      done: name => "已停止访问 " + name,
    },
    lift: { label: "恢复访问", one: "解除这条阻断", submit: "确认解除", done: "已解除阻断" },
  };
}

// countWords says how much an ingress serves or takes: interfaces (method and
// path) where Fabric counts them, else the paths the gateway counts.
export const countWords = (operations, paths) => operations !== undefined ? operations + " 个接口"
  : paths !== undefined ? paths + " 个路径" : "";

// servedByHand says that routes written by hand serve an ingress: nothing of
// Fabric has taken effect and the gateway holds some of its own.
export const servedByHand = set => set.serving?.source === "HANDWRITTEN" &&
  (set.in_effect_operation_count ?? set.serving.route_count) > 0;

// canTakeDown says that a withdrawal of an ingress has something to take away:
// a set in effect, or one the gateway has or may yet take.
export function canTakeDown(placement) {
  const { in_effect_release_id: taken, latest_submission: latest } = placement.ingress || {};
  return Boolean(taken) || latest?.status === "PENDING" || latest?.status === "SUBMITTED" &&
    !["FAILED", "REJECTED", "CANCELED", "SUPERSEDED", "REVOKED"].includes(latest.gateway_state);
}

// ingressState is slotState of an ingress: the set of routes goes in at once,
// so where it did not, what was there before still serves. nameOf names a
// release.
function ingressState(placement, nameOf) {
  const set = placement.ingress || {};
  const latest = set.latest_submission;
  const release = placement.active_release_id;
  const halted = Boolean(placement.paused);
  const progress = latest && setProgress(latest, new Set([latest.operation_id]), release, halted);
  const made = (state, text) => ({ state, text, bars: [], blocked: placement.blocked, paused: placement.paused });
  // Neither done nor failed, and nothing to say about what still serves.
  if (progress?.state === "undecided" && !placement.blocked) return { ...made("busy", "网关还没有定论"), undecided: true };
  if (placement.visibility === "WITHDRAWN") {
    if (latest?.action === "WITHDRAW" && progress.state !== "done") {
      return progress.state === "failed" ? made("failed", "没有撤下") : made("busy", "正在撤下");
    }
    return made("withdrawn", placement.blocked ? "已撤下，并且" + blockWords(placement.kind).state : "已撤下");
  }
  if (!release) {
    if (halted) return made("failed", "发布已暂停");
    return made("empty", servedByHand(set)
      ? "现在是网关上手写的 " + countWords(set.in_effect_operation_count, set.serving.route_count) : "还没有发布");
  }
  if (placement.blocked) return made("failed", blockWords(placement.kind).state);
  if (halted) return made("failed", "发布已暂停");
  if (progress?.state === "done") return made("live", "已生效，" + countWords(latest.operation_count, latest.route_count));
  if (progress?.state === "failed") {
    const before = set.in_effect_release_id;
    const still = before ? "，仍是 " + nameOf(before) : servedByHand(set) ? "，仍是手写的路由" : "";
    return made("failed", "没有换上" + still);
  }
  if (progress) return made("busy", "正在换上");
  return made(placement.route_summary === "NEEDS_ATTENTION" ? "failed" : "busy",
    placement.route_summary === "NEEDS_ATTENTION" ? "路由需要处理" : "状态未确认");
}

// slotState says what a placement is doing: empty, withdrawn, live, busy or
// failed, in words, and route by route for a gateway route target. A route
// counts as live only once the gateway was read to hold the release ACTIVE.
// item names the versions an ingress speaks of.
export function slotState(placement, item) {
  if (!placement) return { state: "unreadable", text: "读不到状态", bars: [] };
  if (placement.disabled) {
    return { state: "disabled", text: holds(placement) ? "受众已停用，没人能打开" : "受众已停用", bars: [] };
  }
  if (placement.blocked && !holds(placement)) {
    return { state: "failed", text: blockWords(placement.kind).empty, bars: [], blocked: true };
  }
  if (placement.confirmed) return { state: "withdrawn", text: "已确认撤掉", bars: [] };
  if (isIngress(placement)) {
    return ingressState(placement, id => {
      const version = item ? versionOf(item, id) : unreadableVersion;
      return version === unreadableVersion ? "原来的版本" : version;
    });
  }
  if (placement.visibility === "WITHDRAWN") {
    return { state: "withdrawn", text: placement.blocked ? "已撤下，并且" + blockWords(placement.kind).state : "已撤下", bars: [], blocked: placement.blocked };
  }
  const release = placement.active_release_id;
  if (placement.kind === "PORTAL") {
    if (placement.blocked) return { state: "failed", text: blockWords(placement.kind).state, bars: [], blocked: true };
    if (placement.visibility !== "ACTIVE") return { state: "empty", text: "还没有发布", bars: [] };
    return { state: "live", text: "可以查看", bars: [] };
  }
  if (!release) {
    return placement.paused ? { state: "failed", text: "发布已暂停", bars: [] } : { state: "empty", text: "还没有发布", bars: [] };
  }
  // A block cancels what was not sent yet; what was sent is still being tried.
  const halted = Boolean(placement.paused);
  const bars = (placement.routes || []).map(route => {
    if (inEffect(route.latest_submission, release)) return "done";
    const latest = route.latest_submission;
    const { state } = routeProgress(route, new Set([latest?.operation_id]), release, halted);
    // A route that reads done but is not of this release is not in effect.
    return state === "done" ? (route.in_effect_release_id === release ? "done" : "failed") : state;
  });
  const failed = bars.filter(state => state === "failed").length;
  const moving = bars.filter(state => state === "waiting" || state === "running").length;
  const known = bars.length > 0;
  let state = "live";
  let text = bars.length + " 条路由生效";
  if (placement.blocked) [state, text] = ["failed", blockWords(placement.kind).state];
  else if (placement.paused) [state, text] = ["failed", "发布已暂停"];
  else if (known ? failed : placement.route_summary === "NEEDS_ATTENTION") [state, text] = ["failed", failed ? failed + " 条路由没生效" : "路由需要处理"];
  else if (known ? moving : placement.route_summary === "IN_PROGRESS") [state, text] = ["busy", "正在生效…"];
  else if (!known) {
    if (placement.route_summary === "ALL_ACTIVE") text = "路由全部生效";
    else [state, text] = ["busy", "状态未确认"];
  }
  return { state, text, bars, blocked: placement.blocked, paused: placement.paused };
}

// draftOf is the newest revision of an asset when no release was prepared
// from it.
export function draftOf(item) {
  const overview = item.asset.overview;
  const latest = overview?.latest_revision;
  if (!latest || !item.releases && !overview.latest_release && !overview.release_pending) return null;
  const released = [...(item.releases || []), ...(item.placements || []), overview.latest_release || {}]
    .some(entry => entry.revision_id === latest.revision_id);
  if (released) return null;
  return { revisionID: latest.revision_id, sequence: latest.revision_sequence, createdAt: latest.created_at, check: overview.latest_check };
}

// draftCheckWords says what the check of a draft came to. UNKNOWN alone does
// not tell a rule that could not be judged from one that was not run, such as
// the comparison of a first draft; its summary does, where the server gives it
// (checkReading).
export function draftCheckWords(check) {
  if (!check) return "还没检查";
  if (check.status === "FAIL") return "检查没通过";
  if (check.status === "PASS") return "检查通过";
  if (check.status === "WARN") return "检查有警告";
  if (!check.summary) return "检查没有全部得出结论";
  const { state, label } = checkReading(check);
  return state === "UNKNOWN" ? "检查有 " + label : label;
}

// Where a release stands among those of its asset: higher is newer.
function age(item, placement) {
  const index = item.releases?.findIndex(release => release.release_id === placement.active_release_id) ?? -1;
  return index < 0 ? null : -index;
}

const older = (item, a, b) => {
  const [x, y] = [age(item, a), age(item, b)];
  if (x !== null && y !== null) return x < y;
  return (a.revision_sequence || 0) < (b.revision_sequence || 0);
};

// sandboxRelease is the newest release the sandbox of an asset hands out.
export function sandboxRelease(item, destinations) {
  return assetDestinations(destinations, item.asset).filter(dest => dest.environment === "sandbox" && publishable(dest))
    .map(dest => placementOf(item, dest)).filter(placement => placement && servedRelease(placement))
    .reduce((best, placement) => !best || older(item, best, placement) ? placement : best, null);
}

// behind says that some destination of production does not yet have what the
// sandbox hands out.
export function behind(item, destinations) {
  const sandbox = sandboxRelease(item, destinations);
  if (!sandbox) return false;
  return assetDestinations(destinations, item.asset).some(dest => {
    if (dest.environment !== "production" || !publishable(dest) || dest.disabled) return false;
    const placement = placementOf(item, dest);
    if (!placement) return false;
    const served = servedRelease(placement);
    return !served || served !== sandbox.active_release_id && older(item, placement, sandbox);
  });
}

export const needsAttention = (item, destinations) => draftOf(item)?.check?.status === "FAIL" ||
  itemDestinations(destinations, item).some(dest => {
    const placement = placementOf(item, dest);
    if (!placement) return false;
    const { state, undecided } = slotState(placement);
    return state === "failed" || Boolean(undecided);
  });

export const filters = [
  { id: "all", label: "全部", test: () => true },
  { id: "todo", label: "要处理", test: needsAttention },
  { id: "draft", label: "有新草稿", test: item => Boolean(draftOf(item)) },
  { id: "behind", label: "生产落后于沙箱", test: behind },
  // Lists the retired APIs, which no other filter does.
  { id: "retired", label: "已下线", test: () => true, retired: true },
];

export function matches(item, text) {
  const words = text.trim().toLowerCase();
  const { asset } = item;
  return !words || [asset.display_name, asset.asset_key, asset.domain_key, asset.provider_id || ""].join(" ").toLowerCase().includes(words);
}

// changedAt is the latest thing that happened to an asset, as far as the
// board tells: a revision imported, a release prepared or a destination
// changed. In milliseconds, or undefined.
export function changedAt(item) {
  const overview = item.asset.overview;
  const times = [
    overview?.latest_revision?.created_at, overview?.latest_release?.prepared_at, item.asset.lifecycle_detail?.changed_at,
    ...(item.releases || []).map(release => release.prepared_at),
    ...(item.placements || []).map(placement => placement.changed_at),
  ].map(value => Date.parse(value)).filter(value => !Number.isNaN(value));
  return times.length ? Math.max(...times) : undefined;
}

// inRange takes what resolveRange gives. What has no time is in no range.
export const inRange = (time, { since, before }) => !since && !before ||
  time !== undefined && (!since || time >= since.getTime()) && (!before || time < before.getTime());

// The columns of the board that sort, and what each sorts by.
export const sortable = {
  name: { kind: "text", value: row => row.item.asset.display_name },
  changed: { kind: "time", value: row => changedAt(row.item) },
};

// pageOf is the page, from 0, on which the table shows a row, or -1. It orders
// as the table does: what has no value last, ties as they came.
export function pageOf(rows, sort, size, wanted) {
  const [order] = sort;
  const by = order && sortable[order.id];
  const ordered = !by ? rows : rows.toSorted((a, b) => {
    const [x, y] = [by.value(a), by.value(b)];
    if (x === undefined || y === undefined) return (x === undefined) - (y === undefined);
    return comparers[by.kind](x, y) * (order.desc ? -1 : 1);
  });
  const index = ordered.findIndex(row => row.id === wanted);
  return index < 0 ? -1 : Math.floor(index / size);
}

const pauseReason = "网关发布已暂停，需要产品负责人核对";

const disabledReason = "这个文档的受众已经停用，发不到这里；受众配置在「设置」里";

// blockedBy says why a destination takes a release of an asset (or, without
// one, a draft) nothing now, or "". Everything that offers a destination asks
// it. The blocks of the item say which release a block is of; a server that
// gives none says only that a slot is blocked.
export function blockedBy(item, dest, releaseID = "", running = false) {
  if (dest.disabled) return disabledReason;
  const placement = placementOf(item, dest);
  if (!placement) return "读不到它现在的状态";
  if (running) return "正在发布";
  if (item.blocks) {
    const block = item.blocks.find(entry => entry.target_id === dest.target_id && (!entry.release_id || entry.release_id === releaseID));
    if (block) return blockWords(dest.kind)[block.release_id ? "releaseRefusal" : "refusal"];
  } else if (placement.blocked) return blockWords(dest.kind).refusal;
  if (placement.paused) return pauseReason;
  return "";
}

// canTake answers a drag, or a menu: what dropping what is held on a
// destination would do, or why it cannot. Held is {assetID, releaseID} for a
// version and {assetID, draft: true} for a draft; to is the destination.
export function canTake(item, held, dest, permissions, destinations, running = false) {
  if (!publishable(dest)) return { ok: false, text: "伙伴和公开文档不从门户发布" };
  if (!permissions.publisher) return { ok: false, text: "需要发布人角色" };
  if (held.draft && !permissions.author) return { ok: false, text: "发布草稿还需要作者角色" };
  const reason = blockedBy(item, dest, held.releaseID, running);
  if (reason) return { ok: false, text: reason };
  const placement = placementOf(item, dest);
  const served = servedRelease(placement);
  if (!held.draft && served === held.releaseID) return { ok: false, text: "已经是这个版本" };
  const back = !held.draft && served && isOlder(item, held.releaseID, placement);
  return { ok: true, back, text: (back ? "退回到" : "发布到") + destinationName(dest, destinations) };
}

// isOlder says that a release was prepared before what a placement serves.
export function isOlder(item, releaseID, placement) {
  const index = item.releases?.findIndex(release => release.release_id === releaseID) ?? -1;
  const served = item.releases?.findIndex(release => release.release_id === placement.active_release_id) ?? -1;
  if (index >= 0 && served >= 0) return index > served;
  // Not among the releases the board lists, so it is older than those.
  return index < 0 && served >= 0;
}

// restores says that the server would take publishing releaseID to a slot as a
// restoration, which takes a reason: the slot served it before, did not serve it
// last and does not serve it now. A withdrawal keeps the release served last.
// read(after, size) answers the slot's operations after a generation, oldest
// first. They are read newest first, and no further back than the limit: what
// is older is left to the server.
export async function restores(read, placement, releaseID, limit = 500) {
  const generation = placement?.generation || 0;
  if (!generation || placement.active_release_id === releaseID && placement.visibility !== "WITHDRAWN") return false;
  let last = "";
  for (let end = generation; end > Math.max(0, generation - limit);) {
    const after = Math.max(0, end - 100);
    const items = await read(after, end - after);
    last ||= items.findLast(operation => operation.release_id)?.release_id || "";
    if (last === releaseID) return false;
    if (items.some(operation => operation.release_id === releaseID)) return true;
    end = after;
  }
  return false;
}

// reasonRequired says why publishing a version to the destinations selected
// needs a reason (publishRelease): "back" where one of them returns to an
// older release, "restore" where one of them served this release before
// (restored), "incompatible" where the contract is not compatible with what
// one of them serves, "asked" where the server has said so, or "". compared is
// what comparing with the revision one destination serves found: {revisionID,
// classification}, or null while that is not known. A destination serving
// another revision is left to the server. A draft needs none.
export function reasonRequired(item, held, selected, compared, asked = false, restored = false) {
  if (held.draft) return "";
  const served = selected.map(dest => placementOf(item, dest)).filter(placement => placement && servedRelease(placement));
  if (served.some(placement => servedRelease(placement) !== held.releaseID && isOlder(item, held.releaseID, placement))) return "back";
  if (restored) return "restore";
  const revisionOf = placement => placement.revision_id ||
    item.releases?.find(release => release.release_id === placement.active_release_id)?.revision_id;
  if (compared && compared.classification !== "COMPATIBLE" &&
    served.some(placement => revisionOf(placement) === compared.revisionID)) return "incompatible";
  return asked ? "asked" : "";
}

export const maxDestinations = 2;

// planDestinations is the choice of destinations of a plan: the one aimed at
// and, with it, the others of its environment that need the same. Those of
// another environment are listed and said to go separately.
export function planDestinations(item, destinations, held, aimed, running = () => false) {
  const all = itemDestinations(destinations, item).filter(publishable);
  let chosen = 1;
  return all.map(dest => {
    const placement = placementOf(item, dest);
    const served = servedRelease(placement);
    let why = "";
    const target = dest.kind === aimed.kind && dest.target_id === aimed.target_id;
    // Handing the same release over again to agree to what it closes is an
    // operation of its own, sent alone.
    // held.closing says that the server refused to send it again for that.
    const closes = one => held.closing || refusedClosures(placementOf(item, one)).length > 0;
    const again = !held.draft && served === held.releaseID && closes(dest);
    const alone = !held.draft && all.some(one => one.kind === aimed.kind && one.target_id === aimed.target_id &&
      servedRelease(placementOf(item, one)) === held.releaseID && closes(one));
    if (dest.environment !== aimed.environment || alone && !target) why = "要分开发布";
    else why = blockedBy(item, dest, held.releaseID, running(dest)) ||
      (!held.draft && served === held.releaseID && !(again && target) ? "已经是这个版本" : "");
    let checked = target && !why;
    if (!target && !why && chosen < maxDestinations) {
      checked = true;
      chosen++;
    }
    return { dest, placement, served, checked, disabled: Boolean(why), why, again: again && target };
  });
}

// suggestFor proposes the version of a new release from how the contract
// compares with what is served: a breaking change raises the first number, an
// addition the second, anything else the last one.
export function suggestFor(releases, comparison) {
  if (!releases.length) return "1.0.0";
  const patch = suggestVersion(releases);
  if (!patch || !comparison) return patch;
  const breaking = comparison.classification === "BREAKING";
  const added = comparison.changes.some(change => change.classification === "COMPATIBLE" && /ADDED|OPTIONAL/.test(change.code));
  if (!breaking && !added) return patch;
  const latest = releases.toSorted((a, b) => Date.parse(b.prepared_at) - Date.parse(a.prepared_at))[0];
  const [, prefix, major, minor] = /^(v?)(\d+)\.(\d+)\.\d+$/.exec(latest.version);
  const used = new Set(releases.map(release => release.version));
  let first = BigInt(major);
  let second = BigInt(minor);
  let next;
  do {
    next = prefix + (breaking ? ++first + ".0.0" : first + "." + ++second + ".0");
  } while (used.has(next));
  return next;
}

// testedInSandbox says whether a release was ever handed out by a sandbox, as
// far as the board tells: a sandbox slot points or pointed at it.
export function inSandbox(item, destinations, releaseID) {
  return assetDestinations(destinations, item.asset).some(dest => dest.environment === "sandbox" &&
    placementOf(item, dest)?.active_release_id === releaseID);
}

// baselineRevision is the revision the first environment served last, which a
// check run on import compares the new one against.
export function baselineRevision(item, destinations, revisionID) {
  const [first] = columns(destinations);
  const served = assetDestinations(destinations, item.asset).filter(dest => dest.environment === first?.environment)
    .map(dest => placementOf(item, dest))
    .filter(placement => placement?.revision_id && !placement.disabled && placement.revision_id !== revisionID);
  served.sort((a, b) => Date.parse(b.changed_at || 0) - Date.parse(a.changed_at || 0));
  return served[0]?.revision_id || "";
}

export const batchKinds = { sandbox: "草稿发到沙箱", production: "沙箱版本升到生产" };

// batchPlan says which of the chosen rows a batch takes and to where, and why
// each other one is left out.
export function batchPlan(kind, rows) {
  const take = [];
  const skip = [];
  for (const { item, destinations, permissions, running = () => false } of rows) {
    const name = item.asset.display_name;
    const leave = why => skip.push({ name, why });
    const of = itemDestinations(destinations, item).filter(dest => dest.environment === kind && publishable(dest));
    const draft = kind === "sandbox";
    // The destinations of an API that is taken which it is not sent to,
    // because they take nothing now.
    const held = releaseID => of.flatMap(dest => {
      const why = blockedBy(item, dest, releaseID, running(dest));
      return why ? [{ dest, why }] : [];
    });
    if (!permissions.publisher) leave("需要发布人角色");
    else if (draft && !permissions.author) leave("发布草稿需要作者角色");
    else if (!of.length) leave("没有" + environmentName(kind) + "去向");
    else if (draft) {
      const revision = draftOf(item);
      const open = of.filter(dest => !blockedBy(item, dest, "", running(dest))).slice(0, maxDestinations);
      if (!revision) leave("没有新草稿");
      else if (revision.check?.status === "FAIL") leave("草稿的检查没通过");
      else if (!open.length) leave(blockedBy(item, of[0], "", running(of[0])));
      else take.push({ item, held: { assetID: item.asset.api_asset_id, draft: true }, revisionID: revision.revisionID, dests: open, unsent: held("") });
    } else {
      const sandbox = sandboxRelease(item, destinations);
      // An empty slot has nothing that could be on its way, also a blocked one.
      const troubled = assetDestinations(destinations, item.asset).some(dest => dest.environment === "sandbox" &&
        placementOf(item, dest)?.active_release_id && ["failed", "busy"].includes(slotState(placementOf(item, dest)).state));
      if (!sandbox) leave("沙箱还没有版本");
      else if (troubled) leave("沙箱还有没生效或正在生效的内容");
      else {
        const releaseID = sandbox.active_release_id;
        const open = of.filter(dest => {
          const placement = placementOf(item, dest);
          return !blockedBy(item, dest, releaseID, running(dest)) && servedRelease(placement) !== releaseID &&
            !(servedRelease(placement) && older(item, sandbox, placement));
        }).slice(0, maxDestinations);
        const closed = held(releaseID);
        if (!open.length) leave(closed.length === of.length ? closed[0].why : "生产已经是最新，或现在不能发");
        else take.push({ item, held: { assetID: item.asset.api_asset_id, releaseID }, version: versionOf(item, releaseID, sandbox), dests: open, unsent: closed });
      }
    }
  }
  return { take, skip };
}
