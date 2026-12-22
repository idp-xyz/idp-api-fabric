// What the release board decides without a page: its columns, what a cell
// says, what can be dropped where, and what a batch takes. Tested by
// testdata/board_test.mjs.
import { inEffect, routeProgress, suggestVersion } from "./publish.js";
import { checkReading } from "./checks.js";

const environments = ["sandbox", "test", "staging", "production"];
const environmentNames = { sandbox: "沙箱", test: "测试", staging: "预发", production: "生产" };
const audiences = ["internal", "partner", "public"];
const audienceNames = { internal: "文档", partner: "伙伴文档", public: "公开文档" };

export const environmentName = value => environmentNames[value] || value;
const rank = (order, value) => (order.indexOf(value) + 1) || order.length + 1;

export const external = asset => asset.origin === "EXTERNAL_PROVIDER";

// columns are the destinations there are, by environment: the gateway where
// any route target is of that environment, then one column for each audience
// a portal target is of.
export function columns(destinations) {
  const found = new Map();
  for (const item of destinations) {
    const column = item.kind === "GATEWAY_ROUTE"
      ? { key: "g:" + item.environment, kind: item.kind, environment: item.environment, label: "网关" }
      : { key: "p:" + item.environment + ":" + item.audience, kind: item.kind, environment: item.environment, audience: item.audience,
        label: audienceNames[item.audience] || item.audience };
    column.name = environmentName(item.environment) + column.label;
    found.set(column.key, column);
  }
  return [...found.values()].sort((a, b) => rank(environments, a.environment) - rank(environments, b.environment) ||
    a.environment.localeCompare(b.environment) || (a.kind === "GATEWAY_ROUTE" ? 0 : rank(audiences, a.audience)) -
    (b.kind === "GATEWAY_ROUTE" ? 0 : rank(audiences, b.audience)));
}

// destinationsOf lists the destinations of one asset in one column.
export function destinationsOf(destinations, asset, column) {
  return destinations.filter(item => item.kind === column.kind && item.environment === column.environment &&
    (item.kind === "GATEWAY_ROUTE" ? item.api_asset_id === asset.api_asset_id : item.audience === column.audience));
}

export const assetDestinations = (destinations, asset) => columns(destinations).flatMap(column => destinationsOf(destinations, asset, column));

// publishable says that the portal publishes an asset to a destination: the
// gateway of an external provider API, and the internal portal of any.
export const publishable = dest => dest.kind === "GATEWAY_ROUTE" || dest.audience === "internal";

export function destinationName(dest, all = []) {
  const label = environmentName(dest.environment) + (dest.kind === "GATEWAY_ROUTE" ? "网关" : audienceNames[dest.audience] || dest.audience);
  const twins = all.filter(item => item.kind === dest.kind && item.environment === dest.environment &&
    (dest.kind === "PORTAL" ? item.audience === dest.audience : item.api_asset_id === dest.api_asset_id));
  if (twins.length < 2) return label;
  return label + "（" + (dest.kind === "PORTAL" ? dest.portal_key : dest.gateway_pool + " / " + dest.gateway_key) + "）";
}

// targetName names one target where operators tell targets apart: the board's
// name of the destination, with the key.
export function targetName(target) {
  const gateway = Boolean(target.gateway_pool);
  return destinationName({ ...target, kind: gateway ? "GATEWAY_ROUTE" : "PORTAL" }) +
    "（" + (gateway ? target.gateway_pool + " / " + target.gateway_key : target.portal_key) + "）";
}

// placementOf is where an asset stands on a destination: an empty slot where
// none is listed, or null where the caller cannot read slots.
export function placementOf(item, dest) {
  if (!item.placements) return null;
  return item.placements.find(entry => entry.kind === dest.kind && entry.target_id === dest.target_id) ||
    { kind: dest.kind, target_id: dest.target_id, generation: 0, visibility: "EMPTY", blocked: false };
}

// The release a placement hands out, or none.
export const servedRelease = placement => placement &&
  (placement.visibility === "ACTIVE" || placement.kind === "GATEWAY_ROUTE") ? placement.active_release_id || "" : "";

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

// slotState says what a placement is doing: empty, withdrawn, live, busy or
// failed, in words, and route by route for a gateway. A route counts as live
// only once the gateway was read to hold the release ACTIVE.
export function slotState(placement) {
  if (!placement) return { state: "unreadable", text: "读不到状态", bars: [] };
  if (placement.visibility === "WITHDRAWN") {
    return { state: "withdrawn", text: placement.blocked ? "已撤下，并且已阻断访问" : "已撤下", bars: [], blocked: placement.blocked };
  }
  const release = placement.active_release_id;
  if (placement.kind === "PORTAL") {
    if (placement.blocked) return { state: "failed", text: "已阻断访问", bars: [], blocked: true };
    if (placement.visibility !== "ACTIVE") return { state: "empty", text: "还没有发布", bars: [] };
    return { state: "live", text: "可以查看", bars: [] };
  }
  if (!release) {
    return placement.paused ? { state: "failed", text: "发布已暂停", bars: [] } : { state: "empty", text: "还没有发布", bars: [] };
  }
  const halted = Boolean(placement.paused) || Boolean(placement.blocked);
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
  if (placement.blocked) [state, text] = ["failed", "已阻断"];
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
  const reading = checkReading(check).label;
  return (reading.startsWith("无") ? "检查" : "检查有 ") + reading;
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
    if (dest.environment !== "production" || !publishable(dest)) return false;
    const placement = placementOf(item, dest);
    if (!placement) return false;
    const served = servedRelease(placement);
    return !served || served !== sandbox.active_release_id && older(item, placement, sandbox);
  });
}

export const needsAttention = (item, destinations) => draftOf(item)?.check?.status === "FAIL" ||
  assetDestinations(destinations, item.asset).some(dest => {
    const placement = placementOf(item, dest);
    return placement && slotState(placement).state === "failed";
  });

export const filters = [
  { id: "all", label: "全部", test: () => true },
  { id: "todo", label: "要处理", test: needsAttention },
  { id: "draft", label: "有新草稿", test: item => Boolean(draftOf(item)) },
  { id: "behind", label: "生产落后于沙箱", test: behind },
];

export function matches(item, text) {
  const words = text.trim().toLowerCase();
  const { asset } = item;
  return !words || [asset.display_name, asset.asset_key, asset.domain_key, asset.provider_id || ""].join(" ").toLowerCase().includes(words);
}

const pauseReason = "网关发布已暂停，需要产品负责人核对";

// blockedBy says why a destination takes nothing now, or "".
export function blockedBy(placement, running = false) {
  if (!placement) return "读不到它现在的状态";
  if (running) return "正在发布";
  if (placement.blocked) return "被访问阻断，需要安全评审人解除";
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
  const placement = placementOf(item, dest);
  const reason = blockedBy(placement, running);
  if (reason) return { ok: false, text: reason };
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
  const all = assetDestinations(destinations, item.asset).filter(publishable);
  let chosen = 1;
  return all.map(dest => {
    const placement = placementOf(item, dest);
    const served = servedRelease(placement);
    let why = "";
    if (dest.environment !== aimed.environment) why = "要分开发布";
    else why = blockedBy(placement, running(dest)) || (!held.draft && served === held.releaseID ? "已经是这个版本" : "");
    const target = dest.kind === aimed.kind && dest.target_id === aimed.target_id;
    let checked = target && !why;
    if (!target && !why && chosen < maxDestinations) {
      checked = true;
      chosen++;
    }
    return { dest, placement, served, checked, disabled: Boolean(why), why };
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
    .map(dest => placementOf(item, dest)).filter(placement => placement?.revision_id && placement.revision_id !== revisionID);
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
    const of = assetDestinations(destinations, item.asset).filter(dest => dest.environment === kind && publishable(dest));
    const draft = kind === "sandbox";
    // The destinations of an API that is taken which it is not sent to,
    // because they take nothing now.
    const held = () => of.flatMap(dest => {
      const why = blockedBy(placementOf(item, dest), running(dest));
      return why ? [{ dest, why }] : [];
    });
    if (!permissions.publisher) leave("需要发布人角色");
    else if (draft && !permissions.author) leave("发布草稿需要作者角色");
    else if (!of.length) leave("没有" + environmentName(kind) + "去向");
    else if (draft) {
      const revision = draftOf(item);
      const open = of.filter(dest => !blockedBy(placementOf(item, dest), running(dest))).slice(0, maxDestinations);
      if (!revision) leave("没有新草稿");
      else if (revision.check?.status === "FAIL") leave("草稿的检查没通过");
      else if (!open.length) leave(blockedBy(placementOf(item, of[0]), running(of[0])));
      else take.push({ item, held: { assetID: item.asset.api_asset_id, draft: true }, revisionID: revision.revisionID, dests: open, unsent: held() });
    } else {
      const sandbox = sandboxRelease(item, destinations);
      const troubled = assetDestinations(destinations, item.asset).some(dest => dest.environment === "sandbox" &&
        ["failed", "busy"].includes(slotState(placementOf(item, dest)).state));
      if (!sandbox) leave("沙箱还没有版本");
      else if (troubled) leave("沙箱还有没生效或正在生效的内容");
      else {
        const releaseID = sandbox.active_release_id;
        const open = of.filter(dest => {
          const placement = placementOf(item, dest);
          return !blockedBy(placement, running(dest)) && servedRelease(placement) !== releaseID &&
            !(servedRelease(placement) && older(item, sandbox, placement));
        }).slice(0, maxDestinations);
        if (!open.length) leave("生产已经是最新，或现在不能发");
        else take.push({ item, held: { assetID: item.asset.api_asset_id, releaseID }, version: versionOf(item, releaseID, sandbox), dests: open, unsent: held() });
      }
    }
  }
  return { take, skip };
}
