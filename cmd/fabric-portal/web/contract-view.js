// The contracts: the assets of a workspace with the detail of each, and the
// interface documentation.
//   #contract                      the list of assets
//   #contract/<product>/<asset>    one asset
//   #contract/<product>/<asset>/docs  its documentation
//   #contract/docs                 the documentation
import { scopeOf } from "./scope.js";
import { api, assetPath, button, loading, node } from "./workbench.js";

function create(context) {
  const scope = scopeOf(context);
  const element = node("div", "", "legacy-view");
  const top = node("div", "", "top");
  const tabs = node("div", "", "seg");
  tabs.setAttribute("role", "group");
  tabs.setAttribute("aria-label", "内容");
  const toList = button("API 目录");
  const toDocs = button("接口文档");
  tabs.append(toList, toDocs);
  top.append(node("h1", "契约"), tabs);
  const body = node("div");
  element.append(top, scope.bar, body);
  let params = [];
  let shown = ""; // the asset the catalog has open
  let running = false;
  let ticket = 0;
  let leave;

  toList.onclick = () => context.navigate("contract");
  toDocs.onclick = () => context.navigate(shown ? "contract/" + shown + "/docs" : "contract/docs");

  const message = (text, className = "empty") => body.replaceChildren(node("p", text, className));
  const place = panel => {
    if (body.firstChild !== panel.element) body.replaceChildren(panel.element);
  };

  scope.hooks.detail = asset => {
    shown = asset ? scope.product + "/" + asset.api_asset_id : "";
    if (running && params.at(-1) !== "docs") context.navigate(shown ? "contract/" + shown : "contract");
  };
  scope.hooks.publish = asset => context.publish(scope.product, asset.api_asset_id);
  scope.hooks.reference = (asset, revisionID, operation) => {
    scope.documentation().open(asset, revisionID, operation);
    context.navigate("contract/" + scope.product + "/" + asset.api_asset_id + "/docs");
  };
  scope.hooks.openAsset = (asset, revisionID) => {
    scope.catalog().open(asset, revisionID);
    context.navigate("contract/" + scope.product + "/" + asset.api_asset_id);
  };
  scope.hooks.showReference = () => context.navigate("contract/docs");

  async function show() {
    const current = ++ticket;
    const docs = params.at(-1) === "docs";
    const [productID, assetID] = docs ? params.slice(0, -1) : params;
    toList.setAttribute("aria-pressed", String(!docs));
    toDocs.setAttribute("aria-pressed", String(docs));
    let asset;
    try {
      if (assetID) asset = await api(assetPath(productID, assetID));
      if (current !== ticket) return;
      if (!await scope.choose(productID, asset?.workspace_id) || current !== ticket) return;
    } catch (error) {
      if (current === ticket) message(error.message, "notice error");
      return;
    }
    toDocs.hidden = !scope.readsDocumentation();
    if (!scope.workspace) return message("当前身份在此产品下没有可用的工作区。");
    if (docs) {
      const documentation = scope.documentation();
      if (!documentation) return message("当前身份不能读取这个工作区的接口文档。");
      place(documentation);
      documentation.start();
      if (asset && documentation.shownAsset !== assetID) documentation.open(asset);
      documentation.shownAsset = assetID;
      return;
    }
    const catalog = scope.catalog();
    place(catalog);
    if (!asset) {
      shown = "";
      catalog.showList();
      catalog.start();
    } else if (shown !== productID + "/" + assetID || !catalog.showing(assetID)) catalog.open(asset);
  }

  return {
    element,
    start(next) {
      params = next;
      if (!running) {
        running = true;
        leave = scope.onChange(() => {
          shown = "";
          if (params.length && params.join("/") !== "docs") context.navigate("contract");
          else show();
        });
      }
      // The bar is one for both views that have a scope.
      if (scope.bar.parentNode !== element) top.after(scope.bar);
      if (!body.firstChild) body.append(loading("正在读取…"));
      show();
    },
    stop() {
      running = false;
      ticket++;
      leave?.();
    },
  };
}

export const contractView = {
  id: "contract", label: "契约", icon: "contract", key: "3", place: "main",
  available: context => context.products().length > 0,
  create,
};
