// The activity view as the rail knows it. The page itself, with the table and
// the range of time, is loaded when it is first shown.
import { node } from "./workbench.js";

function setup(context) {
  context.palette.register(() => context.board.state().flatMap(state => state.items.map(item => ({
    title: "看 " + item.asset.display_name + " 的动态", hint: state.product.display_name, icon: "activity",
    keywords: "dongtai " + item.asset.asset_key, extra: true,
    run: () => context.navigate("activity/" + state.product.product_id + "/" + item.asset.api_asset_id),
  }))));
}

function create(context) {
  const element = node("div", "", "activity-view");
  let page;
  let loading;
  let params;
  let shown = false;
  return {
    element,
    start(next) {
      params = next;
      shown = true;
      if (page) return page.start(params);
      loading ||= import("./activity-page.js").then(({ activityPage }) => {
        page = activityPage(context, element);
        if (shown) page.start(params);
      }, () => {
        loading = undefined;
        element.replaceChildren(node("p", "这一页没有加载出来，刷新页面再试。", "notice error"));
      });
    },
    stop() {
      shown = false;
      page?.stop();
    },
  };
}

export const activityView = {
  id: "activity", label: "动态", icon: "activity", key: "4", place: "main",
  available: context => context.products().length > 0,
  setup,
  create,
};
