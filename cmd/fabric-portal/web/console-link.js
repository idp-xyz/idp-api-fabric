// The way from an API to the gateway's operations console, where the operator
// says where that is (ADR-0014 §6). Nothing shows where nothing is configured.
import { environmentName, isGateway, servesAsset } from "./board-model.js";
import { node } from "./workbench.js";

let read;
const configured = () => read ||= fetch("/console-links.json", { cache: "no-store" })
  .then(response => response.ok ? response.json() : Promise.reject(new Error("unread")))
  .catch(() => {
    read = undefined;
    return [];
  });

// linksFor is the link of the API itself, else those of the pools of its
// gateway destinations, one for each address.
export function linksFor(links, assetID, destinations) {
  const own = links.find(link => link.api_asset_id === assetID);
  if (own) return [{ url: own.url, environment: "" }];
  const found = new Map();
  for (const dest of destinations) {
    if (!isGateway(dest) || !servesAsset(dest, assetID)) continue;
    const link = links.find(one => one.gateway_pool === dest.gateway_pool);
    if (link && !found.has(link.url)) found.set(link.url, { url: link.url, environment: dest.environment });
  }
  return [...found.values()];
}

export function consoleLinks(assetID, destinations, label = "看调用情况") {
  const box = node("p", "", "console-links");
  box.hidden = true;
  configured().then(links => {
    const found = linksFor(links, assetID, destinations);
    if (!found.length) return;
    box.append(...found.map(({ url, environment }) => {
      const link = node("a", label + (found.length > 1 && environment ? "（" + environmentName(environment) + "）" : "") + " ↗");
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      return link;
    }), node("span", "网关操作台，要另外登录", "mut"));
    box.hidden = false;
  });
  return box;
}
