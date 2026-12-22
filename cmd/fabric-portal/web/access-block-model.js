// What the access control page decides without a page: what its filters ask,
// what a block covers and which versions can be offered without reading the
// releases. Tested by testdata/views_test.mjs.
import { destinationName } from "./board-model.js";
import { readRange, resolveRange, writeRange } from "./date-model.js";

export const statusFilters = [["active", "生效中", "BLOCK_ACTIVE"], ["cleared", "已解除", "CLEARED"], ["all", "全部", ""]];

const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isID = text => identifier.test(text);

// The page opens on the blocks in force, of all time.
export function readFilters(query) {
  return {
    status: statusFilters.some(([key]) => key === query.status) ? query.status : "active",
    target: isID(query.target || "") ? query.target : "",
    api: isID(query.api || "") ? query.api : "",
    range: readRange(query),
  };
}

export function writeFilters({ status, target, api, range }) {
  return { status: status === "active" ? "" : status, target, api, ...writeRange(range) };
}

export function filterCount({ status, target, api, range }) {
  return [status !== "active", target, api, range].filter(Boolean).length;
}

// requestParams is what of the filters listProductAccessBlocks takes.
export function requestParams(filters, now = new Date()) {
  const params = new URLSearchParams();
  const status = statusFilters.find(([key]) => key === filters.status)?.[2];
  if (status) params.set("status", status);
  if (filters.target) params.set("target_id", filters.target);
  if (filters.api) params.set("api_asset_id", filters.api);
  const { since, before } = resolveRange(filters.range, now);
  if (since) params.set("created_since", since.toISOString());
  if (before) params.set("created_before", before.toISOString());
  return params;
}

export const blockLevel = block => block.release_id ? "release" : block.api_asset_id ? "asset" : "target";

// servedReleases are the releases of an API in effect somewhere, as the board
// names them to whoever may not list its releases: {id, version, where}.
export function servedReleases(item, destinations) {
  const found = new Map();
  for (const placement of item?.placements || []) {
    if (!placement.active_release_id || placement.visibility === "WITHDRAWN") continue;
    const dest = destinations.find(entry => entry.target_id === placement.target_id &&
      (entry.kind === "PORTAL" || entry.api_asset_id === item.asset.api_asset_id));
    const entry = found.get(placement.active_release_id) || { id: placement.active_release_id, version: "", where: [] };
    entry.version ||= placement.version || "";
    if (dest) entry.where.push(destinationName(dest, destinations));
    found.set(entry.id, entry);
  }
  return [...found.values()];
}
