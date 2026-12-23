// What the contract view decides without a page: the rows of a request and of
// its answers, what changed from one revision of a contract to another, the
// drafts and versions of an API, where each is in effect, what the two sides
// of a comparison start at, and the route that reopens a view. Tested by
// testdata/contract_test.mjs.
import { assetDestinations, blockWords, destinationName, isGateway, isIngress, placementOf } from "./board-model.js";
import { valueKind } from "./code-model.js";

const shown = value => typeof value === "string" ? value : JSON.stringify(value);

// --- fields -------------------------------------------------------------

// The reference words what a schema adds to its type in English, as the
// partner portal shows it. The sentences it is known to write are put here the
// way the limits of a parameter are; any other note is shown as written.
const noteShape = /^(?:Always (?<fixed>.*?)\.(?: |$))?(?:One of: (?<values>.*?)\.(?: |$))?(?<readOnly>Read-only\.(?: |$))?(?<writeOnly>Write-only\.(?: |$))?(?<deprecated>Deprecated\.)?$/;
const notes = {
  "Repeats an enclosing schema.": "与外层结构相同，不再展开。",
  "Its values repeat an enclosing schema.": "其中的值与外层结构相同，不再展开。",
  "Nested fields are omitted; see the source bundle.": "更深一层的字段从略，见契约原文。",
  "Further fields are omitted; see the source bundle.": "其余字段从略，见契约原文。",
};

export function noteParts(note = "") {
  if (!note) return { limits: [], note: "" };
  const parts = note.match(noteShape)?.groups;
  if (notes[note] || !parts) return { limits: [], note: notes[note] || note };
  const limits = [];
  if (parts.fixed != null) limits.push("固定值 " + parts.fixed);
  if (parts.values != null) limits.push("枚举值 " + parts.values.split(", ").join(" | "));
  if (parts.readOnly) limits.push("只读");
  if (parts.writeOnly) limits.push("只写");
  if (parts.deprecated) limits.push("已弃用");
  return { limits, note: "" };
}

// The limits the reference gives as data. The format of the value itself is
// left out, because its type already names it; that of an item is not.
function limitWords(given, item = false) {
  if (!given) return [];
  const words = [];
  const say = (value, before, after = "") => {
    if (value != null) words.push(before + value + after);
  };
  if (item && given.format) say(given.format, "格式 ");
  if (item && given.const != null) say(given.const || '""', "固定值 ");
  if (item && given.enum?.length) say(given.enum.join(" | "), "枚举值 ");
  say(given.min_length, "最短 ");
  say(given.max_length, "最长 ");
  if (given.pattern) say(given.pattern, "正则 ");
  say(given.minimum, "≥ ");
  say(given.exclusive_minimum, "> ");
  say(given.maximum, "≤ ");
  say(given.exclusive_maximum, "< ");
  say(given.multiple_of, "", " 的倍数");
  say(given.min_items, "至少 ", " 项");
  say(given.max_items, "至多 ", " 项");
  if (given.unique_items) words.push("元素不重复");
  if (given.default != null) say(given.default || '""', "默认值 ");
  return [...words, ...limitWords(given.items, true).map(word => "元素：" + word)];
}

// A value too long to show is cut; the digest says whether the whole differs.
const limitDigest = given => given ? [given.digest, limitDigest(given.items)].filter(Boolean).join(" ") : "";

function parameterRow(parameter) {
  const limits = [];
  const given = parameter.limits;
  // A bound the value may not reach is said once, as that.
  if (parameter.minimum != null && !(given?.exclusive_minimum >= parameter.minimum)) limits.push("≥ " + parameter.minimum);
  if (parameter.maximum != null && !(given?.exclusive_maximum <= parameter.maximum)) limits.push("≤ " + parameter.maximum);
  if (parameter.default != null) limits.push("默认值 " + shown(parameter.default));
  if (parameter.enum?.length) limits.push("枚举值 " + parameter.enum.join(" | "));
  limits.push(...limitWords(given));
  return {
    digest: limitDigest(given),
    key: parameter.name, parent: "", name: parameter.name, depth: 0, type: parameter.type || "",
    required: Boolean(parameter.required), description: parameter.description || "", limits, note: "",
  };
}

// bodyRows gives each field of a schema, which the reference lists in order
// with its depth, a key that says where it is. A field without a type is the
// note that closes a list that was cut.
export function bodyRows(fields = []) {
  const rows = [];
  const stack = [];
  const used = new Map();
  let closing = "";
  for (const field of fields) {
    if (!field.type) {
      closing = noteParts(field.note).note || closing;
      continue;
    }
    const depth = field.depth || 0;
    const parent = depth ? stack[depth - 1] ?? "" : "";
    let key = depth ? parent + "/" + (field.name || "") : "";
    const seen = used.get(key) || 0;
    used.set(key, seen + 1);
    if (seen) key += "~" + seen;
    stack.length = depth;
    stack[depth] = key;
    const { limits, note } = noteParts(field.note);
    rows.push({
      key: key || "$", parent: depth ? parent || "$" : "", name: field.name || "", depth, type: field.type,
      // "one of #1" names a choice, which is neither required nor optional.
      required: !depth || / of #\d+$/.test(field.name || "") ? null : Boolean(field.required),
      description: field.description || "", limits: [...limits, ...limitWords(field.limits)], note, digest: limitDigest(field.limits),
    });
  }
  return { rows, closing };
}

const places = [["path", "路径参数"], ["query", "查询参数"], ["header", "请求头参数"], ["cookie", "Cookie 参数"]];

// operationSections lays out what an operation takes and answers, one section
// for each place of its parameters, each body and each status.
export function operationSections(operation) {
  if (!operation) return [];
  const sections = [];
  for (const [place, title] of places) {
    const rows = (operation.parameters || []).filter(parameter => parameter.in === place).map(parameterRow);
    if (rows.length) sections.push({ id: "param:" + place, side: "request", title, rows });
  }
  const body = operation.request_body;
  if (body) {
    const contents = body.contents?.length ? body.contents : [{ media_type: "" }];
    for (const media of contents) {
      const { rows, closing } = bodyRows(media.fields);
      sections.push({
        id: "body:" + media.media_type, side: "request", title: "请求体", media: media.media_type, rows, closing,
        required: Boolean(body.required), description: body.description || "", examples: media.examples || [],
      });
    }
  }
  for (const response of operation.responses || []) {
    const contents = response.contents?.length ? response.contents : [{ media_type: "" }];
    for (const media of contents) {
      const { rows, closing } = bodyRows(media.fields);
      sections.push({
        id: "response:" + response.code + ":" + media.media_type, side: "response", code: response.code, title: "返回 " + response.code,
        media: media.media_type, rows, closing, description: response.description || "", examples: media.examples || [],
      });
    }
  }
  return sections;
}

const requiredWord = value => value === null ? "—" : value ? "必填" : "选填";

// What differs between two rows of the same place, each said as before → after.
function rowDifferences(before, after) {
  const differences = [];
  const compare = (label, a, b) => {
    if (a !== b) differences.push({ label, before: a || "无", after: b || "无" });
  };
  compare("类型", before.type, after.type);
  compare("必填", requiredWord(before.required), requiredWord(after.required));
  compare("说明", before.description, after.description);
  // Only the limits that differ are said, not those both have.
  const limitsOf = row => [...row.limits, row.note].filter(Boolean);
  const without = (row, other) => limitsOf(row).filter(limit => !limitsOf(other).includes(limit)).join("；");
  const [lost, gained] = [without(before, after), without(after, before)];
  compare("限制", lost, gained);
  // Two cut values can read the same and differ, whatever else changed.
  if ((before.digest || "") !== (after.digest || "") && (!lost && !gained || before.digest && after.digest)) {
    differences.push({ label: "限制", before: "过长、未全部显示的值", after: "有变化" });
  }
  return differences;
}

// diffRows merges the rows of before into those of after: what after adds, what
// it changes, and, where it stood, what it no longer has.
export function diffRows(before, after) {
  const old = new Map(before.map(row => [row.key, row]));
  const kept = new Set(after.map(row => row.key));
  const rows = after.map(row => {
    const was = old.get(row.key);
    if (!was) return { ...row, change: "added", differences: [] };
    const differences = rowDifferences(was, row);
    return { ...row, change: differences.length ? "changed" : "", differences };
  });
  let previous = "";
  for (const row of before) {
    if (!kept.has(row.key)) {
      let at = previous ? rows.findIndex(item => item.key === previous) + 1 : 0;
      // What was added under the row it follows stays with that row.
      while (at < rows.length && rows[at].depth > row.depth) at++;
      rows.splice(at, 0, { ...row, change: "removed", differences: [] });
    }
    previous = row.key;
  }
  return rows;
}

const examplesText = section => JSON.stringify(section?.examples || []);

function diffSections(before, after) {
  const old = new Map(before.map(section => [section.id, section]));
  const merged = after.map(section => {
    const was = old.get(section.id);
    old.delete(section.id);
    const rows = diffRows(was?.rows || [], section.rows);
    const notes = [];
    if (was && was.required !== section.required) notes.push("必填：" + requiredWord(was.required) + " → " + requiredWord(section.required));
    if (was && was.description !== section.description) notes.push("说明有变化");
    if (was && examplesText(was) !== examplesText(section)) notes.push("示例有变化");
    const change = !was ? "added" : notes.length || rows.some(row => row.change) ? "changed" : "";
    return { ...section, rows, change, notes };
  });
  for (const section of old.values()) {
    merged.push({ ...section, rows: section.rows.map(row => ({ ...row, change: "removed", differences: [] })), change: "removed", notes: [] });
  }
  return merged.sort((a, b) => (a.side === b.side ? 0 : a.side === "request" ? -1 : 1) || (a.code || "").localeCompare(b.code || ""));
}

const securityText = operation => JSON.stringify([operation?.credentials || [], Boolean(operation?.other_credentials)]);

// diffOperation compares one operation of two revisions. Without one to compare
// with, nothing is marked.
export function diffOperation(before, after) {
  const operation = after || before;
  if (!before || !after) {
    return { sections: operationSections(operation).map(section => ({
      ...section, change: "", notes: [], rows: section.rows.map(row => ({ ...row, change: "", differences: [] })),
    })), notes: [], changed: false };
  }
  const sections = diffSections(operationSections(before), operationSections(after));
  const notes = [];
  if ((before.summary || "") !== (after.summary || "")) notes.push("名称：" + (before.summary || "无") + " → " + (after.summary || "无"));
  if ((before.description || "") !== (after.description || "")) notes.push("接口说明有变化");
  if (securityText(before) !== securityText(after)) notes.push("认证要求有变化");
  return { sections, notes, changed: Boolean(notes.length) || sections.some(section => section.change) };
}

// --- finding -------------------------------------------------------------

// fieldPaths is where each row of a schema stands, as in receiver.city or
// items[].sku. The search index does the same (reference/index.go), and
// testdata/field_paths.json holds both to it.
export function fieldPaths(rows) {
  const stack = []; // what the fields one level down start with
  return rows.map(row => {
    const depth = Math.min(row.depth || 0, stack.length);
    let path = depth ? stack[depth - 1] : "";
    // "one of #1" names a choice, not a field.
    if (row.name && !row.name.includes(" of #")) path += (path && !path.endsWith(".") ? "." : "") + row.name;
    stack.length = depth;
    stack.push(path + (row.type?.startsWith("array of ") ? "[]" : ""));
    return path;
  });
}

const atNames = { path: "路径参数", query: "查询参数", header: "请求头", cookie: "Cookie", body: "请求体", message: "消息" };
// atWords is where a field stands; a number or "default" is a status.
export const atWords = at => atNames[at] || "返回 " + at;

const found = new WeakMap();

// fieldsIn is every parameter and field of an operation with where it stands
// and the section and row that show it.
export function fieldsIn(operation) {
  if (!operation) return [];
  let fields = found.get(operation);
  if (!fields) {
    fields = operationSections(operation).flatMap(section => {
      const parameter = section.id.startsWith("param:");
      const at = parameter ? section.id.slice("param:".length) : section.side === "request" ? "body" : section.code;
      const paths = parameter ? section.rows.map(row => row.name) : fieldPaths(section.rows);
      return section.rows.map((row, index) => ({ at, path: paths[index], description: row.description, section: section.id, key: row.key }));
    });
    found.set(operation, fields);
  }
  return fields;
}

export const searchWords = text => [...new Set(text.toLowerCase().split(/\s+/).filter(Boolean))];

// findOperation is null where a word of the text is nowhere in the operation,
// and else the fields that say why, for the words its method, path and name do
// not hold: by the name of a field first, then by a description.
export function findOperation(operation, text) {
  let left = searchWords(text);
  const head = [operation.method, operation.path, operation.summary, operation.operation_id].join(" ").toLowerCase();
  left = left.filter(word => !head.includes(word));
  const why = [];
  for (const say of ["path", "description"]) {
    while (left.length) {
      let best = null;
      let most = 0;
      for (const field of fieldsIn(operation)) {
        const words = field[say].toLowerCase();
        const holds = left.filter(word => words.includes(word)).length;
        if (holds > most) [best, most] = [field, holds];
      }
      if (!best) break;
      const words = best[say].toLowerCase();
      left = left.filter(word => !words.includes(word));
      why.push(best);
    }
  }
  return left.length ? null : why;
}

// markRuns cuts a text into [marked, part] runs, the marked ones being where a
// word stands.
export function markRuns(text, words) {
  const lower = text.toLowerCase();
  // A letter whose lower case is longer would put the marks out of place.
  if (lower.length !== text.length) return [[false, text]];
  const marked = new Array(text.length).fill(false);
  for (const word of words) {
    for (let at = lower.indexOf(word); word && at >= 0; at = lower.indexOf(word, at + word.length)) marked.fill(true, at, at + word.length);
  }
  const runs = [];
  for (let at = 0; at < text.length; at++) {
    if (runs.at(-1)?.[0] === marked[at]) runs.at(-1)[1] += text[at];
    else runs.push([marked[at], text[at]]);
  }
  return runs;
}

// --- colours -------------------------------------------------------------

const families = new Map([["string", "string"], ["number", "number"], ["integer", "number"],
  ["boolean", "word"], ["object", "word"], ["array", "word"], ["null", "word"]]);

// typeRuns cuts the words for a type into [family, text] runs whose texts joined are the words, exactly.
// family is "string", "number", "word", "mut" or "".
export function typeRuns(words) {
  if (!words) return [];
  const format = words.match(/ \([^()]*\)$/)?.[0] || "";
  const runs = words.slice(0, words.length - format.length).split(" | ").flatMap((part, index) => [
    ...index ? [["mut", " | "]] : [],
    [families.get(part.startsWith("array of ") ? "array" : part) || "", part],
  ]);
  return format ? [...runs, ["mut", format]] : runs;
}

// limitParts takes one of a row's limits apart into what it limits and the
// values it says, each of an enumeration on its own. after closes the words.
export function limitParts(words) {
  const [, of, limit] = words.match(/^((?:元素：)*)(.*)$/s);
  let found = limit.match(/^(固定值|枚举值|默认值|最短|最长|正则|格式|≥|>|≤|<) (.*)$/s);
  if (found) return { label: of + found[1], values: found[1] === "枚举值" ? found[2].split(" | ") : [found[2]], after: "" };
  found = limit.match(/^(至少|至多) (\S+) 项$/);
  if (found) return { label: of + found[1], values: [found[2]], after: "项" };
  found = limit.match(/^(\S+) 的倍数$/);
  if (found) return { label: of.slice(0, -1), values: [found[1]], after: "的倍数" };
  return { label: words, values: [], after: "" };
}

// valueFamily is the colour of a value a limit says: what the field's type
// makes of it, else what it looks like.
export function valueFamily(label, value, type = "") {
  if (/(正则|格式)$/.test(label) || /(固定值|枚举值|默认值)$/.test(label) && /(^|of )string\b/.test(type)) return "string";
  return valueKind(value);
}

// --- operations ----------------------------------------------------------

export const operationKey = operation => operation.method + " " + operation.path;

const methods = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);
const unescaped = part => part.replaceAll("~1", "/").replaceAll("~0", "~");

// changePlace is the path, and the method where there is one, a change of the
// comparator points at.
export function changePlace(pointer = "") {
  const [, section, path, method] = pointer.split("/");
  if (section !== "paths" || !path) return null;
  return { path: unescaped(path), method: methods.has(method) ? method.toUpperCase() : "" };
}

const touches = (place, operation) => place && place.path === operation.path && (!place.method || place.method === operation.method);

export const operationWords = { add: "新增", edit: "修改", break: "不兼容", remove: "删除" };

// listOperations is the operations of the revision on show, each marked against
// the other one, and after them those only the other one has. from is null
// where there is nothing to compare with.
export function listOperations(from, to, comparison) {
  const before = new Map((from || []).map(operation => [operationKey(operation), operation]));
  const changes = comparison?.changes || [];
  const list = (to || []).map(operation => {
    const key = operationKey(operation);
    const was = before.get(key);
    before.delete(key);
    let tag = "";
    if (from) {
      const about = changes.filter(change => touches(changePlace(change.pointer), operation));
      if (!was) tag = "add";
      else if (about.some(change => change.classification === "BREAKING")) tag = "break";
      else if (about.length || diffOperation(was, operation).changed) tag = "edit";
    }
    return { key, operation, before: was || null, tag };
  });
  for (const [key, operation] of before) list.push({ key, operation: null, before: operation, tag: "remove" });
  return list;
}

// addedAndRemoved names the operations the comparator did not: those it names
// are left to its own words.
export function addedAndRemoved(list, comparison) {
  const changes = comparison?.changes || [];
  return list.filter(item => item.tag === "add" || item.tag === "remove").filter(item => {
    const code = item.tag === "add" ? /^(OPERATION|PATH)_ADDED$/ : /^(OPERATION|PATH)_REMOVED$/;
    return !changes.some(change => code.test(change.code) && touches(changePlace(change.pointer), item.operation || item.before));
  });
}

// --- drafts and versions ---------------------------------------------------

const entryKey = (kind, id) => kind + ":" + id;

// entriesOf is the versions of an API and, as drafts, the revisions no version
// was prepared from, the newest first. activity says who imported a revision
// and what its latest check found, where the portal could read it.
export function entriesOf(revisions, releases, activity = [], latestCheck = null, latestRevision = "") {
  const sequences = new Map(revisions.map(item => [item.revision_id, item.revision_sequence]));
  const imported = new Map();
  const checked = new Map();
  for (const item of activity) {
    if (item.kind === "REVISION_IMPORTED" && !imported.has(item.revision_id)) imported.set(item.revision_id, item.performed_by);
    if (item.kind === "CHECK_COMPLETED" && !checked.has(item.revision_id)) checked.set(item.revision_id, item.check_status);
  }
  if (latestCheck && latestRevision && !checked.has(latestRevision)) checked.set(latestRevision, latestCheck.status);
  const released = new Set(releases.map(release => release.revision_id));
  const entries = releases.map(release => ({
    key: entryKey("release", release.release_id), kind: "version", releaseID: release.release_id, revisionID: release.revision_id,
    sequence: sequences.get(release.revision_id) ?? release.revision_sequence, label: release.version, at: release.prepared_at,
    by: release.prepared_by, check: checked.get(release.revision_id) || "", release,
  }));
  for (const revision of revisions) {
    if (released.has(revision.revision_id)) continue;
    entries.push({
      key: entryKey("revision", revision.revision_id), kind: "draft", releaseID: "", revisionID: revision.revision_id,
      sequence: revision.revision_sequence, label: "草稿 " + revision.revision_sequence, at: revision.created_at,
      by: revision.imported_by || imported.get(revision.revision_id), check: checked.get(revision.revision_id) || "", revision,
    });
  }
  // The latest check says more than its status, where the server gives it.
  for (const entry of entries) {
    if (entry.revisionID === latestRevision && latestCheck?.summary && entry.check === latestCheck.status) entry.summary = latestCheck.summary;
  }
  return entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || (b.sequence || 0) - (a.sequence || 0));
}

// placesOf is where a version is in effect, or was handed to: live, blocked, or
// not yet all of its routes. null where the caller may not read it.
export function placesOf(entry, item, destinations) {
  if (!item?.placements) return null;
  if (!entry.releaseID) return [];
  return assetDestinations(destinations, item.asset).flatMap(dest => {
    const placement = placementOf(item, dest);
    // An ingress serves what was last taken, also where a later set was not.
    const taken = isIngress(dest) && placement.ingress?.in_effect_release_id === entry.releaseID;
    if (placement.disabled || placement.active_release_id !== entry.releaseID && !taken) return [];
    if (dest.kind === "PORTAL" && placement.visibility !== "ACTIVE") return [];
    let state = "live";
    if (placement.blocked) state = "blocked";
    else if (isIngress(dest) && !taken) state = placement.visibility === "ACTIVE" ? "pending" : "";
    else if (dest.kind === "GATEWAY_ROUTE" && placement.route_summary !== "ALL_ACTIVE") state = "pending";
    if (!state) return [];
    return [{ dest, name: destinationName(dest, destinations), state }];
  });
}

export const placeWords = place => place.name + (place.state === "blocked" ? "（" + blockWords(place.dest?.kind).heading + "）" :
  place.state === "pending" ? "（路由未全部生效）" : "");

const served = (entries, item, destinations, environment) => {
  const list = assetDestinations(destinations, item.asset).filter(dest => dest.environment === environment)
    .sort((a, b) => (isGateway(a) ? 0 : 1) - (isGateway(b) ? 0 : 1));
  for (const dest of list) {
    const placement = placementOf(item, dest);
    if (!placement || placement.disabled || (dest.kind === "PORTAL" && placement.visibility !== "ACTIVE")) continue;
    const serving = isIngress(dest) ? placement.ingress?.in_effect_release_id : placement.active_release_id;
    const found = entries.find(entry => entry.releaseID && entry.releaseID === serving);
    if (found) return found;
  }
  return null;
};

// defaultPair is what the two sides start at: to, the newest draft or version;
// from, what production serves, else the sandbox, else the one before. A side
// of the same contract as to says nothing, so it is passed over.
export function defaultPair(entries, item, destinations = []) {
  const to = entries[0] || null;
  if (!to) return { from: null, to: null };
  const other = entry => entry && entry.revisionID !== to.revisionID;
  const from = [item?.placements && served(entries, item, destinations, "production"),
    item?.placements && served(entries, item, destinations, "sandbox"),
    entries.slice(1).find(other)].find(other) || null;
  return { from: from?.key || null, to: to.key };
}

// barredFrom is where a block of this one release keeps it out, beside the
// places it is already said to be blocked at.
export function barredFrom(entry, item, destinations, places) {
  if (!entry.releaseID || !item?.blocks) return [];
  return assetDestinations(destinations, item.asset).filter(dest =>
    item.blocks.some(block => block.target_id === dest.target_id && block.release_id === entry.releaseID) &&
    !places?.some(place => place.state === "blocked" && place.dest?.target_id === dest.target_id))
    .map(dest => ({ dest, name: destinationName(dest, destinations) }));
}

// standingOf says what a version on show is: only one in effect somewhere is
// the documentation of the API. gone lists where it was and was taken off, the
// latest first, as {where, by}: by is the version that replaced it, or empty
// where it was withdrawn. barred is barredFrom's list.
export function standingOf(entry, places, gone = [], barred = []) {
  if (entry.kind === "draft") {
    return { state: "REVISION", badge: "未发布", text: "这份草稿还没有生成版本，不是正式文档。导入后内容不再改变，但发布前可能被更新的草稿取代。" };
  }
  if (!places) return { state: "UNKNOWN", badge: "发布状态未知", text: "当前身份读不到此 API 的发布状态，无法确认这个版本是否已生效。" };
  const names = state => places.filter(place => place.state === state).map(place => place.name);
  const wording = dest => dest && isGateway(dest) ? "GATEWAY_ROUTE" : "PORTAL";
  const stopped = ["PORTAL", "GATEWAY_ROUTE"].map(kind => {
    const at = places.filter(place => place.state === "blocked" && wording(place.dest) === kind).map(place => place.name);
    return at.length ? blockWords(kind).standing(at.join("、")) : "";
  }).join("");
  const kept = ["PORTAL", "GATEWAY_ROUTE"].map(kind => {
    const at = barred.filter(place => wording(place.dest) === kind).map(place => place.name);
    return at.length ? "这个版本" + blockWords(kind).standing(at.join("、")) : "";
  }).join("");
  const note = stopped + kept +
    (names("pending").length ? "在" + names("pending").join("、") + "的路由还没有全部生效。" : "");
  if (names("live").length) {
    return { state: "EFFECTIVE", badge: "已生效", text: "生效于" + names("live").join("、") + (note ? "；" + note : "") };
  }
  if (places.length || !gone.length) return { state: "PREPARED", badge: "未生效", text: "这个版本没有在任何去向上生效，不是正式文档。" + note };
  const past = "这个版本发布过，后来" + gone.map(item => "在" + item.where +
    (item.by ? "被 " + item.by + " 替换" : "被撤下")).join("、") + "，不是当前的正式文档。" + note;
  return gone[0].by ? { state: "REPLACED", badge: "已被替换", text: past } : { state: "WITHDRAWN", badge: "已撤下", text: past };
}

// --- published documentation -----------------------------------------------

const documents = dest => dest.kind === "PORTAL" && dest.audience === "internal";

// publishedEntries are the versions in effect at an internal portal, which
// whoever reads no revision may still read, each with the publication target
// it is read from: production where it is there.
export function publishedEntries(entries, item, destinations) {
  return entries.flatMap(entry => {
    const at = (placesOf(entry, item, destinations) || []).filter(place => place.state === "live" && documents(place.dest))
      .sort((a, b) => (b.dest.environment === "production") - (a.dest.environment === "production"));
    return at.length ? [{ ...entry, slot: at[0].dest.target_id }] : [];
  });
}

// documentationFaults says of each documentation destination that hands out
// nothing why: its audience was removed, its access is blocked, or what was
// there was withdrawn.
export function documentationFaults(entries, item, destinations) {
  if (!item?.placements) return [];
  return assetDestinations(destinations, item.asset).filter(documents).flatMap(dest => {
    const placement = placementOf(item, dest);
    const held = placement.active_release_id || placement.visibility === "WITHDRAWN";
    const version = entries.find(entry => entry.releaseID && entry.releaseID === placement.active_release_id)?.label;
    const words = placement.disabled ? held && "受众已停用，没人能打开"
      : placement.blocked ? (version ? "版本 " + version + " 的访问已阻断" : "访问已阻断")
      : placement.visibility === "WITHDRAWN" && "已撤下";
    return words ? [destinationName(dest, destinations) + "：" + words + "。"] : [];
  });
}

// --- long lists ------------------------------------------------------------

export const entryKinds = ["", "version", "draft"];

// filterEntries is the drafts and versions of a kind whose name holds the
// text, made within [since, before).
export function filterEntries(entries, { kind = "", text = "", since = null, before = null } = {}) {
  const sought = text.trim().toLowerCase();
  return entries.filter(entry => (!kind || entry.kind === kind) && (!sought || entry.label.toLowerCase().includes(sought)) &&
    (!since || new Date(entry.at) >= since) && (!before || new Date(entry.at) < before));
}

// pageOf is one page of a list, the last one where the list ends before it.
export function pageOf(items, index, size) {
  const at = Math.max(0, Math.min(index, Math.ceil(items.length / size) - 1));
  return { index: at, items: items.slice(at * size, (at + 1) * size) };
}

// filterOperations is the operations of listOperations a filter keeps: all,
// those that differ ("changed") or those of one kind of difference, and of
// them those in which findOperation finds the text.
export function filterOperations(list, show = "", text = "") {
  return list.filter(item => (!show || (show === "changed" ? Boolean(item.tag) : item.tag === show)) &&
    findOperation(item.operation || item.before, text) !== null);
}

const groupedAbove = 20;

// pathsOf says how the operations of a contract are listed: the part all their
// paths start with, which each row leaves out, and, for a long list of more
// than one resource, the first segment after it, which heads each group.
export function pathsOf(list) {
  const split = list.map(item => (item.operation || item.before).path.split("/").filter(Boolean));
  let common = 0;
  // The last segment of the shortest path stays, so that no row is left empty.
  const limit = Math.min(...split.map(parts => parts.length)) - 1;
  while (common < limit && split.every(parts => parts[common] === split[0][common] && !parts[common].startsWith("{"))) common++;
  const prefix = common ? "/" + split[0].slice(0, common).join("/") : "";
  const groups = split.map(parts => parts[common]?.startsWith("{") ? "" : parts[common] || "");
  return {
    prefix, grouped: list.length > groupedAbove && new Set(groups).size > 1,
    rows: list.map((item, index) => ({ item, group: groups[index], path: (item.operation || item.before).path.slice(prefix.length) })),
  };
}

// The operations of a publication slot are numbered by its generation, one
// each. historyWindow is what to ask for to have a page of them, the newest
// page first: the page_size operations after after_generation.
export function historyWindow(generation, index, size) {
  const end = Math.max(0, generation - index * size);
  const after = Math.max(0, end - size);
  return { after, size: end - after };
}

// historyReached says whether a search back to since has read far enough:
// read holds the operations read so far, oldest first, and start is the
// generation they begin after.
export function historyReached(read, start, since, most, generation) {
  return start === 0 || generation - start >= most || Boolean(since && read.length && new Date(read[0].occurred_at) < since);
}

// --- the route -------------------------------------------------------------

// "history" and "users" are of the whole API, not of the operation on show.
export const wholeTabs = ["history", "users"];
export const tabs = ["fields", "changes", "try", "source", ...wholeTabs];
// What filters the lists of the view: kind, find, range, since, until and page
// of the drafts and versions, ops and seek of the operations, item the entry
// chosen in the history of the API.
const listNames = ["kind", "find", "range", "since", "until", "page", "ops", "seek", "item"];
const short = key => key.replace(/^release:/, "v.").replace(/^revision:/, "r.");
const long = text => text.replace(/^v\./, "release:").replace(/^r\./, "revision:");

// readRoute reads the parts of the hash after "contract". "docs", which the
// documentation of before had, opens the same view.
export function readRoute(params) {
  const [productID = "", assetID = "", ...rest] = params[0] === "docs" ? [] : params;
  // at is the field a search opened the view at, as "body/receiver.name".
  const state = { productID, assetID, from: "", to: "", op: "", tab: "" };
  for (const part of rest) {
    const at = part.indexOf("=");
    const name = part.slice(0, at);
    const value = part.slice(at + 1);
    if (name === "from" || name === "to") state[name] = long(value);
    else if (name === "op") state.op = value;
    else if (name === "at") state.at = value;
    else if (name === "tab" && tabs.includes(value)) state.tab = value;
    else if (listNames.includes(name) && value) state.list = { ...state.list, [name]: value };
  }
  return state;
}

export function writeRoute({ productID, assetID, from, to, op, at, tab, list = {} }) {
  const parts = ["contract"];
  if (productID && assetID) {
    parts.push(productID, assetID);
    if (from) parts.push("from=" + short(from));
    if (to) parts.push("to=" + short(to));
    if (op) parts.push("op=" + op);
    if (at) parts.push("at=" + at);
    if (tab && tab !== "fields") parts.push("tab=" + tab);
    for (const name of listNames) if (list[name]) parts.push(name + "=" + list[name]);
  }
  return "#" + parts.map(encodeURIComponent).join("/");
}
