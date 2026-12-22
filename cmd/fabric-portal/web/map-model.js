// What the map decides without a page: which APIs it shows and in what order,
// their versions, the destinations, the lines between them and what a line
// leads to. Tested by testdata/views_test.mjs.
import {
  behind, canTake, columns, destinationsOf, draftOf, itemDestinations, matches, needsAttention, placementOf, presentTo, publishable,
  servedRelease, slotState, unreadableVersion, versionOf,
} from "./board-model.js";

// APIs on one page of the map.
export const mapLimit = 12;

export const columnKey = dest => dest.kind === "GATEWAY_ROUTE" ? "g:" + dest.environment : "p:" + dest.environment + ":" + dest.audience;

// Those with something to see come first.
function weight(item, destinations) {
  if (needsAttention(item, destinations)) return 0;
  if (draftOf(item)) return 1;
  return behind(item, destinations) ? 2 : 3;
}

const versionLabel = (item, releaseID, placement) => {
  const version = versionOf(item, releaseID, placement);
  return version === unreadableVersion ? "生效版本" : version;
};

function apiOf(item, destinations, open) {
  const id = item.asset.api_asset_id;
  const places = itemDestinations(destinations, item).map(dest => {
    const placement = placementOf(item, dest);
    const state = slotState(placement);
    return { dest, key: columnKey(dest), placement, state, releaseID: servedRelease(placement), bad: state.state === "failed" };
  });
  const releases = item.releases || [];
  const wanted = new Set([...releases.slice(0, 2), ...open ? releases : []].map(release => release.release_id));
  for (const place of places) if (place.releaseID) wanted.add(place.releaseID);
  const ordered = [...releases.map(release => release.release_id).filter(release => wanted.has(release))];
  for (const release of wanted) if (!ordered.includes(release)) ordered.push(release);
  const versions = ordered.map(releaseID => {
    const here = places.filter(place => place.releaseID === releaseID);
    return {
      node: "v:" + id + ":" + releaseID, releaseID, label: versionLabel(item, releaseID, here[0]?.placement),
      latest: releases[0]?.release_id === releaseID, places: here, bad: here.some(place => place.bad),
    };
  });
  const draft = draftOf(item);
  if (draft) {
    versions.unshift({
      node: "v:" + id + ":draft", draft, label: "草稿 " + draft.sequence, places: [], bad: draft.check?.status === "FAIL",
    });
  }
  const count = Math.max(item.release_count ?? releases.length, ordered.length);
  return {
    id, node: "a:" + id, item, asset: item.asset, versions, places,
    bad: needsAttention(item, destinations),
    troubles: places.filter(place => place.bad),
    hidden: count - ordered.length,
    // What opening the API adds to what is shown anyway.
    expandable: releases.length > 2,
  };
}

// mapGraph is one page of the map of a product's board: the teams with their
// APIs and versions, the destinations, and the edges [from, to, bad]. page
// counts from 0 and is kept within the pages there are. A team counts all its
// APIs and a destination all that are on it, whatever the page shows.
export function mapGraph({ items, destinations }, { query = "", page = 0, open = new Set() } = {}) {
  const found = items.filter(item => matches(item, query)).toSorted((a, b) =>
    weight(a, destinations) - weight(b, destinations) || a.asset.display_name.localeCompare(b.asset.display_name, "zh-CN"));
  const at = Math.max(0, Math.min(page, Math.ceil(found.length / mapLimit) - 1));
  const shown = found.slice(at * mapLimit, (at + 1) * mapLimit);
  const groups = new Map();
  for (const item of shown) {
    const id = item.asset.workspace_id;
    if (!groups.has(id)) {
      groups.set(id, {
        id, node: "t:" + id, name: item.workspace_name || "工作区（名称读不到）",
        total: items.filter(one => one.asset.workspace_id === id).length, apis: [],
      });
    }
    groups.get(id).apis.push(apiOf(item, destinations, open.has(item.asset.api_asset_id)));
  }
  const nodes = columns(destinations).map(column => {
    const there = [];
    for (const item of items) {
      for (const dest of destinationsOf(destinations, item.asset, column)) {
        const placement = placementOf(item, dest);
        if (!placement) continue;
        const state = slotState(placement);
        const releaseID = servedRelease(placement);
        if (releaseID || state.state === "failed") {
          there.push({ item, dest, placement, state, releaseID, version: releaseID ? versionLabel(item, releaseID, placement) : "" });
        }
      }
    }
    return {
      ...column, node: "d:" + column.key, there,
      apis: new Set(there.map(entry => entry.item.asset.api_asset_id)).size,
      bad: new Set(there.filter(entry => entry.state.state === "failed").map(entry => entry.item.asset.api_asset_id)).size,
      publishable: column.kind === "GATEWAY_ROUTE" || column.audience === "internal",
      disabled: column.kind === "PORTAL" && destinations.filter(dest => dest.kind === "PORTAL" &&
        dest.environment === column.environment && dest.audience === column.audience).every(dest => dest.disabled),
    };
  });
  const edges = [];
  for (const team of groups.values()) {
    for (const api of team.apis) {
      edges.push([team.node, api.node, false]);
      for (const version of api.versions) {
        edges.push([api.node, version.node, false]);
        for (const place of version.places) {
          const to = "d:" + place.key;
          const known = edges.find(edge => edge[0] === version.node && edge[1] === to);
          if (known) known[2] ||= place.bad;
          else edges.push([version.node, to, place.bad]);
        }
      }
    }
  }
  return { teams: [...groups.values()], destinations: nodes, edges, found: found.length, page: at, shown: shown.length };
}

// related is what a node leads to and comes from, itself included: never what
// only shares a neighbour with it.
export function related(edges, start) {
  const set = new Set([start]);
  for (const [from, to] of [[1, 0], [0, 1]]) {
    const queue = [start];
    for (let at = 0; at < queue.length; at++) {
      for (const edge of edges) {
        if (edge[from] !== queue[at]) continue;
        set.add(edge[to]);
        queue.push(edge[to]);
      }
    }
  }
  return set;
}

// takers answers what dropping something held on a destination node does: the
// API's own targets of that column, each with what canTake says of it.
export function takers(item, held, column, permissions, destinations, running = () => false) {
  return presentTo(item, destinationsOf(destinations, item.asset, column)).filter(publishable)
    .map(dest => ({ dest, answer: canTake(item, held, dest, permissions, destinations, running(dest)) }));
}

export function refusal(item, column, answers) {
  if (column.kind === "PORTAL" && column.audience !== "internal") return "伙伴和公开文档不从门户发布";
  return answers[0]?.answer.text || item.asset.display_name + " 没有" + column.name + "这个去向";
}
